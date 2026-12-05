import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';

const client = new KMSClient({});

export type EncryptionContext = Record<string, string>;

export interface DataKey {
  plaintext: Uint8Array;
  ciphertextBlob: Uint8Array;
}

export async function generateDataKey(keyId: string, context: EncryptionContext): Promise<DataKey> {
  const result = await client.send(
    new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: context }),
  );
  if (result.Plaintext === undefined || result.CiphertextBlob === undefined) {
    throw new Error(`KMS GenerateDataKey returned no data key: ${keyId}`);
  }
  return { plaintext: result.Plaintext, ciphertextBlob: result.CiphertextBlob };
}

export async function decryptDataKey(
  ciphertextBlob: Uint8Array,
  keyId: string,
  context: EncryptionContext,
): Promise<Uint8Array> {
  const result = await client.send(
    new DecryptCommand({
      CiphertextBlob: ciphertextBlob,
      KeyId: keyId,
      EncryptionContext: context,
    }),
  );
  if (result.Plaintext === undefined) {
    throw new Error(`KMS Decrypt returned no plaintext: ${keyId}`);
  }
  return result.Plaintext;
}
