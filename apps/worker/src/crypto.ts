import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * Criptografia de PII (telefone).
 * - encrypt/decrypt: AES-256-GCM. Formato: `v1:<iv b64>:<tag b64>:<ciphertext b64>`.
 * - hashPhone: HMAC-SHA256 hex do telefone normalizado (só dígitos), para busca por igualdade.
 * Nunca logar entradas ou saídas destas funções.
 */

const VERSION = 'v1';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

function readKey(envName: string, minLength: number): Buffer {
  const raw = process.env[envName];
  if (!raw) throw new Error(`${envName} não definida`);
  const key = Buffer.from(raw, 'base64');
  if (key.length < minLength) {
    throw new Error(`${envName} deve ter ao menos ${minLength} bytes em base64`);
  }
  return key;
}

export function getEncryptionKey(): Buffer {
  const key = readKey('ENCRYPTION_KEY', KEY_LENGTH);
  if (key.length !== KEY_LENGTH) throw new Error(`ENCRYPTION_KEY deve ter exatamente ${KEY_LENGTH} bytes`);
  return key;
}

export function getPhoneHashKey(): Buffer {
  return readKey('PHONE_HASH_KEY', 32);
}

export function encrypt(plaintext: string, key: Buffer = getEncryptionKey()): string {
  if (key.length !== KEY_LENGTH) throw new Error('chave AES deve ter 32 bytes');
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

export function decrypt(payload: string, key: Buffer = getEncryptionKey()): string {
  if (key.length !== KEY_LENGTH) throw new Error('chave AES deve ter 32 bytes');
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('payload cifrado inválido');
  const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) throw new Error('payload cifrado inválido');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
}

/** Normaliza telefone para só dígitos (formato E.164 sem "+", como o WhatsApp envia em `wa_id`). */
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) throw new Error('telefone inválido');
  return digits;
}

export function hashPhone(phone: string, key: Buffer = getPhoneHashKey()): string {
  return createHmac('sha256', key).update(normalizePhone(phone)).digest('hex');
}
