import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from './db/client.ts';
import type { ItemRow } from './db/schema.ts';
import type { EncryptionContext, FieldCipher } from './field-cipher.ts';
import {
  composeItem,
  createItem,
  getItem,
  listItems,
  noteContext,
  parseItemStatus,
  processItem,
} from './items.ts';

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  sqsMock.reset();
});

const row: ItemRow = {
  id: '11111111-1111-1111-1111-111111111111',
  title: 'hello',
  note: 'world',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

/** DB に入っている暗号文の行（note は fakeCipher の暗号文）。 */
const encryptedRow: ItemRow = { ...row, note: 'enc(world)' };

interface FakeCipher extends FieldCipher {
  encryptContexts: EncryptionContext[];
  decryptContexts: EncryptionContext[];
}

/** encrypt は `enc(<平文>)` を返し、decrypt はそれを外す。受け取った context を記録する。 */
function fakeCipher(): FakeCipher {
  const encryptContexts: EncryptionContext[] = [];
  const decryptContexts: EncryptionContext[] = [];
  return {
    encryptContexts,
    decryptContexts,
    async encrypt(plaintext, context) {
      encryptContexts.push(context);
      return `enc(${plaintext})`;
    },
    async decrypt(envelope, context) {
      decryptContexts.push(context);
      const match = /^enc\((.*)\)$/s.exec(envelope);
      if (match === null) {
        throw new Error('invalid envelope');
      }
      return match[1] ?? '';
    },
  };
}

interface InsertedValues {
  id: string;
  title: string;
  note?: string;
}

/** insert の values() に渡された引数を captured に積み、returning は渡された値で行を返す。 */
function fakeInsertDb(captured: InsertedValues[] = []): Db['db'] {
  return {
    insert: () => ({
      values: (values: InsertedValues) => {
        captured.push(values);
        return {
          returning: async () => [
            {
              id: values.id,
              title: values.title,
              note: values.note ?? null,
              createdAt: row.createdAt,
            },
          ],
        };
      },
    }),
  } as unknown as Db['db'];
}

function fakeEmptyInsertDb(): Db['db'] {
  return {
    insert: () => ({
      values: () => ({
        returning: async () => [],
      }),
    }),
  } as unknown as Db['db'];
}

function fakeSelectDb(rows: ItemRow[]): Db['db'] {
  return {
    select: () => ({
      from: () => ({
        where: async () => rows,
      }),
    }),
  } as unknown as Db['db'];
}

describe('composeItem', () => {
  it('RDSの行とstatusを合成する', () => {
    expect(composeItem(row, 'pending')).toEqual({
      id: row.id,
      title: 'hello',
      note: 'world',
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('noteがnullならundefinedにする', () => {
    expect(composeItem({ ...row, note: null }, 'processed').note).toBeUndefined();
  });
});

describe('parseItemStatus', () => {
  it('pending/processed/failedを受け入れる', () => {
    expect(parseItemStatus('pending')).toBe('pending');
    expect(parseItemStatus('processed')).toBe('processed');
    expect(parseItemStatus('failed')).toBe('failed');
  });

  it('不正な値は例外を投げる', () => {
    expect(() => parseItemStatus('unknown')).toThrow('invalid item status');
    expect(() => parseItemStatus(undefined)).toThrow('invalid item status');
  });
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const createDeps = {
  itemsTableName: 'items',
  itemsQueueUrl: 'https://queue.example/items',
};

describe('createItem', () => {
  beforeEach(() => {
    ddbMock.on(PutCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'msg-1' });
  });

  it('RDSにinsertし、DynamoDBにpendingを書き、SQSに送信する', async () => {
    const result = await createItem(
      { ...createDeps, db: fakeInsertDb(), cipher: fakeCipher() },
      { title: 'hello', note: 'world' },
    );

    expect(result).toEqual({
      id: result.id,
      title: 'hello',
      note: 'world',
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input).toEqual({
      TableName: 'items',
      Item: { id: result.id, status: 'pending' },
    });
    expect(sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input).toEqual({
      QueueUrl: 'https://queue.example/items',
      MessageBody: JSON.stringify({ id: result.id }),
    });
  });

  it('createItem は note を暗号化してから insert し、DB には暗号文が入る', async () => {
    const captured: InsertedValues[] = [];

    await createItem(
      { ...createDeps, db: fakeInsertDb(captured), cipher: fakeCipher() },
      { title: 'hello', note: 'world' },
    );

    expect(captured[0]?.note).toBe('enc(world)');
  });

  it('createItem は行の uuid をアプリ側で生成して insert に渡し、同じ uuid を暗号化コンテキストの rowId に使う', async () => {
    const captured: InsertedValues[] = [];
    const cipher = fakeCipher();

    const result = await createItem(
      { ...createDeps, db: fakeInsertDb(captured), cipher },
      { title: 'hello', note: 'world' },
    );

    const id = captured[0]?.id ?? '';
    expect(id).toMatch(UUID);
    expect(result.id).toBe(id);
    expect(cipher.encryptContexts).toEqual([noteContext(id)]);
  });

  it('createItem の戻り値の note は平文（暗号文ではない）', async () => {
    const result = await createItem(
      { ...createDeps, db: fakeInsertDb(), cipher: fakeCipher() },
      { title: 'hello', note: 'world' },
    );

    expect(result.note).toBe('world');
  });

  it('createItem は note が無ければ cipher を呼ばず、note は undefined', async () => {
    const captured: InsertedValues[] = [];
    const cipher = fakeCipher();

    const result = await createItem(
      { ...createDeps, db: fakeInsertDb(captured), cipher },
      { title: 'hello' },
    );

    expect(cipher.encryptContexts).toEqual([]);
    expect(captured[0]?.note).toBeUndefined();
    expect(result.note).toBeUndefined();
  });

  it('createItem は空文字の note も暗号化する', async () => {
    const captured: InsertedValues[] = [];
    const cipher = fakeCipher();

    const result = await createItem(
      { ...createDeps, db: fakeInsertDb(captured), cipher },
      { title: 'hello', note: '' },
    );

    expect(cipher.encryptContexts).toHaveLength(1);
    expect(captured[0]?.note).toBe('enc()');
    expect(result.note).toBe('');
  });

  it('insertが行を返さない場合は例外を投げる', async () => {
    await expect(
      createItem(
        { ...createDeps, db: fakeEmptyInsertDb(), cipher: fakeCipher() },
        { title: 'hello' },
      ),
    ).rejects.toThrow('insert into items did not return a row');
  });
});

describe('getItem', () => {
  it('RDS行とDynamoDBのstatusを合成して返す', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'processed' } });

    const result = await getItem(
      { db: fakeSelectDb([encryptedRow]), itemsTableName: 'items', cipher: fakeCipher() },
      row.id,
    );

    expect(result?.status).toBe('processed');
  });

  it('getItem は note を復号して返し、復号には noteContext(row.id) を使う', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'processed' } });
    const cipher = fakeCipher();

    const result = await getItem(
      { db: fakeSelectDb([encryptedRow]), itemsTableName: 'items', cipher },
      row.id,
    );

    expect(result?.note).toBe('world');
    expect(cipher.decryptContexts).toEqual([noteContext(row.id)]);
  });

  it('getItem は note が null なら cipher を呼ばない', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'processed' } });
    const cipher = fakeCipher();

    const result = await getItem(
      { db: fakeSelectDb([{ ...row, note: null }]), itemsTableName: 'items', cipher },
      row.id,
    );

    expect(result?.note).toBeUndefined();
    expect(cipher.decryptContexts).toEqual([]);
  });

  it('暗号文の形式でない note を読んだら getItem は例外を投げる', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'processed' } });

    await expect(
      getItem({ db: fakeSelectDb([row]), itemsTableName: 'items', cipher: fakeCipher() }, row.id),
    ).rejects.toThrow('invalid envelope');
  });

  it('RDSに行が無ければundefinedを返す', async () => {
    const result = await getItem(
      { db: fakeSelectDb([]), itemsTableName: 'items', cipher: fakeCipher() },
      'missing',
    );
    expect(result).toBeUndefined();
  });

  it('DynamoDBにstatusレコードが無ければ例外を投げる', async () => {
    ddbMock.on(GetCommand).resolves({});

    await expect(
      getItem(
        { db: fakeSelectDb([encryptedRow]), itemsTableName: 'items', cipher: fakeCipher() },
        row.id,
      ),
    ).rejects.toThrow('item status record not found in DynamoDB');
  });
});

describe('processItem', () => {
  it('S3にスナップショットを保存し、DynamoDBのstatusをprocessedにする', async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});

    await processItem(
      { db: fakeSelectDb([row]), itemsTableName: 'items', appBucketName: 'bucket' },
      row.id,
    );

    const s3Call = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(s3Call?.Bucket).toBe('bucket');
    expect(s3Call?.Key).toBe(`items/${row.id}.json`);
    expect(JSON.parse(String(s3Call?.Body))).toMatchObject({
      id: row.id,
      title: 'hello',
      note: 'world',
    });

    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input).toEqual({
      TableName: 'items',
      Item: { id: row.id, status: 'processed' },
    });
  });

  it('processItem は暗号文のまま S3 のスナップショットの note に入れ、cipher を使わない', async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});

    // ProcessItemDeps に cipher は無い（渡せない）ことを型で保証する
    await processItem(
      { db: fakeSelectDb([encryptedRow]), itemsTableName: 'items', appBucketName: 'bucket' },
      row.id,
    );

    const s3Call = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(JSON.parse(String(s3Call?.Body)).note).toBe('enc(world)');
  });

  it('RDSに行が無ければ例外を投げる', async () => {
    await expect(
      processItem(
        { db: fakeSelectDb([]), itemsTableName: 'items', appBucketName: 'bucket' },
        'missing',
      ),
    ).rejects.toThrow('item not found in RDS for id: missing');
  });
});

function fakeListDb(rows: ItemRow[]): Db['db'] {
  return {
    select: () => ({
      from: () => ({
        orderBy: async () => rows,
      }),
    }),
  } as unknown as Db['db'];
}

describe('listItems', () => {
  const row2: ItemRow = {
    ...encryptedRow,
    id: '22222222-2222-2222-2222-222222222222',
    title: 'second',
  };

  beforeEach(() => {
    ddbMock.on(GetCommand, { TableName: 'items', Key: { id: row.id } }).resolves({
      Item: { id: row.id, status: 'processed' },
    });
    ddbMock.on(GetCommand, { TableName: 'items', Key: { id: row2.id } }).resolves({
      Item: { id: row2.id, status: 'pending' },
    });
  });

  it('RDSの全行にDynamoDBのstatusを合成して返す', async () => {
    const result = await listItems({
      db: fakeListDb([encryptedRow, row2]),
      itemsTableName: 'items',
      cipher: fakeCipher(),
    });

    expect(result).toEqual([
      {
        id: row.id,
        title: 'hello',
        note: 'world',
        status: 'processed',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: row2.id,
        title: 'second',
        note: 'world',
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('listItems は行ごとに、その行の id の noteContext で復号する', async () => {
    const cipher = fakeCipher();

    await listItems({ db: fakeListDb([encryptedRow, row2]), itemsTableName: 'items', cipher });

    expect(cipher.decryptContexts).toEqual([noteContext(row.id), noteContext(row2.id)]);
  });

  it('RDSに行が無ければ空配列を返す', async () => {
    const result = await listItems({
      db: fakeListDb([]),
      itemsTableName: 'items',
      cipher: fakeCipher(),
    });
    expect(result).toEqual([]);
  });

  it('DynamoDBにstatusレコードが無ければ例外を投げる', async () => {
    ddbMock.reset();
    ddbMock.on(GetCommand).resolves({});

    await expect(
      listItems({ db: fakeListDb([encryptedRow]), itemsTableName: 'items', cipher: fakeCipher() }),
    ).rejects.toThrow('item status record not found in DynamoDB');
  });
});
