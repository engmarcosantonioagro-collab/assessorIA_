import { describe, expect, it } from 'vitest';
import { signBody, verifySignature } from './signature.js';

const secret = 'app-secret-de-teste';
const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');

describe('verifySignature', () => {
  it('aceita assinatura válida', () => {
    expect(verifySignature(body, signBody(body, secret), secret)).toBe(true);
  });

  it('rejeita assinatura com outro segredo', () => {
    expect(verifySignature(body, signBody(body, 'outro'), secret)).toBe(false);
  });

  it('rejeita corpo alterado (mesmo JSON re-serializado)', () => {
    const sig = signBody(body, secret);
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifySignature(reformatted, sig, secret)).toBe(false);
  });

  it('rejeita header ausente, sem prefixo, não-hex ou de tamanho errado', () => {
    const hex = signBody(body, secret).slice('sha256='.length);
    expect(verifySignature(body, undefined, secret)).toBe(false);
    expect(verifySignature(body, hex, secret)).toBe(false);
    expect(verifySignature(body, 'sha256=zzzz', secret)).toBe(false);
    expect(verifySignature(body, 'sha256=' + hex.slice(0, 10), secret)).toBe(false);
    expect(verifySignature(body, 'sha1=' + hex, secret)).toBe(false);
  });
});
