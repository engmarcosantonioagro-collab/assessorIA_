import type Anthropic from '@anthropic-ai/sdk';
import type { ErrorEvent } from '@sentry/node';
import type { User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { describe, expect, it, vi } from 'vitest';
import { cronJobs, type CronDeps } from '../crons/index.js';
import { createMemoryHistory } from '../history.js';
import { createCategorizer } from '../import/categorize.js';
import { createOrchestrator, type MessagesClient } from '../orchestrator.js';
import { createReceiptExtractor } from '../receipts/extract.js';
import { buildServer } from '../server.js';
import { createFakeWebDb } from '../test/fake-db.js';
import { createFinanceRegistry } from '../tools/finance.js';
import { createAlerter, createMemoryDedupe } from './alert.js';
import { EXPECTED_JOBS, runDeadmanCheck, runHeartbeat } from './deadman.js';
import { runCostDigest } from './digest.js';
import { checkHealth } from './health.js';
import { monitored } from './monitor.js';
import { runRetention } from './retention.js';
import { scrubBreadcrumb, scrubEvent, scrubString } from './sentry.js';
import { costMicros, createUsageTracker, overDailyCap, priceFor, usd } from './usage.js';

const TZ = 'America/Campo_Grande';
const at = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();
const NOW = at('2026-12-08T10:00');

function response(model = 'claude-opus-5-5', usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 }, text = 'ok') {
  return { id: 'm', type: 'message', role: 'assistant', model, content: [{ type: 'text', text, citations: null }], stop_reason: 'end_turn', stop_sequence: null, usage } as unknown as Anthropic.Beta.BetaMessage;
}
const clientReturning = (...rs: Anthropic.Beta.BetaMessage[]): MessagesClient => ({ beta: { messages: { create: vi.fn(async () => rs.shift() ?? response()) } } }) as never;

describe('Sentry: limpeza de PII', () => {
  it('mascara telefone, CPF, e-mail, valores, tokens e números longos', () => {
    const s = scrubString('Erro com 5567999998888, +55 (67) 99999-8888, cpf 123.456.789-09, ana@ex.com, R$ 1.234,56, Bearer abc.def, sk_live_abcdef123, /entrar#t=SEGREDO e ?token=xyz');
    expect(s).not.toMatch(/99999|123\.456|ana@|1\.234|abc\.def|sk_live|SEGREDO|xyz/);
    expect(s).toContain('[telefone]');
    expect(s).toContain('[cpf]');
    expect(s).toContain('[email]');
    expect(s).toContain('[valor]');
    expect(s).toContain('#t=[removido]');
  });

  it('evento: só user.id, sem corpo/headers/query, sem variáveis de stack, extras sensíveis removidos', () => {
    const event = {
      message: 'falhou para 5567999998888',
      user: { id: 'u1', username: 'Ana', ip_address: '1.2.3.4', email: 'a@b.com' },
      server_name: 'host',
      request: { method: 'POST', url: 'https://x/web/auth/consume?token=abc', data: { token: 'abc' }, headers: { cookie: 'sid=1' }, query_string: 'token=abc', cookies: { sid: '1' } },
      exception: { values: [{ type: 'Error', value: 'mercado R$ 52,30 de 5567999998888', stacktrace: { frames: [{ filename: 'a.js', vars: { text: 'mercado 52' }, context_line: 'const phone = x' }] } }] },
      extra: { userId: 'u1', job: 'x', text: 'mercado 52,30', nested: { phoneEnc: 'abc', count: 3, description: 'Netflix' } },
      tags: { area: 'tool' },
      breadcrumbs: [{ category: 'console', message: 'log com 5567999998888' }, { category: 'http', data: { url: 'https://graph.facebook.com/x?access_token=zzz', status_code: 500 } }],
    } as unknown as ErrorEvent;
    const out = scrubEvent(event);
    expect(out.user).toEqual({ id: 'u1' });
    expect(out.request).toEqual({ method: 'POST', url: 'https://x/web/auth/consume' });
    expect(out.server_name).toBeUndefined();
    expect(out.message).toBe('falhou para [telefone]');
    expect(out.exception!.values![0]!.value).toBe('mercado [valor] de [telefone]');
    expect(out.exception!.values![0]!.stacktrace!.frames![0]).toEqual({ filename: 'a.js' });
    expect(out.extra).toEqual({ userId: 'u1', job: 'x', text: '[removido]', nested: { phoneEnc: '[removido]', count: 3, description: '[removido]' } });
    expect(out.breadcrumbs).toHaveLength(1);
    expect(JSON.stringify(out)).not.toMatch(/5567999998888|zzz|Ana|52,30|Netflix/);
  });

  it('breadcrumb de console é descartado; chaves curtas não pegam palavras maiores', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'job', data: { stop: 'end_turn', total: 3, to: '5567' } })!.data).toEqual({ stop: 'end_turn', total: 3, to: '[removido]' });
  });
});

describe('custo de IA', () => {
  it('preço por modelo (com sufixo de data) e custo em micro-dólares inteiros', () => {
    const opus = priceFor('claude-opus-5-5').price;
    expect(costMicros({ input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 }, opus)).toBe(4000 + 10000 + 400 + 500);
    expect(priceFor('claude-sonnet-5-5-20261101')).toMatchObject({ known: true, price: { input: 2 } });
    expect(priceFor('claude-modelo-novo')).toMatchObject({ known: false, price: { output: 40 } });
    expect(costMicros({ input_tokens: 3, output_tokens: 0 }, priceFor('claude-haiku-5-5').price)).toBe(0);
    expect(usd(14_900)).toBe('US$ 0,0149');
    expect(usd(3_210_000)).toBe('US$ 3,21');
  });

  it('trackUsage grava a linha e nunca lança', async () => {
    const w = createFakeWebDb();
    const tracker = createUsageTracker({ db: w.db, now: () => NOW });
    await tracker.track({ userId: 'u1', feature: 'chat', response: response() });
    expect(w.llmUsage.rows[0]).toMatchObject({ userId: 'u1', feature: 'chat', model: 'claude-opus-5-5', inputTokens: 1000, cacheReadTokens: 2000, costMicros: 14900 });
    const broken = createUsageTracker({ db: { llmUsage: { create: async () => Promise.reject(new Error('db fora')) } } as never, log: { warn: vi.fn() } });
    await expect(broken.track({ userId: null, feature: 'chat', response: response() })).resolves.toBeUndefined();
  });

  it('todas as chamadas ao modelo registram uso: chat (cada iteração), comprovante e categorização', async () => {
    const w = createFakeWebDb();
    const usage = createUsageTracker({ db: w.db });
    const u = { id: 'u1', name: 'Ana', timezone: TZ, plan: 'FREE', subscriptionStatus: 'NONE' } as unknown as User;
    const orchestrator = createOrchestrator({
      client: clientReturning(
        { ...response(), content: [{ type: 'tool_use', id: 't1', name: 'listar_recorrentes', input: {} }], stop_reason: 'tool_use' } as never,
        response('claude-opus-5-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      ),
      db: w.db,
      history: createMemoryHistory(),
      tools: createFinanceRegistry(),
      model: 'claude-opus-5-5',
      usage,
      now: () => NOW,
    });
    await orchestrator.handleMessage(u, 'minhas assinaturas?');
    expect(w.llmUsage.rows.map((r) => [r.feature, r.userId])).toEqual([['chat', 'u1'], ['chat', 'u1']]);

    const extractor = createReceiptExtractor({ client: clientReturning(response('claude-opus-5-5', undefined, JSON.stringify({ is_receipt: false, merchant: null, total_cents: null, date: null, category: null }))), model: 'claude-opus-5-5', usage });
    await extractor.extract({ data: Buffer.from('x'), mimeType: 'image/jpeg', now: DateTime.fromJSDate(NOW), userId: 'u1' });
    const categorizer = createCategorizer({ client: clientReturning(response('claude-sonnet-5-5', undefined, JSON.stringify({ results: [] }))), model: 'claude-opus-5-5', usage });
    await categorizer.categorize([{ kind: 'EXPENSE', description: 'uber', normDesc: 'uber' }], { userId: 'u1' });
    expect(w.llmUsage.rows.slice(2).map((r) => [r.feature, r.userId, r.model])).toEqual([
      ['receipt', 'u1', 'claude-opus-5-5'],
      ['categorize', 'u1', 'claude-sonnet-5-5'],
    ]);
  });

  it('overDailyCap: soma o dia no fuso do usuário; teto 0 desliga', async () => {
    const w = createFakeWebDb();
    const add = (createdAt: Date, costMicros: number, userId = 'u1') => (w.db as never as { llmUsage: { create: (a: object) => Promise<unknown> } }).llmUsage.create({ data: { userId, feature: 'chat', model: 'm', costMicros, createdAt } });
    await add(at('2026-12-07T23:59'), 900_000); // ontem (no fuso)
    await add(at('2026-12-08T00:01'), 600_000);
    await add(at('2026-12-08T09:00'), 300_000);
    await add(at('2026-12-08T09:00'), 5_000_000, 'outro');
    const u = { id: 'u1', timezone: TZ };
    expect(await overDailyCap(w.db, u, { capMicros: 1_000_000, now: NOW })).toEqual({ over: false, spentMicros: 900_000 });
    await add(at('2026-12-08T09:30'), 100_000);
    expect(await overDailyCap(w.db, u, { capMicros: 1_000_000, now: NOW })).toEqual({ over: true, spentMicros: 1_000_000 });
    expect((await overDailyCap(w.db, u, { capMicros: 0, now: NOW })).over).toBe(false);
  });
});

describe('alertAdmin', () => {
  it('posta no webhook (Slack/Discord), com scrub e dedupe por chave', async () => {
    const posts: { url: string; body: { text: string; content: string } }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      posts.push({ url, body: JSON.parse(init.body as string) });
      return new Response('ok');
    });
    const a = createAlerter({ webhookUrl: 'https://hooks.example/x', environment: 'production', fetch: fetchMock as never, dedupe: createMemoryDedupe() });
    expect(await a.alert('Falha para 5567999998888', { level: 'error', key: 'k' })).toBe(true);
    expect(await a.alert('de novo', { key: 'k' })).toBe(false);
    expect(await a.alert('sem chave')).toBe(true);
    expect(posts[0]).toEqual({ url: 'https://hooks.example/x', body: { text: '🚨 [production] Falha para [telefone]', content: '🚨 [production] Falha para [telefone]' } });
    expect(posts).toHaveLength(2);
  });

  it('sem webhook ou com erro de rede: não lança, devolve false', async () => {
    expect(await createAlerter({ environment: 'dev' }).alert('x')).toBe(false);
    const a = createAlerter({ webhookUrl: 'https://hooks.example/x', environment: 'dev', fetch: vi.fn(async () => Promise.reject(new Error('rede'))) as never });
    expect(await a.alert('x')).toBe(false);
  });
});

describe('monitored()', () => {
  it('registra JobRun OK com duração e resumo (só contagens)', async () => {
    const w = createFakeWebDb();
    let t = NOW.getTime();
    const run = monitored('weekly-summary', async () => ({ sent: 3, skipped: 1, users: ['a', 'b'], detail: { x: 1 } }), { db: w.db, now: () => new Date((t += 1500)) });
    expect(await run()).toMatchObject({ sent: 3 });
    expect(w.jobRun.rows[0]).toMatchObject({ job: 'weekly-summary', status: 'OK', durationMs: 1500, result: { sent: 3, skipped: 1, users: 2 }, error: null });
  });

  it('falha: JobRun FAILED, Sentry e alerta; nunca lança', async () => {
    const w = createFakeWebDb();
    const capture = vi.fn();
    const alert = { alert: vi.fn(async () => true) };
    const run = monitored('monthly-report', async () => Promise.reject(new Error('timeout ao enviar para 5567999998888')), { db: w.db, capture, alert, now: () => NOW });
    await expect(run()).resolves.toBeUndefined();
    expect(w.jobRun.rows[0]).toMatchObject({ status: 'FAILED', error: 'timeout ao enviar para [telefone]' });
    expect(capture).toHaveBeenCalledWith(expect.any(Error), { tags: { job: 'monthly-report' } });
    expect(alert.alert).toHaveBeenCalledWith('Cron *monthly-report* falhou: timeout ao enviar para [telefone]', { level: 'error', key: 'job:monthly-report', ttlSeconds: 3600 });
  });

  it('banco fora não impede o job de rodar', async () => {
    const fn = vi.fn(async () => 1);
    const run = monitored('x', fn, { db: { jobRun: { create: async () => Promise.reject(new Error('db')) } } as never, log: { info: vi.fn(), warn: vi.fn() } });
    expect(await run()).toBe(1);
  });

  it('todo cron agendado é vigiado pelo dead-man (exceto o próprio)', () => {
    const jobs = cronJobs({} as CronDeps);
    expect(new Set(jobs.map((j) => j.name)).size).toBe(jobs.length);
    for (const j of jobs.filter((j) => j.name !== 'deadman')) expect(EXPECTED_JOBS, j.name).toHaveProperty(j.name);
  });
});

describe('heartbeat e dead-man', () => {
  it('heartbeat pinga a URL externa; erro HTTP vira falha (registrada pelo monitored)', async () => {
    const ok = vi.fn(async () => new Response('OK'));
    expect(await runHeartbeat({ pingUrl: 'https://hc.example/uuid', fetch: ok as never })).toEqual({ pinged: true });
    expect(ok).toHaveBeenCalledWith('https://hc.example/uuid', expect.objectContaining({ method: 'GET' }));
    await expect(runHeartbeat({ pingUrl: 'https://hc.example/uuid', fetch: vi.fn(async () => new Response('', { status: 500 })) as never })).rejects.toThrow('500');
    expect(await runHeartbeat({})).toEqual({ pinged: false });
  });

  it('alerta cron sem execução OK no intervalo; respeita o boot recente', async () => {
    const w = createFakeWebDb();
    const jr = (w.db as never as { jobRun: { create: (a: object) => Promise<unknown> } }).jobRun;
    await jr.create({ data: { job: 'heartbeat', status: 'OK', startedAt: new Date(NOW.getTime() - 10 * 60_000) } });
    await jr.create({ data: { job: 'recurring-detection', status: 'OK', startedAt: new Date(NOW.getTime() - 30 * 3600_000) } });
    await jr.create({ data: { job: 'recurring-reminder', status: 'FAILED', startedAt: new Date(NOW.getTime() - 3600_000) } });
    const alert = { alert: vi.fn(async () => true) };
    const expected = { heartbeat: 15, 'recurring-detection': 26 * 60, 'recurring-reminder': 26 * 60 };
    const oldBoot = new Date(NOW.getTime() - 3 * 86_400_000);
    expect(await runDeadmanCheck({ db: w.db, alert, bootAt: oldBoot, now: () => NOW, expected })).toEqual({ stale: ['recurring-detection', 'recurring-reminder'] });
    expect(alert.alert).toHaveBeenCalledWith(expect.stringContaining('*recurring-detection* sem execução OK há 30h00'), expect.objectContaining({ key: 'deadman:recurring-detection' }));
    // Deploy há 1h: os crons diários ainda têm prazo.
    expect(await runDeadmanCheck({ db: w.db, bootAt: new Date(NOW.getTime() - 3600_000), now: () => NOW, expected })).toEqual({ stale: [] });
  });
});

describe('/health', () => {
  const db = (ok = true, hbMinutes: number | null = 2) => ({
    $queryRaw: vi.fn(async () => (ok ? [{ '?column?': 1 }] : Promise.reject(new Error('down')))),
    jobRun: { findFirst: vi.fn(async () => (hbMinutes === null ? null : { startedAt: new Date(NOW.getTime() - hbMinutes * 60_000) })) },
  });
  const bootAt = new Date(NOW.getTime() - 86_400_000);

  it('ok, degradado (heartbeat parado, fila acumulada) e fora (banco/Redis)', async () => {
    const redis = { ping: async () => 'PONG' };
    const queue = { getJobCounts: async () => ({ waiting: 3, failed: 1 }) };
    expect(await checkHealth({ db: db() as never, redis, queue, bootAt, now: () => NOW })).toEqual({
      httpStatus: 200,
      body: { status: 'ok', checks: { db: 'ok', redis: 'ok', heartbeat: 'ok', queue: 'ok' }, queue: { waiting: 3, failed: 1 }, uptimeSeconds: 86_400 },
    });
    expect((await checkHealth({ db: db(true, 40) as never, redis, bootAt, now: () => NOW })).body).toMatchObject({ status: 'degraded', checks: { heartbeat: 'stale' } });
    expect((await checkHealth({ db: db(true, null) as never, bootAt: new Date(NOW.getTime() - 60_000), now: () => NOW })).body.checks.heartbeat).toBe('starting');
    expect((await checkHealth({ db: db() as never, redis, queue: { getJobCounts: async () => ({ waiting: 900, failed: 0 }) }, bootAt, now: () => NOW })).body.checks.queue).toBe('backlog');
    expect(await checkHealth({ db: db(false) as never, redis, bootAt, now: () => NOW })).toMatchObject({ httpStatus: 503, body: { status: 'down', checks: { db: 'down' } } });
    expect((await checkHealth({ db: db() as never, redis: { ping: async () => Promise.reject(new Error('x')) }, bootAt, now: () => NOW })).httpStatus).toBe(503);
  });

  it('rota GET /health usa o check e não faz cache', async () => {
    const app = await buildServer({ appSecret: 's', verifyToken: 'v', enqueueInbound: async () => {}, health: () => checkHealth({ db: db(false) as never, bootAt, now: () => NOW }) });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ status: 'down' });
    await app.close();
  });

  it('erros 5xx não tratados vão para o onError (Sentry) e não vazam detalhes', async () => {
    const onError = vi.fn();
    const app = await buildServer({ appSecret: 's', verifyToken: 'v', enqueueInbound: async () => {}, onError, health: async () => Promise.reject(new Error('x')) });
    app.get('/boom', async () => {
      throw new Error('segredo interno');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'erro interno' });
    expect(onError).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

describe('digest de custo e retenção', () => {
  it('digest diário: totais de ontem, comparação, recurso, modelo, top usuários, teto e crons com falha', async () => {
    const w = createFakeWebDb();
    const db = w.db as never as Record<string, { create: (a: object) => Promise<unknown> }>;
    const add = (iso: string, userId: string | null, feature: string, model: string, cost: number) =>
      db.llmUsage!.create({ data: { userId, feature, model, costMicros: cost, inputTokens: 1_500_000, outputTokens: 2000, createdAt: at(iso) } });
    await add('2026-12-07T10:00', 'u1', 'chat', 'claude-opus-5-5', 1_200_000);
    await add('2026-12-07T11:00', 'u2', 'receipt', 'claude-opus-5-5', 300_000);
    await add('2026-12-07T12:00', null, 'categorize', 'claude-sonnet-5-5', 100_000);
    await add('2026-12-06T12:00', 'u1', 'chat', 'claude-opus-5-5', 800_000);
    await add('2026-12-08T09:00', 'u1', 'chat', 'claude-opus-5-5', 999_999); // hoje: fora
    await db.jobRun!.create({ data: { job: 'recurring-reminder', status: 'FAILED', startedAt: at('2026-12-07T09:00') } });
    const alert = { alert: vi.fn(async () => true) };
    const r = await runCostDigest({ db: w.db, alert, capMicros: 1_000_000, now: () => at('2026-12-08T08:30') });
    expect(r).toEqual({ totalMicros: 1_600_000, calls: 3, users: 2, overCap: 1, failedJobs: 1 });
    const [text, opts] = alert.alert.mock.calls[0] as unknown as [string, object];
    expect(text).toContain('Custo de IA — 07/12/2026');
    expect(text).toContain('Total: *US$ 1,60* em 3 chamadas (+100% vs. dia anterior: US$ 0,80)');
    expect(text).toContain('Por recurso: chat US$ 1,20 · receipt US$ 0,30 · categorize US$ 0,10');
    expect(text).toContain('Por modelo: claude-opus-5-5 US$ 1,50 · claude-sonnet-5-5 US$ 0,10');
    expect(text).toContain('entrada 4,5M');
    expect(text).toContain('Top usuários (id): u1 US$ 1,20 · u2 US$ 0,30');
    expect(text).toContain('Usuários no teto diário: 1');
    expect(text).toContain('Crons com falha: recurring-reminder ×1');
    expect(opts).toEqual({ level: 'info', key: 'digest:2026-12-07', ttlSeconds: 26 * 3600 });
  });

  it('retenção apaga o que tem mais de 90 dias e mantém o resto', async () => {
    const w = createFakeWebDb();
    const db = w.db as never as Record<string, { create: (a: object) => Promise<unknown>; rows: unknown[] }>;
    const old = new Date(NOW.getTime() - 91 * 86_400_000);
    const recent = new Date(NOW.getTime() - 89 * 86_400_000);
    for (const createdAt of [old, recent]) await db.llmUsage!.create({ data: { userId: 'u1', feature: 'chat', model: 'm', costMicros: 1, createdAt } });
    for (const startedAt of [old, recent]) await db.jobRun!.create({ data: { job: 'x', status: 'OK', startedAt } });
    for (const processedAt of [old, recent]) await db.stripeEvent!.create({ data: { type: 't', processedAt } });
    await db.webLoginToken!.create({ data: { userId: 'u1', tokenHash: 'a', expiresAt: old } });
    await db.webLoginToken!.create({ data: { userId: 'u1', tokenHash: 'b', expiresAt: recent } });
    await db.webSession!.create({ data: { userId: 'u1', tokenHash: 'c', expiresAt: new Date(NOW.getTime() + 86_400_000), revokedAt: old } });
    await db.webSession!.create({ data: { userId: 'u1', tokenHash: 'd', expiresAt: new Date(NOW.getTime() + 86_400_000), revokedAt: null } });
    expect(await runRetention({ db: w.db, now: () => NOW })).toEqual({ llmUsage: 1, jobRuns: 1, stripeEvents: 1, loginTokens: 1, sessions: 1 });
    expect(w.llmUsage.rows).toHaveLength(1);
    expect(w.webSession.rows.map((s) => s.tokenHash)).toEqual(['d']);
  });
});
