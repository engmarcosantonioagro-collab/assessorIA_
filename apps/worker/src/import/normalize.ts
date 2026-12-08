/**
 * Descrição normalizada, usada como chave do cache de categorias e no hash de dedupe:
 * sem acento, minúscula, só letras/números, sem tokens com dígitos (datas, parcelas, códigos)
 * e sem letras soltas. Ex.: "PAG*Padaria São João 12/03" → "pag padaria sao joao".
 */
export function normDesc(raw: string): string {
  const out = raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length > 1 && !/\d/.test(t))
    .join(' ');
  return out.slice(0, 60).trim();
}

/** Descrição para exibir/gravar: espaços colapsados, sem caracteres de controle, até 120 caracteres. */
export function cleanDesc(raw: string): string {
  const s = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (s || 'Lançamento do extrato').slice(0, 120);
}
