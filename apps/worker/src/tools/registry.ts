import type Anthropic from '@anthropic-ai/sdk';
import type { EntrySource, PrismaClient, User } from '@assessoria/db';
import type { DateTime } from 'luxon';
import { z } from 'zod';
import type { FamilyScope } from '../family/scope.js';
import type { SendReportResult } from '../report/send.js';

export type ToolDb = Pick<PrismaClient, 'expense' | 'income' | 'recurring' | 'user'>;

export interface ToolContext {
  user: User;
  db: ToolDb;
  /** "Agora" no fuso do usuário. */
  now: DateTime;
  /** Origem da mensagem que gerou o lançamento. */
  source: EntrySource;
  /** Usuário com plano pago ativo (ou em trial), próprio ou da família. */
  hasAccess: boolean;
  /** Escopo da família: o que o usuário pode ver dos outros membros. Ausente = só os próprios dados. */
  family?: FamilyScope;
  /** Gera e envia o relatório em PDF (tool relatorio_pdf). Ausente = indisponível. */
  report?: { send: (u: User, month: string) => Promise<SendReportResult> };
  /** Chamado em erros inesperados (para log/Sentry). Não recebe dados do usuário. */
  onError?: (tool: string, err: unknown) => void;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  schema: S;
  /** Só para assinantes (Pro/Família). */
  premium?: boolean;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Erro esperado (ex.: lançamento não encontrado): vira tool_result com is_error e esta mensagem. */
export class ToolError extends Error {}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(defs: ReadonlyArray<ToolDef<any>>) {
    // Ordem determinística: a lista de tools faz parte do prefixo do prompt cache.
    for (const def of defs) {
      if (this.tools.has(def.name)) throw new Error(`tool duplicada: ${def.name}`);
      this.tools.set(def.name, def);
    }
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  toAnthropic(): Anthropic.Beta.BetaTool[] {
    return [...this.tools.values()].map((def) => {
      const { $schema: _ignored, ...schema } = z.toJSONSchema(def.schema, { io: 'input' }) as Record<string, unknown>;
      return {
        name: def.name,
        description: def.description,
        input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
      };
    });
  }

  /** Executa uma tool. Nunca lança: validação e erros viram `is_error: true`. */
  async execute(
    block: Pick<Anthropic.Beta.BetaToolUseBlock, 'id' | 'name' | 'input'>,
    ctx: ToolContext,
  ): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    const result = (content: string, isError = false): Anthropic.Beta.BetaToolResultBlockParam => ({
      type: 'tool_result',
      tool_use_id: block.id,
      content,
      ...(isError ? { is_error: true } : {}),
    });

    const def = this.tools.get(block.name);
    if (!def) return result(`Tool desconhecida: ${block.name}`, true);

    if (def.premium && !ctx.hasAccess) {
      return result(
        `${def.name} é um recurso do plano Pro. Diga ao usuário que ele pode assinar (com teste grátis se ainda não usou) digitando *assinar*. Não tente obter o dado de outra forma.`,
        true,
      );
    }

    const parsed = def.schema.safeParse(block.input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(entrada)'}: ${i.message}`).join('; ');
      return result(`Entrada inválida para ${def.name}: ${issues}`, true);
    }

    try {
      const output = await def.run(parsed.data, ctx);
      return result(typeof output === 'string' ? output : JSON.stringify(output));
    } catch (err) {
      if (err instanceof ToolError) return result(err.message, true);
      ctx.onError?.(def.name, err);
      // Erro inesperado: mensagem genérica (sem detalhes internos/PII) para o modelo.
      return result(`Falha interna ao executar ${def.name}. Peça desculpas e sugira tentar de novo.`, true);
    }
  }
}
