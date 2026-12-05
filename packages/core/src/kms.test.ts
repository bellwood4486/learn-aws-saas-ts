import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { decryptDataKey, generateDataKey } from './kms.ts';

const kmsMock = mockClient(KMSClient);

beforeEach(() => {
  kmsMock.reset();
});

const keyId = 'arn:aws:kms:ap-northeast-1:123456789012:key/test';
const context = { table: 'items', column: 'note', rowId: 'row-1' };

describe('generateDataKey', () => {
  it('generateDataKey は KeyId・KeySpec AES_256・EncryptionContext を付けて呼び、平文と暗号化済みのキーを返す', async () => {
    const plaintext = new Uint8Array(32).fill(1);
    const ciphertextBlob = new Uint8Array([9, 8, 7]);
    kmsMock
      .on(GenerateDataKeyCommand)
      .resolves({ Plaintext: plaintext, CiphertextBlob: ciphertextBlob });

    const result = await generateDataKey(keyId, context);

    expect(result).toEqual({ plaintext, ciphertextBlob });
    expect(kmsMock.commandCalls(GenerateDataKeyCommand)[0]?.args[0].input).toEqual({
      KeyId: keyId,
      KeySpec: 'AES_256',
      EncryptionContext: context,
    });
  });

  it('generateDataKey は Plaintext / CiphertextBlob が無い応答なら例外を投げる', async () => {
    kmsMock.on(GenerateDataKeyCommand).resolves({ CiphertextBlob: new Uint8Array([1]) });
    await expect(generateDataKey(keyId, context)).rejects.toThrow(
      'KMS GenerateDataKey returned no data key',
    );

    kmsMock.on(GenerateDataKeyCommand).resolves({ Plaintext: new Uint8Array(32) });
    await expect(generateDataKey(keyId, context)).rejects.toThrow(
      'KMS GenerateDataKey returned no data key',
    );
  });
});

describe('decryptDataKey', () => {
  it('decryptDataKey は CiphertextBlob・KeyId・EncryptionContext を付けて呼び、平文を返す', async () => {
    const plaintext = new Uint8Array(32).fill(2);
    const ciphertextBlob = new Uint8Array([9, 8, 7]);
    kmsMock.on(DecryptCommand).resolves({ Plaintext: plaintext });

    const result = await decryptDataKey(ciphertextBlob, keyId, context);

    expect(result).toEqual(plaintext);
    expect(kmsMock.commandCalls(DecryptCommand)[0]?.args[0].input).toEqual({
      CiphertextBlob: ciphertextBlob,
      KeyId: keyId,
      EncryptionContext: context,
    });
  });

  it('decryptDataKey は Plaintext が無い応答なら例外を投げる', async () => {
    kmsMock.on(DecryptCommand).resolves({});

    await expect(decryptDataKey(new Uint8Array([1]), keyId, context)).rejects.toThrow(
      'KMS Decrypt returned no plaintext',
    );
  });
});
