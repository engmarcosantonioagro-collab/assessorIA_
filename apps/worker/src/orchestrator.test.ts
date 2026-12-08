import type Anthropic from '@anthropic-ai/sdk';
import AnthropicSdk from '@anthropic-ai/sdk';
import { OnboardingStep, type User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, type HistoryStore } from './history.js';
import { captureError } from './observability/sentry.js';
import {
  createOrchestrator,
  MAX_ITERATIONS,
  REPLY_ERROR,
  REPLY_LOOP_LIMIT,
  REPLY_REFUSAL,
  type MessagesClient,
} from './orchestrator.js';
import { STABLE_SYSTEM_PROMPT } from './prompt.js';
import { createFakeFinanceDb } from './test/fake-db.js';
import { createFinanceRegistry } from './tools/finance.js';

vi.mock('./observability/sentry.js', () => ({ captureError: vi.fn() }));

// 2026-12-07 03:30 UTC = 2026-12-06 23:30 em Campo Grande (UTC-4).
const NOW = new Date('2026-12-07T03:30:00Z');

const user: User = {
  id: 'u1',
  phoneEnc: 'x',
  phoneHash: 'h',
  name: 'Maria',
  timezone: 'America/Campo_Grande',
  locale: 'pt-BR',
  currency: 'BRL',
  lastInboundAt: NOW,
  onboardingStep: OnboardingStep.DONE,
  termsVersion: '2026-12-01',
  termsAcceptedAt: NOW,
  weeklySummaryOptIn: false,
  weeklySummaryOptInAt: null, weeklySummarySentWeek: null, householdId: null, householdJoinedAt: null,
  plan: 'PRO',
  subscriptionStatus: 'ACTIVE',
  stripeCustomerId: 'cus_1',
  stripeSubscriptionId: 'sub_1',
  trialEndsAt: null,
  currentPeriodEnd: new Date('2026-12-30T00:00:00Z'),
  cancelAtPeriodEnd: false,
  trialReminderSentAt: null,
  monthlyReportEnabled: true,
  createdAt: NOW,
  updatedAt: NOW,
};

type Block = Anthropic.Beta.BetaContentBlock;
let seq = 0;

function message(content: unknown[], stop_reason: Anthropic.Beta.BetaMessage['stop_reason']): Anthropic.Beta.BetaMessage {
  return {
    id: `msg_${++seq}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: content as Block[],
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as Anthropic.Beta.BetaMessage;
}
const text = (t: string) => message([{ type: 'text', text: t, citations: null }], 'end_turn');
const toolUse = (...calls: [string, unknown][]) =>
  message(
    [
      { type: 'thinking', thinking: '', signature: 'sig' },
      ...calls.map(([name, input]) => ({ type: 'tool_use', id: `tu_${++seq}`, name, input })),
    ],
    'tool_use',
  );

/** Cliente Anthropic mockado: devolve respostas roteirizadas e guarda cópias das requisições. */
function mockClient(...responses: (Anthropic.Beta.BetaMessage | Error)[]) {
  const requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const create = vi.fn(async (body: Anthropic.Beta.MessageCreateParamsNonStreaming) => {
    requests.push(structuredClone(body));
    const next = responses.shift() ?? text('(fim do roteiro)');
    if (next instanceof Error) throw next;
    return next;
  });
  const client: MessagesClient = { beta: { messages: { create } } };
  return { client, requests, create };
}

let fin: ReturnType<typeof createFakeFinanceDb>;
let history: ReturnType<typeof createMemoryHistory>;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function setup(client: MessagesClient) {
  return createOrchestrator({
    client,
    db: fin.db,
    history,
    tools: createFinanceRegistry(),
    model: 'claude-opus-5-5',
    now: () => NOW,
    log,
  });
}

/** Último tool_result enviado ao modelo. */
function toolResults(req: Anthropic.Beta.MessageCreateParamsNonStreaming) {
  const last = req.messages.at(-1)!;
  return last.content as Anthropic.Beta.BetaToolResultBlockParam[];
}

beforeEach(() => {
  fin = createFakeFinanceDb();
  history = createMemoryHistory();
  vi.clearAllMocks();
});

describe('handleMessage', () => {
  it('registra gasto via tool use e responde com o texto final', async () => {
    const { client, requests } = mockClient(
      toolUse(['registrar_gasto', { valor_centavos: 5230, categoria: 'MERCADO', descricao: 'mercado' }]),
      text('✅ Gasto registrado: *R$ 52,30* — mercado (Mercado)'),
    );
    const reply = await setup(client).handleMessage(user, 'mercado 52,30');

    expect(reply).toBe('✅ Gasto registrado: *R$ 52,30* — mercado (Mercado)');
    expect(fin.expenses).toHaveLength(1);
    expect(fin.expenses[0]).toMatchObject({ userId: 'u1', amountCents: 5230, category: 'MERCADO', source: 'TEXT', private: false, paidAt: NOW });

    // Segunda chamada: assistant reenviado intacto (com thinking) + tool_result.
    expect(requests).toHaveLength(2);
    const second = requests[1]!;
    expect(second.messages.at(-2)).toMatchObject({ role: 'assistant' });
    expect((second.messages.at(-2)!.content as Block[])[0]).toMatchObject({ type: 'thinking', signature: 'sig' });
    const [result] = toolResults(second);
    expect(result!.is_error).toBeUndefined();
    expect(JSON.parse(result!.content as string).registrado).toMatchObject({ valor: 'R$ 52,30', categoria: 'MERCADO' });
  });

  it('monta a requisição com modelo, caching, data no fuso do usuário e tools registradas', async () => {
    const { client, requests } = mockClient(text('oi'));
    await setup(client).handleMessage(user, 'oi');
    const req = requests[0]!;

    expect(req.model).toBe('claude-opus-5-5');
    expect(req.output_config).toEqual({ effort: 'medium' });
    expect(req.cache_control).toEqual({ type: 'ephemeral' });
    expect(req.fallbacks).toBe('default');
    expect(req.betas).toContain('server-side-fallback-2026-07-01');
    expect(req.tool_choice).toBeUndefined();

    const system = req.system as Anthropic.Beta.BetaTextBlockParam[];
    expect(system[0]).toEqual({ type: 'text', text: STABLE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } });
    expect(system[1]!.text).toContain('Data de hoje: 2026-12-06');
    expect(system[1]!.text).toContain('23:30');
    expect(system[1]!.text).toContain('America/Campo_Grande');
    expect(system[1]!.text).toContain('Maria');
    expect(system[1]!.cache_control).toBeUndefined();

    expect((req.tools as Anthropic.Beta.BetaTool[]).map((t) => t.name)).toEqual([
      'registrar_gasto',
      'registrar_receita',
      'listar_gastos',
      'editar_lancamento',
      'excluir_lancamento',
      'resumo_periodo',
      'listar_recorrentes',
      'ignorar_recorrente',
      'relatorio_pdf',
      'config_relatorio',
    ]);
    for (const t of req.tools as Anthropic.Beta.BetaTool[]) {
      expect(t.description!.length).toBeGreaterThan(20);
      expect(t.input_schema.type).toBe('object');
      expect(t.input_schema).not.toHaveProperty('$schema');
    }
  });

  it('o prompt estável não muda entre usuários e horários (prefixo de cache)', async () => {
    const a = mockClient(text('a'));
    const b = mockClient(text('b'));
    await setup(a.client).handleMessage(user, 'x');
    await createOrchestrator({
      client: b.client, db: fin.db, history, tools: createFinanceRegistry(), model: 'claude-opus-5-5',
      now: () => new Date('2027-01-01T12:00:00Z'),
    }).handleMessage({ ...user, id: 'u2', name: 'João', timezone: 'America/Sao_Paulo' }, 'y');
    const sa = a.requests[0]!.system as Anthropic.Beta.BetaTextBlockParam[];
    const sb = b.requests[0]!.system as Anthropic.Beta.BetaTextBlockParam[];
    expect(sa[0]).toEqual(sb[0]);
    expect(a.requests[0]!.tools).toEqual(b.requests[0]!.tools);
  });

  it('entrada inválida vira tool_result is_error, sem lançar nem gravar', async () => {
    const { client, requests } = mockClient(
      toolUse(['registrar_gasto', { valor_centavos: 52.3, categoria: 'COMIDA', descricao: 'x' }]),
      text('Pode confirmar o valor?'),
    );
    const reply = await setup(client).handleMessage(user, 'gastei 52,3');
    expect(reply).toBe('Pode confirmar o valor?');
    expect(fin.expenses).toHaveLength(0);
    const [result] = toolResults(requests[1]!);
    expect(result!.is_error).toBe(true);
    expect(result!.content).toContain('valor_centavos');
    expect(result!.content).toContain('categoria');
  });

  it('tool desconhecida vira is_error', async () => {
    const { client, requests } = mockClient(toolUse(['transferir_pix', { valor: 1 }]), text('não posso'));
    await setup(client).handleMessage(user, 'manda pix');
    expect(toolResults(requests[1]!)[0]).toMatchObject({ is_error: true, content: 'Tool desconhecida: transferir_pix' });
  });

  it('erro inesperado do banco vira is_error genérico e é logado', async () => {
    fin.expense.create = async () => {
      throw new Error('conexão perdida');
    };
    const { client, requests } = mockClient(
      toolUse(['registrar_gasto', { valor_centavos: 100, categoria: 'OUTROS', descricao: 'x' }]),
      text('ops'),
    );
    expect(await setup(client).handleMessage(user, 'x 1')).toBe('ops');
    const [result] = toolResults(requests[1]!);
    expect(result!.is_error).toBe(true);
    expect(result!.content).not.toContain('conexão perdida');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ tool: 'registrar_gasto' }), expect.any(String));
  });

  it('executa tool uses paralelos e devolve todos os resultados numa única mensagem', async () => {
    const { client, requests } = mockClient(
      toolUse(
        ['registrar_gasto', { valor_centavos: 1800, categoria: 'TRANSPORTE', descricao: 'uber' }],
        ['registrar_gasto', { valor_centavos: 3500, categoria: 'ALIMENTACAO', descricao: 'almoço' }],
      ),
      text('Registrei os dois.'),
    );
    await setup(client).handleMessage(user, 'uber 18 e almoço 35');
    expect(fin.expenses.map((e) => e.amountCents).sort()).toEqual([1800, 3500]);
    const results = toolResults(requests[1]!);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.type === 'tool_result')).toBe(true);
  });

  it(`para depois de ${MAX_ITERATIONS} iterações`, async () => {
    const loops = Array.from({ length: 10 }, () => toolUse(['listar_gastos', {}]));
    const { client, create } = mockClient(...loops);
    expect(await setup(client).handleMessage(user, 'x')).toBe(REPLY_LOOP_LIMIT);
    expect(create).toHaveBeenCalledTimes(MAX_ITERATIONS);
  });

  it('erro da API devolve mensagem amigável e não grava histórico', async () => {
    const { client } = mockClient(new Error('503'));
    expect(await setup(client).handleMessage(user, 'x')).toBe(REPLY_ERROR);
    expect(await history.get('u1')).toEqual([]);
  });

  it('recusa devolve mensagem padrão', async () => {
    const { client } = mockClient(message([], 'refusal'));
    expect(await setup(client).handleMessage(user, 'x')).toBe(REPLY_REFUSAL);
  });
});

describe('histórico', () => {
  it('envia as últimas mensagens antes da nova e salva o turno', async () => {
    await history.append('u1', [
      { role: 'user', content: 'mercado 50' },
      { role: 'assistant', content: 'Registrado.' },
    ]);
    const { client, requests } = mockClient(text('Feito.'));
    await setup(client).handleMessage(user, 'na verdade foi 55');
    expect(requests[0]!.messages).toEqual([
      { role: 'user', content: 'mercado 50' },
      { role: 'assistant', content: 'Registrado.' },
      { role: 'user', content: 'na verdade foi 55' },
    ]);
    expect(await history.get('u1')).toHaveLength(4);
  });

  it('guarda no máximo 10 mensagens e sempre começa por "user"', async () => {
    for (let i = 0; i < 6; i++) {
      await history.append('u1', [{ role: 'user', content: `u${i}` }, { role: 'assistant', content: `a${i}` }]);
    }
    const turns = await history.get('u1');
    expect(turns).toHaveLength(10);
    expect(turns[0]).toEqual({ role: 'user', content: 'u1' });

    history.data.set('u1', [{ role: 'assistant', content: 'solta' }, { role: 'user', content: 'oi' }]);
    expect((await history.get('u1'))[0]!.role).toBe('user');
  });

  it('não guarda tool_use nem thinking no histórico', async () => {
    const { client } = mockClient(
      toolUse(['registrar_gasto', { valor_centavos: 100, categoria: 'OUTROS', descricao: 'x' }]),
      text('ok'),
    );
    await setup(client).handleMessage(user, 'x 1');
    expect(await history.get('u1')).toEqual([
      { role: 'user', content: 'x 1' },
      { role: 'assistant', content: 'ok' },
    ]);
  });
});

describe('tools', () => {
  const zone = 'America/Campo_Grande';
  const run = async (name: string, input: unknown) => {
    const { client, requests } = mockClient(toolUse([name, input]), text('ok'));
    await setup(client).handleMessage(user, 'x');
    const [r] = toolResults(requests[1]!);
    return { ...r!, json: r!.is_error ? undefined : JSON.parse(r!.content as string) };
  };

  it('data no passado vira meio-dia local daquele dia', async () => {
    await run('registrar_gasto', { valor_centavos: 1800, categoria: 'TRANSPORTE', descricao: 'uber', data: '2026-12-05' });
    const paid = DateTime.fromJSDate(fin.expenses[0]!.paidAt as Date, { zone });
    expect(paid.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-05 12:00');
  });

  it('registrar_receita grava receita', async () => {
    const r = await run('registrar_receita', { valor_centavos: 350000, categoria: 'SALARIO', descricao: 'salário' });
    expect(r.json.registrado).toMatchObject({ valor: 'R$ 3.500,00', tipo: 'receita' });
    expect(fin.incomes[0]).toMatchObject({ amountCents: 350000, category: 'SALARIO', userId: 'u1' });
  });

  it('listar, editar e excluir só enxergam lançamentos do próprio usuário', async () => {
    await fin.expense.create({ data: { userId: 'u1', amountCents: 1000, category: 'MERCADO', description: 'feira', paidAt: new Date('2026-12-01T15:00:00Z') } });
    await fin.expense.create({ data: { userId: 'u1', amountCents: 2000, category: 'LAZER', description: 'cinema', paidAt: new Date('2026-12-03T15:00:00Z') } });
    await fin.expense.create({ data: { userId: 'outro', amountCents: 9999, category: 'LAZER', description: 'alheio', paidAt: new Date('2026-12-04T15:00:00Z') } });

    const list = await run('listar_gastos', { limite: 1 });
    expect(list.json.itens).toHaveLength(1);
    expect(list.json.itens[0]).toMatchObject({ descricao: 'cinema', valor: 'R$ 20,00', data: '03/12/2026' });

    const edit = await run('editar_lancamento', { tipo: 'gasto', id: 'e1', valor_centavos: 1500 });
    expect(edit.json.depois.valor).toBe('R$ 15,00');

    expect((await run('excluir_lancamento', { tipo: 'gasto', id: 'e3' })).is_error).toBe(true);
    expect(fin.expenses[2]!.deletedAt).toBeNull();

    expect((await run('excluir_lancamento', { tipo: 'gasto', id: 'e2' })).json.excluido.descricao).toBe('cinema');
    expect(fin.expenses[1]!.deletedAt).toEqual(NOW);
    expect((await run('listar_gastos', {})).json.itens.map((i: { id: string }) => i.id)).toEqual(['e1']);
  });

  it('editar sem campos e com categoria do tipo errado dá is_error', async () => {
    await fin.expense.create({ data: { userId: 'u1', amountCents: 1000, category: 'MERCADO', description: 'feira', paidAt: NOW } });
    expect((await run('editar_lancamento', { tipo: 'gasto', id: 'e1' })).content).toContain('ao menos um campo');
    expect((await run('editar_lancamento', { tipo: 'gasto', id: 'e1', categoria: 'SALARIO' })).is_error).toBe(true);
  });

  it('resumo_periodo soma no fuso do usuário e agrupa por categoria', async () => {
    const at = (iso: string) => new Date(iso);
    await fin.expense.create({ data: { userId: 'u1', amountCents: 10000, category: 'MERCADO', description: 'a', paidAt: at('2026-12-01T12:00:00Z') } });
    await fin.expense.create({ data: { userId: 'u1', amountCents: 5000, category: 'LAZER', description: 'b', paidAt: at('2026-12-02T12:00:00Z') } });
    // 01/12 01:00 UTC = 30/11 21:00 local → fora de dezembro.
    await fin.expense.create({ data: { userId: 'u1', amountCents: 7777, category: 'LAZER', description: 'c', paidAt: at('2026-12-01T01:00:00Z') } });
    await fin.income.create({ data: { userId: 'u1', amountCents: 300000, category: 'SALARIO', description: 's', receivedAt: at('2026-12-05T12:00:00Z') } });

    const r = await run('resumo_periodo', { inicio: '2026-12-01', fim: '2026-12-31' });
    expect(r.json).toMatchObject({
      total_gastos: 'R$ 150,00',
      total_receitas: 'R$ 3.000,00',
      saldo: 'R$ 2.850,00',
      quantidade_gastos: 2,
      gastos_por_categoria: [
        { categoria: 'MERCADO', total: 'R$ 100,00', percentual: 67 },
        { categoria: 'LAZER', total: 'R$ 50,00', percentual: 33 },
      ],
    });
  });

  it('resumo_periodo é premium: usuário gratuito recebe is_error sem consultar', async () => {
    const free = { ...user, plan: 'FREE' as const, subscriptionStatus: 'NONE' as const };
    const { client, requests } = mockClient(toolUse(['resumo_periodo', { inicio: '2026-12-01', fim: '2026-12-31' }]), text('É do Pro'));
    await setup(client).handleMessage(free, 'quanto gastei?');
    const [r] = toolResults(requests[1]!);
    expect(r!.is_error).toBe(true);
    expect(r!.content).toContain('plano Pro');
    expect(r!.content).toContain('assinar');
  });

  it('período invertido dá is_error', async () => {
    expect((await run('resumo_periodo', { inicio: '2026-12-31', fim: '2026-12-01' })).is_error).toBe(true);
  });
});

describe('caminhos de borda do loop', () => {
  const setupWith = (client: MessagesClient, over: Partial<Parameters<typeof createOrchestrator>[0]> = {}) =>
    createOrchestrator({ client, db: fin.db, history, tools: createFinanceRegistry(), model: 'claude-opus-5-5', now: () => NOW, log, ...over });

  it('pause_turn: reenvia o conteúdo do assistente e continua', async () => {
    const paused = message([{ type: 'text', text: 'pensando…', citations: null }], 'pause_turn');
    const { client, requests } = mockClient(paused, text('Pronto.'));
    expect(await setupWith(client).handleMessage(user, 'x')).toBe('Pronto.');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: 'assistant', content: paused.content });
  });

  it('max_tokens: devolve o texto parcial e registra aviso', async () => {
    const cut = message([{ type: 'text', text: 'Resposta cortad', citations: null }], 'max_tokens');
    const { client } = mockClient(cut);
    expect(await setupWith(client).handleMessage(user, 'x')).toBe('Resposta cortad');
    expect(log.warn).toHaveBeenCalledWith({ userId: 'u1' }, expect.stringContaining('max_tokens'));
  });

  it('resposta final sem texto vira mensagem de erro amigável', async () => {
    const { client } = mockClient(message([], 'end_turn'));
    expect(await setupWith(client).handleMessage(user, 'x')).toBe(REPLY_ERROR);
  });

  it('tool_use sem bloco de tool é tratado como resposta final', async () => {
    const { client, create } = mockClient(message([{ type: 'text', text: 'ok', citations: null }], 'tool_use'));
    expect(await setupWith(client).handleMessage(user, 'x')).toBe('ok');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([429, 529])('erro %i da API é capacidade: não vai ao Sentry', async (status) => {
    const { client } = mockClient(new AnthropicSdk.APIError(status, undefined, 'sobrecarga', new Headers()));
    expect(await setupWith(client).handleMessage(user, 'x')).toBe(REPLY_ERROR);
    expect(captureError).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ status }), expect.any(String));
  });

  it('erro 500 da API ou erro sem status vai ao Sentry só com userId', async () => {
    const { client } = mockClient(new AnthropicSdk.APIError(500, undefined, 'falha', new Headers()));
    await setupWith(client).handleMessage(user, 'x');
    expect(captureError).toHaveBeenLastCalledWith(expect.anything(), { userId: 'u1', tags: { area: 'llm', status: '500' } });
    const other = mockClient(new Error('rede'));
    await setupWith(other.client).handleMessage(user, 'x');
    expect(captureError).toHaveBeenLastCalledWith(expect.anything(), { userId: 'u1', tags: { area: 'llm', status: 'none' } });
  });

  it('histórico indisponível na leitura e na escrita não impede a resposta', async () => {
    const broken: HistoryStore = {
      get: async () => {
        throw new Error('redis fora');
      },
      append: async () => {
        throw new Error('redis fora');
      },
    };
    const { client, requests } = mockClient(text('Oi!'));
    expect(await setupWith(client, { history: broken }).handleMessage(user, 'oi')).toBe('Oi!');
    expect(requests[0]!.messages).toEqual([{ role: 'user', content: 'oi' }]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), expect.stringContaining('histórico indisponível'));
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), expect.stringContaining('salvar histórico'));
  });

  it('registra uso de toda chamada ao modelo e avisa o resultado de cada tool', async () => {
    const track = vi.fn(async () => {});
    const onToolResult = vi.fn();
    const { client } = mockClient(
      toolUse(['registrar_gasto', { valor_centavos: 990, categoria: 'MERCADO', descricao: 'pão' }], ['registrar_gasto', { valor_centavos: -1 }]),
      text('Feito.'),
    );
    await setupWith(client, { usage: { track } }).handleMessage(user, 'pão 9,90', { onToolResult, source: 'AUDIO', extraContext: 'contexto extra' });
    expect(track).toHaveBeenCalledTimes(2);
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', feature: 'chat' }));
    expect(onToolResult.mock.calls).toEqual([['registrar_gasto', true], ['registrar_gasto', false]]);
    expect(fin.expenses[0]).toMatchObject({ amountCents: 990, source: 'AUDIO' });
  });

  it('com família, o acesso premium vem de hasAccessFamily', async () => {
    const free = { ...user, plan: 'FREE', subscriptionStatus: null, currentPeriodEnd: null } as unknown as User;
    const hasAccessFamily = vi.fn(async () => true);
    const family = {
      hasAccessFamily,
      memberIds: async () => ['u1'],
      visibleExpenses: async () => ({ userId: 'u1', deletedAt: null }),
      visibleIncomes: async () => ({ userId: 'u1', deletedAt: null }),
    } as unknown as NonNullable<Parameters<typeof createOrchestrator>[0]['family']>;
    const { client, requests } = mockClient(toolUse(['resumo_periodo', { inicio: '2026-12-01', fim: '2026-12-06' }]), text('ok'));
    await setupWith(client, { family }).handleMessage(free, 'resumo');
    expect(hasAccessFamily).toHaveBeenCalled();
    const sem = mockClient(toolUse(['resumo_periodo', { inicio: '2026-12-01', fim: '2026-12-06' }]), text('ok'));
    await setupWith(sem.client).handleMessage(free, 'resumo');
    expect(toolResults(sem.requests[1]!)[0]!.is_error).toBe(true);
    expect(toolResults(requests[1]!)[0]!.is_error).toBeFalsy();
  });

  it('erro não-Error dentro de tool é logado como texto', async () => {
    fin.expense.create = async () => {
      throw 'falha estranha';
    };
    const { client } = mockClient(toolUse(['registrar_gasto', { valor_centavos: 100, categoria: 'OUTROS', descricao: 'x' }]), text('ops'));
    await setupWith(client).handleMessage(user, 'x');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ err: 'falha estranha' }), expect.any(String));
  });
});
