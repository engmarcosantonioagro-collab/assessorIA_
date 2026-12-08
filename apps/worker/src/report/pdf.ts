import PDFDocument from 'pdfkit';
import { brl } from '../money.js';
import type { ReportData } from './data.js';

/** Paleta: texto em tintas neutras; série única em azul; status sempre com rótulo (nunca só cor). */
const C = {
  text: '#1f2328',
  muted: '#656d76',
  line: '#e6e8eb',
  track: '#eef0f2',
  series: '#257de0',
  good: '#0aac23',
  warning: '#fbb315',
  critical: '#dc3c3d',
};
const STATUS = {
  ok: { color: C.good, label: 'Dentro da meta' },
  warning: { color: C.warning, label: 'Atenção' },
  exceeded: { color: C.critical, label: 'Estourou' },
} as const;

const MAX_CATEGORIES = 8;

function comparison(cur: number, prev: number): string {
  if (prev <= 0) return 'sem gastos no mês anterior';
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return `igual ao mês anterior (${brl(prev)})`;
  return `${Math.abs(pct)}% ${pct > 0 ? 'a mais' : 'a menos'} que no mês anterior (${brl(prev)})`;
}

/** Até 8 categorias; o resto vira "Outras" (nunca uma cor nova por categoria). */
function foldCategories(list: ReportData['expensesByCategory']) {
  if (list.length <= MAX_CATEGORIES) return list;
  const head = list.slice(0, MAX_CATEGORIES - 1);
  const rest = list.slice(MAX_CATEGORIES - 1);
  return [...head, { label: 'Outras', cents: rest.reduce((n, c) => n + c.cents, 0), pct: rest.reduce((n, c) => n + c.pct, 0) }];
}

/**
 * Gera o PDF do relatório em memória (nada vai para o disco). `compress: false` só nos testes,
 * para conseguir ler o texto do PDF.
 */
export function buildPdf(data: ReportData, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    bufferPages: true,
    compress: opts.compress ?? true,
    info: { Title: `Relatório mensal — ${data.monthLabel}`, Author: 'Assessoria Financeira', Producer: 'Assessoria Financeira', Creator: 'Assessoria Financeira' },
    lang: 'pt-BR',
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom - 24;
  const ensure = (h: number) => {
    if (doc.y + h > bottom()) doc.addPage();
  };
  const text = (s: string, x: number, y: number, o: { size?: number; color?: string; bold?: boolean; width?: number; align?: 'left' | 'right' } = {}) => {
    doc
      .font(o.bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(o.size ?? 10)
      .fillColor(o.color ?? C.text)
      .text(s, x, y, { width: o.width, align: o.align ?? 'left', lineBreak: false, ellipsis: o.width ? true : undefined, height: o.width ? (o.size ?? 10) * 1.4 : undefined });
  };
  /** Barra horizontal com ponta de dados arredondada (4px) e base reta. */
  const bar = (x: number, y: number, w: number, h: number, color: string) => {
    if (w < 0.5) return;
    doc.roundedRect(x, y, w, h, Math.min(4, w / 2, h / 2)).fill(color);
    doc.rect(x, y, Math.min(4, w), h).fill(color);
  };
  const section = (title: string, needed: number) => {
    ensure(needed + 34);
    doc.y += 18;
    text(title, left, doc.y, { size: 12, bold: true });
    doc.y += 20;
  };

  // Cabeçalho
  text('RELATÓRIO MENSAL', left, 48, { size: 9, color: C.muted, bold: true });
  text(data.monthLabel, left, 62, { size: 22, bold: true });
  const sub = [
    data.userName,
    data.partial ? `Parcial, gerado em ${data.generatedAt}` : `Gerado em ${data.generatedAt}`,
    data.familyMembers ? `Inclui lançamentos não privados da família (${data.familyMembers} membros)` : null,
  ].filter(Boolean).join(' · ');
  text(sub, left, 92, { size: 9, color: C.muted, width });
  doc.moveTo(left, 112).lineTo(left + width, 112).lineWidth(1).strokeColor(C.line).stroke();

  // Indicadores
  const gap = 12;
  const tileW = (width - gap * 2) / 3;
  const tiles = [
    { label: 'Gastos', value: brl(data.expenseCents), note: comparison(data.expenseCents, data.previousExpenseCents).replace(/R\$ /g, 'R$\u00A0') },
    { label: 'Receitas', value: brl(data.incomeCents), note: `${data.incomeCount} ${data.incomeCount === 1 ? 'lançamento' : 'lançamentos'}` },
    { label: 'Saldo', value: brl(data.balanceCents), note: data.balanceCents >= 0 ? 'receitas menos gastos' : 'gastou mais do que recebeu' },
  ];
  tiles.forEach((t, i) => {
    const x = left + i * (tileW + gap);
    doc.roundedRect(x, 126, tileW, 72, 6).lineWidth(1).strokeColor(C.line).stroke();
    text(t.label, x + 12, 138, { size: 9, color: C.muted });
    text(t.value, x + 12, 152, { size: 16, bold: true, width: tileW - 24 });
    doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(t.note, x + 12, 176, { width: tileW - 24, height: 20, ellipsis: true });
  });
  doc.y = 206;

  if (data.expenseCount === 0 && data.incomeCount === 0) {
    doc.y += 24;
    text(`Nenhum lançamento em ${data.monthLabel.toLowerCase()}.`, left, doc.y, { size: 11, color: C.muted });
    doc.y += 20;
  }

  // Gastos por categoria
  const cats = foldCategories(data.expensesByCategory);
  if (cats.length) {
    section('Gastos por categoria', Math.min(cats.length, 3) * 22);
    const labelW = 120;
    const tipW = 120;
    const maxW = width - labelW - tipW;
    const max = Math.max(...cats.map((c) => c.cents));
    for (const c of cats) {
      ensure(22);
      const y = doc.y;
      text(c.label, left, y + 1, { size: 9.5, width: labelW - 8 });
      const w = max > 0 ? (c.cents / max) * maxW : 0;
      bar(left + labelW, y, w, 12, C.series);
      text(`${brl(c.cents)} · ${c.pct}%`, left + labelW + w + 6, y + 1.5, { size: 9, width: tipW });
      doc.y = y + 22;
    }
  }

  // Metas
  if (data.goals.length) {
    section('Metas', 24);
    const trackW = 200;
    for (const g of data.goals) {
      ensure(34);
      const y = doc.y;
      const st = STATUS[g.status];
      text(g.label, left, y, { size: 9.5, width: 112 });
      text(`${brl(g.spentCents)} de ${brl(g.limitCents)} (${g.pct}%)`, left, y + 13, { size: 8.5, color: C.muted, width: 200 });
      doc.roundedRect(left + 200, y + 5, trackW, 8, 4).fill(C.track);
      bar(left + 200, y + 5, (Math.min(g.pct, 100) / 100) * trackW, 8, st.color);
      doc.circle(left + 200 + trackW + 14, y + 9, 3.5).fill(st.color);
      text(st.label, left + 200 + trackW + 22, y + 3, { size: 9.5, bold: true, width: width - (200 + trackW + 22) });
      doc.y = y + 32;
    }
  }

  // Maiores gastos
  if (data.topExpenses.length) {
    section('Maiores gastos', 40);
    const cols = { day: left, desc: left + 44, cat: left + 300, value: left + width - 100 };
    const head = doc.y;
    text('Dia', cols.day, head, { size: 8.5, color: C.muted });
    text('Descrição', cols.desc, head, { size: 8.5, color: C.muted });
    text('Categoria', cols.cat, head, { size: 8.5, color: C.muted });
    text('Valor', cols.value, head, { size: 8.5, color: C.muted, width: 100, align: 'right' });
    doc.y = head + 16;
    for (const e of data.topExpenses) {
      ensure(20);
      const y = doc.y;
      doc.moveTo(left, y - 4).lineTo(left + width, y - 4).lineWidth(0.5).strokeColor(C.line).stroke();
      text(e.day, cols.day, y, { size: 9.5 });
      text(e.author ? `${e.description} (${e.author})` : e.description, cols.desc, y, { size: 9.5, width: cols.cat - cols.desc - 10 });
      text(e.category, cols.cat, y, { size: 9.5, width: cols.value - cols.cat - 10 });
      text(brl(e.cents), cols.value, y, { size: 9.5, width: 100, align: 'right' });
      doc.y = y + 20;
    }
  }

  // Receitas
  if (data.incomesByCategory.length) {
    section('Receitas por categoria', 20);
    for (const c of data.incomesByCategory) {
      ensure(18);
      const y = doc.y;
      text(c.label, left, y, { size: 9.5, width: 200 });
      text(`${brl(c.cents)} · ${c.pct}%`, left + width - 160, y, { size: 9.5, width: 160, align: 'right' });
      doc.y = y + 18;
    }
  }

  // Recorrentes
  if (data.recurrings.length) {
    section('Cobranças recorrentes', 40);
    for (const r of data.recurrings) {
      ensure(18);
      const y = doc.y;
      text(r.description, left, y, { size: 9.5, width: 220 });
      text(`${r.period} · ${brl(r.cents)}`, left + 230, y, { size: 9.5, color: C.muted, width: 140 });
      text(`${brl(r.monthlyCents)}/mês`, left + width - 110, y, { size: 9.5, width: 110, align: 'right' });
      doc.y = y + 18;
    }
    ensure(20);
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.5).strokeColor(C.line).stroke();
    text(`Total mensal estimado: ${brl(data.recurringMonthlyCents)}`, left, doc.y + 6, { size: 9.5, bold: true, width, align: 'right' });
    doc.y += 24;
  }

  // Rodapé em todas as páginas
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    text(`Assessoria Financeira · ${data.monthLabel} · página ${i + 1} de ${range.count}`, left, doc.page.height - 36, { size: 8, color: C.muted, width, align: 'right' });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}
