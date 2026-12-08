import type { User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import type { FamilyScope } from '../family/scope.js';
import { brl } from '../money.js';
import { isWithinServiceWindow, type DocumentPayload, type Recipient, type SendResult } from '../whatsapp/send.js';
import { isEmptyReport, reportData, type ReportData, type ReportDb } from './data.js';
import { buildPdf } from './pdf.js';

export const MONTHLY_REPORT_TEMPLATE = 'relatorio_mensal';

export interface ReportDeps {
  db: ReportDb;
  scope?: FamilyScope;
  /** Documento livre (janela de 24h aberta). */
  sendDocument: (u: Recipient, doc: DocumentPayload) => Promise<SendResult>;
  /** Template `relatorio_mensal` com o PDF no cabeçalho (fora da janela). */
  sendDocumentTemplate: (u: Recipient, name: string, params: string[], doc: DocumentPayload) => Promise<SendResult>;
  now?: () => Date;
}

export type SendReportResult =
  | { ok: true; via: 'document' | 'template'; data: ReportData }
  | { ok: false; reason: 'empty'; data: ReportData }
  | { ok: false; reason: string; data?: ReportData };

export const reportFilename = (month: string) => `relatorio-${month}.pdf`;

/** Gera o relatório de um mês e envia o PDF no WhatsApp (documento na janela; template fora dela). */
export async function sendReport(u: User, month: string, deps: ReportDeps, opts: { allowEmpty?: boolean } = {}): Promise<SendReportResult> {
  const nowDate = deps.now?.() ?? new Date();
  const data = await reportData(deps, u, month, nowDate);
  if (isEmptyReport(data) && !opts.allowEmpty) return { ok: false, reason: 'empty', data };
  const pdf: DocumentPayload = {
    data: await buildPdf(data),
    filename: reportFilename(data.month),
    mimeType: 'application/pdf',
    caption: `📄 Relatório de ${data.monthLabel.toLowerCase()}${data.partial ? ' (parcial)' : ''}.`,
  };
  if (isWithinServiceWindow(u.lastInboundAt, nowDate)) {
    const res = await deps.sendDocument(u, pdf);
    return res.ok ? { ok: true, via: 'document', data } : { ok: false, reason: res.reason, data };
  }
  const name = u.name?.trim().split(/\s+/)[0] || 'tudo bem';
  const res = await deps.sendDocumentTemplate(u, MONTHLY_REPORT_TEMPLATE, [name, data.monthLabel.toLowerCase(), brl(data.expenseCents), brl(data.balanceCents)], pdf);
  return res.ok ? { ok: true, via: 'template', data } : { ok: false, reason: res.reason, data };
}

/** Mês do relatório automático: o mês fechado anterior, no fuso do usuário. */
export function reportMonthFor(u: Pick<User, 'timezone'>, nowDate: Date): string {
  const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
  return DateTime.fromJSDate(nowDate, { zone }).minus({ months: 1 }).toFormat('yyyy-MM');
}
