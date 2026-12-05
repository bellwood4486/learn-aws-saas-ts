import { randomBytes } from 'node:crypto';
import {
  DecryptCommand,
  type DecryptCommandInput,
  GenerateDataKeyCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFieldCipher } from './field-cipher.ts';

const kmsMock = mockClient(KMSClient);

const keyId = 'arn:aws:kms:ap-northeast-1:123456789012:key/test';
const context = { table: 'items', column: 'note', rowId: '11111111-1111-1111-1111-111111111111' };

/** GenerateDataKey が返したデータキー（暗号化済みキーの hex → 平文）。Decrypt のモックが引く。 */
let issuedKeys: Map<string, Uint8Array>;
/** GenerateDataKey が呼び出し側に渡した平文のバッファ（使用後に 0 埋めされるかを見る）。 */
let handedOut: Uint8Array[];

beforeEach(() => {
  kmsMock.reset();
  issuedKeys = new Map();
  handedOut = [];
  kmsMock.on(GenerateDataKeyCommand).callsFake(() => {
    const plaintext = new Uint8Array(randomBytes(32));
    const ciphertextBlob = new Uint8Array(randomBytes(8));
    issuedKeys.set(Buffer.from(ciphertextBlob).toString('hex'), plaintext);
    const copy = plaintext.slice();
    handedOut.push(copy);
    return { Plaintext: copy, CiphertextBlob: ciphertextBlob };
  });
  kmsMock.on(DecryptCommand).callsFake((input: DecryptCommandInput) => {
    const key = issuedKeys.get(Buffer.from(input.CiphertextBlob ?? []).toString('hex'));
    if (key === undefined) {
      throw new Error('unknown data key');
    }
    const copy = key.slice();
    handedOut.push(copy);
    return { Plaintext: copy };
  });
});

describe('createFieldCipher', () => {
  it('暗号化して復号すると元の文字列に戻る', async () => {
    const cipher = createFieldCipher(keyId);

    const envelope = await cipher.encrypt('hello world', context);

    expect(await cipher.decrypt(envelope, context)).toBe('hello world');
  });

  it('暗号文は v1. で始まり、. で 5 要素（v1 + データキー・iv・暗号文・tag）に分かれ、平文を含まない', async () => {
    const cipher = createFieldCipher(keyId);

    const envelope = await cipher.encrypt('secret-note', context);

    const parts = envelope.split('.');
    expect(envelope.startsWith('v1.')).toBe(true);
    expect(parts).toHaveLength(5);
    expect(Buffer.from(parts[2] ?? '', 'base64url')).toHaveLength(12);
    expect(Buffer.from(parts[4] ?? '', 'base64url')).toHaveLength(16);
    expect(envelope).not.toContain('secret-note');
  });

  it('同じ平文でも暗号文は毎回変わる', async () => {
    const cipher = createFieldCipher(keyId);

    const a = await cipher.encrypt('same', context);
    const b = await cipher.encrypt('same', context);

    expect(a).not.toBe(b);
  });

  it('日本語 2000 文字（4096 バイト超）でも往復できる', async () => {
    const cipher = createFieldCipher(keyId);
    const long = 'あ'.repeat(2000);
    expect(Buffer.byteLength(long)).toBeGreaterThan(4096);

    const envelope = await cipher.encrypt(long, context);

    expect(await cipher.decrypt(envelope, context)).toBe(long);
  });

  it('空文字でも往復できる', async () => {
    const cipher = createFieldCipher(keyId);

    const envelope = await cipher.encrypt('', context);

    expect(await cipher.decrypt(envelope, context)).toBe('');
  });

  it('暗号化は KeyId と EncryptionContext を GenerateDataKey に渡し、復号は同じ KeyId と EncryptionContext を Decrypt に渡す', async () => {
    const cipher = createFieldCipher(keyId);

    const envelope = await cipher.encrypt('hello', context);
    await cipher.decrypt(envelope, context);

    expect(kmsMock.commandCalls(GenerateDataKeyCommand)[0]?.args[0].input).toEqual({
      KeyId: keyId,
      KeySpec: 'AES_256',
      EncryptionContext: context,
    });
    const decryptInput = kmsMock.commandCalls(DecryptCommand)[0]?.args[0].input;
    expect(decryptInput?.KeyId).toBe(keyId);
    expect(decryptInput?.EncryptionContext).toEqual(context);
    expect(Buffer.from(decryptInput?.CiphertextBlob ?? []).toString('base64url')).toBe(
      envelope.split('.')[1],
    );
  });

  it('データキーの平文は使い終わったら 0 で埋める', async () => {
    const cipher = createFieldCipher(keyId);

    const envelope = await cipher.encrypt('hello', context);
    await cipher.decrypt(envelope, context);

    expect(handedOut).toHaveLength(2);
    for (const key of handedOut) {
      expect(key.every((b) => b === 0)).toBe(true);
    }
  });

  it('暗号文を 1 文字改ざんすると復号が例外を投げる', async () => {
    const cipher = createFieldCipher(keyId);
    const envelope = await cipher.encrypt('hello world', context);
    const parts = envelope.split('.');
    const ct = parts[3] ?? '';
    parts[3] = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);

    await expect(cipher.decrypt(parts.join('.'), context)).rejects.toThrow();
  });

  it('v1. 以外のバージョンは unsupported envelope version、要素数が違う / 空は invalid envelope の例外を投げる', async () => {
    const cipher = createFieldCipher(keyId);
    const envelope = await cipher.encrypt('hello', context);
    const [, ...rest] = envelope.split('.');

    await expect(cipher.decrypt(['v2', ...rest].join('.'), context)).rejects.toThrow(
      'unsupported envelope version',
    );
    await expect(cipher.decrypt('v1.a.b', context)).rejects.toThrow('invalid envelope');
    await expect(cipher.decrypt('plain note', context)).rejects.toThrow('invalid envelope');
    await expect(cipher.decrypt('', context)).rejects.toThrow('invalid envelope');
  });

  it('KMS が拒否したら（クライアントが例外を投げたら）そのまま伝わる', async () => {
    kmsMock.on(GenerateDataKeyCommand).rejects(new Error('AccessDeniedException'));
    const cipher = createFieldCipher(keyId);

    await expect(cipher.encrypt('hello', context)).rejects.toThrow('AccessDeniedException');
  });
});
