import type { ExpenseCategory } from '@assessoria/db';
import { brl } from '../money.js';

const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
const minutes = (s: number) => (s % 60 === 0 ? `${s / 60} min` : `${Math.round(s)} s`);

export const mediaMsg = {
  audioUnavailable: 'Ainda não consigo ouvir áudios. 🙉 Pode me mandar por texto? Ex.: _mercado 52,30_',
  audioTooBig: (limit: number) => `Esse áudio é grande demais para mim (máx. ${mb(limit)}). Pode mandar um mais curto ou escrever?`,
  audioTooLong: (limit: number) => `Esse áudio passou de ${minutes(limit)}. 😅 Pode mandar um áudio mais curto ou escrever?`,
  audioEmpty: 'Não consegui entender o áudio. Pode repetir ou escrever?',
  audioError: 'Tive um problema para ouvir esse áudio. Pode tentar de novo ou escrever?',
  heard: (text: string) => `🎙️ _"${text.length > 200 ? `${text.slice(0, 200)}…` : text}"_`,

  imageTooBig: (limit: number) => `Essa imagem é grande demais (máx. ${mb(limit)}). Pode mandar uma foto menor?`,
  imageUnsupported: 'Não consigo abrir esse formato de imagem. Mande uma foto em JPG ou PNG.',
  imageError: 'Tive um problema para ler essa imagem. Pode tentar de novo ou escrever o gasto?',
  notReceipt:
    'Não encontrei um comprovante nessa foto. 🤔\nPara registrar, mande a foto do cupom/nota ou escreva o gasto, ex.: _mercado 52,30_.',

  receiptConfirm: (r: { merchant: string | null; totalCents: number | null; date: string | null; category: string }) =>
    '🧾 Li o comprovante:\n' +
    `• *Estabelecimento:* ${r.merchant ?? 'não identificado'}\n` +
    `• *Total:* ${r.totalCents !== null ? brl(r.totalCents) : 'não consegui ler'}\n` +
    `• *Data:* ${r.date ? r.date.split('-').reverse().join('/') : 'hoje'}\n` +
    `• *Categoria:* ${categoryLabel(r.category)}\n\n` +
    (r.totalCents !== null
      ? 'Posso registrar? Responda *SIM*, me diga o que corrigir (ex.: _valor 120,50_) ou *NÃO* para descartar.'
      : 'Qual foi o valor total? (ou responda *NÃO* para descartar)'),

  receiptSaved: (r: { merchant: string | null; totalCents: number; category: string; date: string | null }) =>
    `✅ Gasto registrado: *${brl(r.totalCents)}* — ${r.merchant ?? 'comprovante'} (${categoryLabel(r.category)})` +
    (r.date ? ` em ${r.date.split('-').reverse().join('/')}` : ''),

  receiptDiscarded: 'Ok, descartei o comprovante. 👍',

  statementUnsupported:
    'Consigo importar extratos em *OFX* ou *CSV* (Nubank, Inter e outros bancos). 📄\nExporte o extrato no app do banco e me mande o arquivo.',
  statementTooBig: (limit: number) => `Esse arquivo é grande demais (máx. ${mb(limit)}). Tente exportar um período menor.`,
  statementTooManyRows: 'Esse extrato tem lançamentos demais para uma vez só. Tente exportar um período menor (ex.: um mês).',
  statementEmpty: 'Não encontrei lançamentos nesse extrato. 🤔 Confere se o período exportado tem movimentações?',
  statementError: 'Tive um problema para ler esse extrato. Pode tentar de novo daqui a pouco?',
  statementImported: ({ inserted, skipped }: { inserted: number; skipped: number }) =>
    inserted === 0
      ? `Nada novo nesse extrato: ${skipped} ${skipped === 1 ? 'lançamento já estava registrado ou foi ignorado' : 'lançamentos já estavam registrados ou foram ignorados'}. ✅`
      : `✅ Extrato importado: *${inserted}* ${inserted === 1 ? 'lançamento novo' : 'lançamentos novos'}` +
        (skipped ? ` (${skipped} ${skipped === 1 ? 'ignorado' : 'ignorados'}: já registrados, transferências entre suas contas ou pagamento de fatura)` : '') +
        '.\nPergunte, por exemplo: _quanto gastei este mês por categoria?_',
};

const LABELS: Record<ExpenseCategory, string> = {
  ALIMENTACAO: 'Alimentação',
  MERCADO: 'Mercado',
  TRANSPORTE: 'Transporte',
  MORADIA: 'Moradia',
  CONTAS: 'Contas',
  SAUDE: 'Saúde',
  EDUCACAO: 'Educação',
  LAZER: 'Lazer',
  VESTUARIO: 'Vestuário',
  ASSINATURAS: 'Assinaturas',
  CUIDADOS_PESSOAIS: 'Cuidados pessoais',
  PETS: 'Pets',
  VIAGEM: 'Viagem',
  PRESENTES: 'Presentes',
  IMPOSTOS_TAXAS: 'Impostos e taxas',
  OUTROS: 'Outros',
};

export function categoryLabel(c: string): string {
  return LABELS[c as ExpenseCategory] ?? c;
}
