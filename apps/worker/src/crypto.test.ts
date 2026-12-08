import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decrypt, encrypt, hashPhone, normalizePhone } from './crypto.js';

const encKey = randomBytes(32);
const hashKey = randomBytes(32);

describe('encrypt/decrypt', () => {
  it('faz round-trip', () => {
    const phone = '5567999998888';
    expect(decrypt(encrypt(phone, encKey), encKey)).toBe(phone);
  });

  it('suporta UTF-8 e string vazia', () => {
    for (const s of ['', 'João — R$ 1.234,56 🎯']) {
      expect(decrypt(encrypt(s, encKey), encKey)).toBe(s);
    }
  });

  it('usa IV aleatório (mesmo texto gera cifras diferentes)', () => {
    expect(encrypt('abc', encKey)).not.toBe(encrypt('abc', encKey));
  });

  it('tem formato v1:iv:tag:ct', () => {
    expect(encrypt('abc', encKey)).toMatch(/^v1:[^:]+:[^:]+:[^:]*$/);
  });

  it('falha com chave errada', () => {
    const payload = encrypt('abc', encKey);
    expect(() => decrypt(payload, randomBytes(32))).toThrow();
  });

  it('falha se o ciphertext for adulterado', () => {
    const [v, iv, tag, ct] = encrypt('segredo', encKey).split(':');
    const buf = Buffer.from(ct!, 'base64');
    buf[0] = buf[0]! ^ 0xff;
    expect(() => decrypt([v, iv, tag, buf.toString('base64')].join(':'), encKey)).toThrow();
  });

  it('rejeita payload malformado', () => {
    expect(() => decrypt('lixo', encKey)).toThrow('payload cifrado inválido');
    expect(() => decrypt('v2:a:b:c', encKey)).toThrow('payload cifrado inválido');
  });

  it('rejeita chave com tamanho errado', () => {
    expect(() => encrypt('abc', randomBytes(16))).toThrow();
  });
});

describe('hashPhone', () => {
  it('é determinístico e hex de 64 chars', () => {
    const h = hashPhone('5567999998888', hashKey);
    expect(h).toBe(hashPhone('5567999998888', hashKey));
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('normaliza formatação antes do hash', () => {
    expect(hashPhone('+55 (67) 99999-8888', hashKey)).toBe(hashPhone('5567999998888', hashKey));
  });

  it('muda com a chave', () => {
    expect(hashPhone('5567999998888', hashKey)).not.toBe(hashPhone('5567999998888', randomBytes(32)));
  });

  it('rejeita telefone inválido', () => {
    expect(() => normalizePhone('123')).toThrow('telefone inválido');
  });
});

describe('chaves via env', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = encKey.toString('base64');
    process.env.PHONE_HASH_KEY = hashKey.toString('base64');
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('usa ENCRYPTION_KEY e PHONE_HASH_KEY por padrão', () => {
    expect(decrypt(encrypt('abc'))).toBe('abc');
    expect(hashPhone('5567999998888')).toBe(hashPhone('5567999998888', hashKey));
  });

  it('erra se a env estiver ausente', () => {
    delete process.env.ENCRYPTION_KEY;
    expect(() => encrypt('abc')).toThrow('ENCRYPTION_KEY não definida');
  });
});
