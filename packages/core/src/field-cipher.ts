import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { decryptDataKey, type EncryptionContext, generateDataKey } from './kms.ts';

export type { EncryptionContext } from './kms.ts';

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface FieldCipher {
  encrypt(plaintext: string, context: EncryptionContext): Promise<string>;
  decrypt(envelope: string, context: EncryptionContext): Promise<string>;
}

/**
 * KMS のエンベロープ暗号化で 1 フィールドを暗号化・復号する。
 * 値ごとに GenerateDataKey でデータキーを作り、AES-256-GCM で暗号化した結果を
 * `v1.<暗号化データキー>.<iv>.<暗号文>.<tag>`（各要素 base64url）の 1 文字列にする。
 */
export function createFieldCipher(keyId: string): FieldCipher {
  return {
    async encrypt(plaintext, context) {
      const dataKey = await generateDataKey(keyId, context);
      try {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv(ALGORITHM, dataKey.plaintext, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        return [
          VERSION,
          Buffer.from(dataKey.ciphertextBlob).toString('base64url'),
          iv.toString('base64url'),
          ciphertext.toString('base64url'),
          cipher.getAuthTag().toString('base64url'),
        ].join('.');
      } finally {
        dataKey.plaintext.fill(0);
      }
    },

    async decrypt(envelope, context) {
      const parts = envelope.split('.');
      if (parts.length !== 5) {
        throw new Error('invalid envelope');
      }
      const [version, ...encoded] = parts;
      if (version !== VERSION) {
        throw new Error(`unsupported envelope version: ${version}`);
      }
      const [encryptedKey, iv, ciphertext, tag] = encoded.map((part) =>
        Buffer.from(part, 'base64url'),
      ) as [Buffer, Buffer, Buffer, Buffer];
      if (encryptedKey.length === 0 || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new Error('invalid envelope');
      }

      const key = await decryptDataKey(encryptedKey, keyId, context);
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } finally {
        key.fill(0);
      }
    },
  };
}
