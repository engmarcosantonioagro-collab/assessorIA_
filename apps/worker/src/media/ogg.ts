/**
 * Duração (segundos) de um arquivo OGG Opus/Vorbis — formato das mensagens de voz do WhatsApp.
 * Lê o granule position da última página. Retorna null se não for OGG reconhecível.
 */
export function oggDurationSeconds(buf: Buffer): number | null {
  if (buf.length < 64 || buf.toString('latin1', 0, 4) !== 'OggS') return null;

  let rate: number;
  let preSkip = 0;
  const opus = buf.indexOf('OpusHead', 0, 'latin1');
  if (opus !== -1 && opus + 12 <= buf.length) {
    rate = 48_000; // granule do Opus é sempre em 48 kHz
    preSkip = buf.readUInt16LE(opus + 10);
  } else {
    const vorbis = buf.indexOf('\x01vorbis', 0, 'latin1');
    if (vorbis === -1 || vorbis + 16 > buf.length) return null;
    rate = buf.readUInt32LE(vorbis + 12);
    if (!rate) return null;
  }

  const last = buf.lastIndexOf('OggS', buf.length - 1, 'latin1');
  if (last === -1 || last + 14 > buf.length) return null;
  const granule = buf.readBigInt64LE(last + 6);
  if (granule < 0n) return null;
  return Math.max(0, Number(granule) - preSkip) / rate;
}
