import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { Db, FieldCipher, ItemRow } from '@repo/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../server.ts';

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
});

/** DB に入っている行。note は fakeCipher の暗号文。 */
const row: ItemRow = {
  id: '11111111-1111-1111-1111-111111111111',
  title: 'hello',
  note: 'enc(world)',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

/** encrypt は `enc(<平文>)` を返し、decrypt はそれを外す。 */
const fakeCipher: FieldCipher = {
  encrypt: async (plaintext) => `enc(${plaintext})`,
  decrypt: async (envelope) => envelope.replace(/^enc\((.*)\)$/s, '$1'),
};

interface InsertedValues {
  id: string;
  title: string;
  note?: string;
}

const authHeader = { authorization: 'Bearer valid-token' };

/** insert は values() の引数を inserted に積み、その値で行を返す。select は rows を返す。 */
function fakeDb(rows: ItemRow[], inserted: InsertedValues[] = []): Db['db'] {
  return {
    insert: () => ({
      values: (values: InsertedValues) => {
        inserted.push(values);
        return {
          returning: async () => [
            {
              ...values,
              note: values.note ?? null,
              createdAt: new Date('2026-01-01T00:00:00.000Z'),
            },
          ],
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => rows,
        orderBy: async () => rows,
      }),
    }),
  } as unknown as Db['db'];
}

function buildTestServer(rows: ItemRow[], inserted: InsertedValues[] = []) {
  return buildServer({
    db: fakeDb(rows, inserted),
    itemsTableName: 'items',
    itemsQueueUrl: 'https://queue.example/items',
    cipher: fakeCipher,
    verifyToken: async () => ({ sub: 'user-1' }),
  });
}

describe('POST /api/items', () => {
  it('Authorizationヘッダが無ければ401', async () => {
    const app = await buildTestServer([row]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/items',
      payload: { title: 'hello' },
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('201でitemを返す', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'msg-1' });
    ddbMock.on(PutCommand).resolves({});

    const app = await buildTestServer([row]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeader,
      payload: { title: 'hello', note: 'world' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ title: 'hello', note: 'world', status: 'pending' });
    await app.close();
  });

  it('POST /api/items は暗号化した note を DB に渡し、レスポンスは平文', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'msg-1' });
    ddbMock.on(PutCommand).resolves({});
    const inserted: InsertedValues[] = [];

    const app = await buildTestServer([], inserted);
    const res = await app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeader,
      payload: { title: 'hello', note: 'world' },
    });

    expect(res.statusCode).toBe(201);
    expect(inserted[0]?.note).toBe('enc(world)');
    expect(res.json()).toMatchObject({ note: 'world' });
    await app.close();
  });

  it('titleが無ければ400', async () => {
    const app = await buildTestServer([row]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/items',
      headers: authHeader,
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('GET /api/items/:id', () => {
  it('Authorizationヘッダが無ければ401', async () => {
    const app = await buildTestServer([row]);
    const res = await app.inject({ method: 'GET', url: `/api/items/${row.id}` });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('存在すれば200', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'processed' } });

    const app = await buildTestServer([row]);
    const res = await app.inject({
      method: 'GET',
      url: `/api/items/${row.id}`,
      headers: authHeader,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: row.id, note: 'world', status: 'processed' });
    await app.close();
  });

  it('存在しなければ404', async () => {
    const app = await buildTestServer([]);
    const res = await app.inject({
      method: 'GET',
      url: `/api/items/${row.id}`,
      headers: authHeader,
    });

    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /api/items', () => {
  it('Authorizationヘッダが無ければ401', async () => {
    const app = await buildTestServer([row]);
    const res = await app.inject({ method: 'GET', url: '/api/items' });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('200で一覧を返す', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { id: row.id, status: 'pending' } });

    const app = await buildTestServer([row]);
    const res = await app.inject({ method: 'GET', url: '/api/items', headers: authHeader });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([
      { id: row.id, title: 'hello', note: 'world', status: 'pending' },
    ]);
    await app.close();
  });

  it('1件も無ければ空配列を返す', async () => {
    const app = await buildTestServer([]);
    const res = await app.inject({ method: 'GET', url: '/api/items', headers: authHeader });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    await app.close();
  });
});
