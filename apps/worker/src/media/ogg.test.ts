import { describe, expect, it } from 'vitest';
import { oggOpus } from '../test/media.js';
import { oggDurationSeconds } from './ogg.js';

describe('oggDurationSeconds', () => {
  it('lê a duração de OGG Opus descontando o pre-skip', () => {
    expect(oggDurationSeconds(oggOpus(200))).toBeCloseTo(200, 3);
    expect(oggDurationSeconds(oggOpus(7.5))).toBeCloseTo(7.5, 3);
  });
  it('retorna null para o que não é OGG', () => {
    expect(oggDurationSeconds(Buffer.alloc(100))).toBeNull();
    expect(oggDurationSeconds(Buffer.from('ID3' + 'x'.repeat(100)))).toBeNull();
  });
});
