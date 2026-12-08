import { describe, expect, it } from 'vitest';
import { brl } from './money.js';

describe('brl', () => {
  it('formata centavos', () => {
    expect(brl(0)).toBe('R$ 0,00');
    expect(brl(5230)).toBe('R$ 52,30');
    expect(brl(123456789)).toBe('R$ 1.234.567,89');
    expect(brl(-1500)).toBe('-R$ 15,00');
  });
  it('rejeita não inteiros', () => {
    expect(() => brl(52.3)).toThrow();
  });
});
