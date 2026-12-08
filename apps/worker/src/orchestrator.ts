import Anthropic from '@anthropic-ai/sdk';
import type { EntrySource, User } from '@assessoria/db';
import { hasAccess } from './billing/access.js';
import type { FamilyScope } from './family/scope.js';
import { nowIn } from './dates.js';
import type { HistoryStore, HistoryTurn } from './history.js';
import { dynamicSystemPrompt, STABLE_SYSTEM_PROMPT } from './prompt.js';
import type { ToolContext, ToolDb, ToolRegistry } from './tools/registry.js';
import type { UsageTracker } from './observability/usage.js';
import { captureError } from './observability/sentry.js';

export const MAX_ITERATIONS = 5;

export const REPLY_LOOP_LIMIT =
  'Desculpe, não consegui concluir esse pedido agora. 😕 Pode tentar de novo, de forma mais direta?';
export const REPLY_ERROR = 'Tive um problema para processar sua mensagem. Tente de novo em instantes. 🙏';
export const REPLY_REFUSAL = 'Não consigo ajudar com isso. Posso cuidar dos seus gastos, receitas e resumos. 🙂';

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Subconjunto do cliente Anthropic usado aqui (facilita mock nos testes). */
export interface MessagesClient {
  beta: {
    messages: {
      create(
        body: Anthropic.Beta.MessageCreateParamsNonStreaming,
      ): PromiseLike<Anthropic.Beta.BetaMessage>;
    };
  };
}

export interface OrchestratorDeps {
  client: MessagesClient;
  db: ToolDb;
  /** Escopo da família (listagens/resumos com os outros membros; acesso premium compartilhado). */
  family?: FamilyScope;
  /** Relatório em PDF enviado no chat (tool relatorio_pdf). */
  report?: ToolContext['report'];
  history: HistoryStore;
  /** Registro de tokens/custo de cada chamada ao modelo (LlmUsage). */
  usage?: UsageTracker;
  tools: ToolRegistry;
  model: string;
  effort?: Effort;
  maxTokens?: number;
  now?: () => Date;
  log?: {
    info: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
}

export interface HandleOptions {
  source?: EntrySource;
  /** Contexto extra desta mensagem (ex.: comprovante pendente). Vai no bloco variável do system. */
  extraContext?: string;
  /** Chamado após cada execução de tool. */
  onToolResult?: (name: string, ok: boolean) => void;
}

export interface Orchestrator {
  /** Processa uma mensagem do usuário com tool use e devolve o texto da resposta. Nunca lança. */
  handleMessage(u: User, text: string, opts?: HandleOptions): Promise<string>;
}

function textOf(message: Anthropic.Beta.BetaMessage): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const tools = deps.tools.toAnthropic();

  return {
    async handleMessage(u, text, opts = {}) {
      const now = nowIn(u.timezone, deps.now?.());
      const ctx = {
        user: u,
        db: deps.db,
        now,
        source: opts.source ?? 'TEXT',
        hasAccess: deps.family ? await deps.family.hasAccessFamily(u, now.toJSDate()) : hasAccess(u, now.toJSDate()),
        family: deps.family,
        report: deps.report,
        onError: (tool: string, err: unknown) => {
          captureError(err, { userId: u.id, tags: { area: 'tool', tool } });
          deps.log?.error({ userId: u.id, tool, err: err instanceof Error ? err.message : String(err) }, 'tool: erro inesperado');
        },
      } as const;

      // System: bloco estável com breakpoint de cache (tools + este bloco ficam cacheados);
      // bloco variável (data/hora, nome) depois do breakpoint.
      const system: Anthropic.Beta.BetaTextBlockParam[] = [
        { type: 'text', text: STABLE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: [dynamicSystemPrompt(u, now), opts.extraContext].filter(Boolean).join('\n\n') },
      ];

      let past: HistoryTurn[] = [];
      try {
        past = await deps.history.get(u.id);
      } catch (err) {
        deps.log?.warn({ userId: u.id, err: (err as Error).message }, 'orchestrator: histórico indisponível');
      }

      // Histórico entre mensagens é só texto; dentro do loop, o conteúdo do assistente
      // (inclusive blocos de thinking) é reenviado intacto.
      const messages: Anthropic.Beta.BetaMessageParam[] = [
        ...past.map((t) => ({ role: t.role, content: t.content })),
        { role: 'user', content: text },
      ];

      let reply: string | undefined;
      try {
        for (let i = 0; i < MAX_ITERATIONS; i++) {
          const response = await deps.client.beta.messages.create({
            model: deps.model,
            max_tokens: deps.maxTokens ?? 16_000,
            system,
            tools,
            messages,
            output_config: { effort: deps.effort ?? 'medium' },
            // Cacheia automaticamente o último bloco: cada iteração reaproveita a anterior.
            cache_control: { type: 'ephemeral' },
            // Em recusa por classificador de segurança, o servidor tenta outro modelo.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
          });
          await deps.usage?.track({ userId: u.id, feature: 'chat', response });

          deps.log?.info(
            {
              userId: u.id,
              iteration: i + 1,
              stop: response.stop_reason,
              model: response.model,
              inputTokens: response.usage.input_tokens,
              cacheRead: response.usage.cache_read_input_tokens,
              cacheWrite: response.usage.cache_creation_input_tokens,
              outputTokens: response.usage.output_tokens,
            },
            'orchestrator: resposta do modelo',
          );

          if (response.stop_reason === 'refusal') {
            reply = REPLY_REFUSAL;
            break;
          }

          if (response.stop_reason === 'pause_turn') {
            messages.push({ role: 'assistant', content: response.content });
            continue;
          }

          const toolUses = response.content.filter(
            (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use',
          );

          if (response.stop_reason !== 'tool_use' || toolUses.length === 0) {
            if (response.stop_reason === 'max_tokens') {
              deps.log?.warn({ userId: u.id }, 'orchestrator: max_tokens atingido');
            }
            reply = textOf(response) || REPLY_ERROR;
            break;
          }

          messages.push({ role: 'assistant', content: response.content });
          // Todas as tools em paralelo; todos os resultados numa única mensagem.
          const results = await Promise.all(toolUses.map((block) => deps.tools.execute(block, ctx)));
          results.forEach((r, idx) => opts.onToolResult?.(toolUses[idx]!.name, !r.is_error));
          messages.push({ role: 'user', content: results });
        }

        if (reply === undefined) {
          deps.log?.warn({ userId: u.id, iterations: MAX_ITERATIONS }, 'orchestrator: limite de iterações');
          reply = REPLY_LOOP_LIMIT;
        }
      } catch (err) {
        const status = err instanceof Anthropic.APIError ? err.status : undefined;
        deps.log?.error({ userId: u.id, status, err: (err as Error).message }, 'orchestrator: falha na API');
        // 429/529 são capacidade (não bug); o resto vai ao Sentry.
        if (status !== 429 && status !== 529) captureError(err, { userId: u.id, tags: { area: 'llm', status: String(status ?? 'none') } });
        return REPLY_ERROR;
      }

      try {
        await deps.history.append(u.id, [
          { role: 'user', content: text },
          { role: 'assistant', content: reply },
        ]);
      } catch (err) {
        deps.log?.warn({ userId: u.id, err: (err as Error).message }, 'orchestrator: falha ao salvar histórico');
      }
      return reply;
    },
  };
}
