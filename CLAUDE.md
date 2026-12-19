# Assessoria Financeira via WhatsApp

## Produto
Assistente financeiro pessoal no WhatsApp. O usuário registra gastos e receitas por **texto,
áudio, foto (comprovante/nota) ou extrato (OFX/CSV)**. Recursos: metas, lançamentos recorrentes,
contas compartilhadas em família, painel web e relatório PDF mensal.

### Funções Disponíveis no Aplicativo Bolso
1. **Registro de Gastos e Receitas**: Adicionar despesas ou entradas financeiras por texto livre, áudio, fotos de comprovantes ou importação de extratos (OFX/CSV).
2. **Gerenciamento de Lançamentos**: Listar, atualizar, excluir e filtrar gastos e receitas por período, categoria ou membros da família.
3. **Metas Financeiras**: Definir e acompanhar metas de economia ou limite de gastos.
4. **Lançamentos Recorrentes**: Detecção e gerenciamento de despesas e receitas recorrentes (como assinaturas e contas fixas).
5. **Contas Compartilhadas em Família**: Painel e visualização integrada de lançamentos familiares com controle de privacidade (itens privados vs. visíveis).
6. **Relatórios e Resumos**: Geração de relatório PDF mensal, resumos semanais automáticos e consulta de saldo/extrato.
7. **Painel Web (Dashboard)**: Visualização web em Next.js (App Router) para acompanhar o resumo financeiro, lançamentos, metas, termos de uso e privacidade, com login seguro via link mágico.
8. **Cobrança e Assinaturas**: Integração com Stripe para gestão de planos pagos e período de testes (trial).

Público: Brasil. Idioma **pt-BR**, moeda **BRL**. Toda mensagem ao usuário é em português.

## Stack
- **Monorepo pnpm**
  - `apps/worker` — Fastify (webhook WhatsApp/Stripe) + BullMQ (filas) + node-cron (agendamentos)
  - `apps/web` — Next.js (App Router), painel do usuário
  - `packages/db` — Prisma + Postgres (schema, client, migrations)
- Redis (BullMQ), Anthropic SDK (tool use), WhatsApp Cloud API v21, Stripe, Luxon, Zod
- TypeScript `strict`, **ESM** — imports relativos sempre com extensão `.js`
  (`import { encrypt } from './crypto.js'`)
- Testes: Vitest (unitários com banco falso em memória) + Testcontainers (integração: `*.int.test.ts`,
  Postgres 16 e Redis 7 reais; `globalSetup` sobe os containers e roda `prisma migrate deploy`, `setup.ts` faz
  TRUNCATE + FLUSHDB no `beforeEach`, `singleFork`; use `prisma`/`redis` de `src/test/integration/db.ts`)

## Regras (não negociáveis)
- **Dinheiro sempre em centavos (`Int`)**, nunca `float`/`Decimal` em JS. Formatar para exibição
  apenas com `brl()` (ex.: `brl(12345)` → `R$ 123,45`). Parsing de valores digitados pelo
  usuário converte direto para centavos.
- **Datas no timezone do usuário** (`User.timezone`, padrão `America/Campo_Grande`). Usar Luxon;
  nunca `new Date()` para lógica de calendário (início/fim de mês, "ontem", vencimentos).
  Persistir em UTC.
- **Telefone**: armazenar `phoneEnc` (AES-256-GCM) + `phoneHash` (HMAC-SHA256) para busca.
  Buscar usuário sempre por `phoneHash` (`hashPhone()` em `apps/worker/src/crypto.ts`).
  **Nunca logar telefone** (nem cifrado, nem hash completo) — use `user.id` nos logs.
- **Tools do Claude**: toda entrada validada com Zod. Erro de validação ou execução vira
  `tool_result` com `is_error: true` e mensagem útil — **a tool nunca lança** para fora do loop.
- **Migrations sempre aditivas**: adicionar colunas/tabelas (nullable ou com default).
  Nada de `DROP`/rename destrutivo; remoções em etapas (deprecar → parar de usar → remover depois).
- **Crons**: cada job exporta `runX()` puro e testável (recebe dependências/`now` por parâmetro
  quando fizer sentido). O `cron.schedule(...)` só chama `runX()`.
- **Sentry**: não enviar PII (telefone, nome, conteúdo de mensagens, valores de extrato).
  `beforeSend`/`beforeBreadcrumb` usam `scrubEvent`/`scrubBreadcrumb` (`observability/sentry.ts`); identificar só
  por `user.id` (`captureError(err, { userId })`). Alertas de admin (`alertAdmin`) também passam por scrub: só ids e contagens.
- **Toda chamada ao modelo** registra uso com `usage.track({ userId, feature, response })` (LlmUsage, custo em
  micro-dólares inteiros pelo `response.model`). Mensagens que vão para a IA passam antes por `overAiCap`
  (teto diário por usuário, `LLM_DAILY_CAP_USD`).
- **Crons monitorados**: `startCrons` envolve todos em `monitored()` (JobRun + Sentry + alerta). Cron novo entra em
  `cronJobs()` **e** em `EXPECTED_JOBS` (dead-man; um teste falha se faltar).
- **Prompt cache**: nada variável (data, nome, IDs) no `STABLE_SYSTEM_PROMPT` nem nas tools; a lista de
  tools tem ordem fixa. Dados variáveis vão no bloco de system depois do breakpoint.
- **Histórico** entre mensagens é só texto (user/assistant). Dentro do loop, o `response.content`
  do modelo é reenviado intacto (inclusive thinking). Nunca editar mensagens já enviadas.
- **Exclusão de lançamento** é lógica (`deletedAt`); toda consulta filtra `deletedAt: null` e `userId`.
- **Exclusão de conta** (LGPD, comando "excluir conta") é a única exclusão física: `deleteAccount` cancela o Stripe
  primeiro (falhou → nada é apagado), sai da família e apaga em transação tudo que referencia o usuário. Nova tabela
  com relação a `User` precisa entrar em `account/delete.ts` (um teste lê o schema e falha se faltar); nova chave de
  Redis por usuário entra em `userCacheKeys`.
- **Família**: leituras de lançamentos passam por `familyScope` (`visibleExpenses`/`visibleIncomes`: meus + não
  privados dos outros membros); metas usam `budgetOwnerId` + `goalExpenses` (sem nenhum privado). Edição/exclusão
  só do autor (`userId` do próprio usuário). Acesso premium via `hasAccessFamily`. Testes de isolamento obrigatórios.
- **Mídia**: sempre via `withMediaFile` (diretório temporário apagado no `finally`); nunca guardar
  mídia em disco, banco ou log. Comprovante lido de foto só é gravado após confirmação do usuário.
- **Premium**: checar `hasAccess(u)` antes de qualquer recurso pago. Tools premium usam `premium: true`
  no `defineTool` (bloqueio no registry). O estado da assinatura só muda pelo webhook do Stripe
  (sempre buscando a assinatura atual no Stripe, nunca confiando no snapshot do evento).
- **Onboarding**: nenhuma mensagem chega aos handlers/IA antes de `termsAcceptedAt`.
  Transições de etapa usam `updateMany` condicionado à etapa atual (idempotente).
- **Janela de 24h**: texto livre só com `sendText` (retorna `outside_window` fora dela);
  fora da janela, apenas `sendTemplate` com template aprovado.
- Segredos só via variáveis de ambiente (ver `.env.example`); nunca commitar `.env`. O CI roda gitleaks no
  histórico inteiro; valor fictício em teste é gerado na hora, não fixado no código.
- **HTTP**: worker sem CORS (o painel fala com ele pela mesma origem via proxy do Next); headers de segurança em
  toda resposta (`securityHeaders` em `server.ts`; painel em `next.config.ts`, com CSP). Rate limit global por IP
  (`HTTP_RATE_LIMIT_MAX`) + limites próprios por rota sensível; atrás de proxy, `TRUST_PROXY` é obrigatório.
  Querystring não vai para o log (o GET /webhook traz o verify token). Em `NODE_ENV=production` o `env.ts` recusa
  URLs localhost/http e chave de teste do Stripe.

## Convenções de commit
- Commits pequenos, um assunto por commit.
- Mensagem em português, formato convencional: `feat: ...`, `fix: ...`, `chore: ...`,
  `refactor: ...`, `test: ...`, `docs: ...`.

## CI (`.github/workflows/ci.yml`)
Em todo PR e push na `main`: typecheck + testes unitários com cobertura (falha abaixo dos limites do
`vitest.config.ts`; relatório como artefato), integração com Testcontainers, migrations (`scripts/check-migrations.sh`
barra DROP/RENAME/troca de tipo e edição de migration antiga; `prisma migrate diff --exit-code` barra schema sem
migration), build do painel e build/checagem das imagens de deploy (`deploy/`). Comportamento que depende de constraint/FK/transação/concorrência real ganha teste
`*.int.test.ts`; o resto fica no banco falso.

## Comandos
```bash
pnpm dev                          # sobe worker e web em modo dev
pnpm db:migrate --name <nome>     # cria/aplica migration (prisma migrate dev)
pnpm --filter worker test         # testes unitários do worker
pnpm --filter worker test:coverage  # idem + limites de cobertura (70% global; família/importação/orquestrador mais altos)
pnpm --filter worker test:integration  # Testcontainers: precisa de Docker rodando
pnpm -r typecheck                 # typecheck em todos os pacotes
docker compose up -d              # Postgres 16 + Redis 7 locais
```

## Estrutura
```
apps/
  worker/src/
    crypto.ts            # encrypt/decrypt (AES-256-GCM) e hashPhone (HMAC)
    server.ts            # Fastify: GET/POST /webhook (assinatura, rate limit) -> fila "inbound"
    queue.ts             # BullMQ; jobId = message.id (dedupe)
    inbound/process.ts   # upsert User por phoneHash, lastInboundAt, despacho por tipo / fallback
    inbound/handlers.ts  # handlers de text/audio/image/document
    onboarding/          # máquina de estados (User.onboardingStep), textos e "ajuda"
    whatsapp/send.ts     # sendText (só na janela de 24h) e sendTemplate
    orchestrator.ts      # handleMessage: loop de tool use (máx. 5), caching, fallback de recusa
    prompt.ts            # system prompt: parte estável (cacheada) + data/hora/nome (variável)
    tools/registry.ts    # ToolRegistry: schema Zod -> JSON Schema, execute() nunca lança
    tools/finance.ts     # registrar_gasto/receita, listar_gastos, editar/excluir_lancamento, resumo_periodo
    history.ts           # últimas 10 mensagens (só texto) no Redis, TTL 24h
    money.ts / dates.ts  # brl() e helpers Luxon no fuso do usuário
    whatsapp/media.ts    # withMediaFile: baixa da Meta (limite de bytes) e sempre apaga o temporário
    media/               # transcrição (STT plugável), duração OGG, mensagens de mídia
    receipts/            # leitura de comprovante com visão + confirmação pendente (Redis, 30 min)
    import/              # extrato: parseOfx (latin1, FITID), parseCsv (Nubank/Inter/genérico), normDesc,
                         #   categorização em lote pela IA + CategoryCache, importStatement (dedupe externalId/importHash)
    billing/             # hasAccess, checkout/portal Stripe, webhook idempotente, comandos assinar/assinatura
    family/              # scope.ts (visibleExpenses/Incomes, goalExpenses, memberIds, budgetOwnerId, hasAccessFamily),
                         #   household.ts (convite de uso único FAM-XXXXXXXX, entrar/sair, posse passa ao mais antigo), commands.ts
    web/                 # painel: link mágico (token no #fragmento, uso único, 15 min, só hash no banco),
                         #   sessão em cookie httpOnly SameSite=Lax + checagem de Origin; API /web/* (resumo, lançamentos, metas, /web/report/AAAA-MM.pdf)
    account/             # "meus dados" (buildExport: JSON completo + CSV `;` com BOM, enviados com sendDocument) e
                         #   "excluir conta" (confirmação dupla: EXCLUIR + código de 4 dígitos, estado no Redis 10 min)
    report/              # data.ts: reportData (escopo da família, metas, maiores gastos, recorrentes); pdf.ts: buildPdf
                         #   (PDFKit, em memória); send.ts: sendReport (documento na janela / template relatorio_mensal fora)
    recurring/           # detect.ts: detectRecurring (períodos 7/30/365 com tolerância, mediana, aceita um reajuste,
                         #   pula IGNORED, STOPPED após tolerância), monthlyEquivalent, checkPriceChange (>10%);
                         #   reminder.ts: runRecurringDetection (02:30) e runRecurringReminder (09:00, um aviso por nextAt)
    tools/recurring.ts   # listar_recorrentes, ignorar_recorrente
    tools/report.ts      # relatorio_pdf (premium), config_relatorio — novas tools sempre no FIM da lista
    observability/       # sentry.ts (init + scrub de PII), usage.ts (preços, trackUsage, overDailyCap), alert.ts (alertAdmin
                         #   por webhook, dedupe), monitor.ts (monitored → JobRun), deadman.ts (heartbeat 5 min + dead-man),
                         #   health.ts (/health: banco, Redis, heartbeat, fila), digest.ts (custo diário 08:30), retention.ts (90 dias)
    crons/               # runMonthlyReport() (dia 1, 08:00 no fuso do usuário; idempotente por MonthlyReport, até 3 tentativas),
                         #   runTrialReminders(), runWeeklySummary() (domingo 19h no fuso do usuário,
                         #   idempotente por semana ISO) + startCrons() (node-cron só agenda)
  worker/test/fixtures/   # extratos anonimizados (OFX latin1, CSVs Nubank/Inter/genérico)
docs/billing.md          # setup do Stripe e texto dos templates do WhatsApp
docs/legal/              # termos.md e privacidade.md (renderizados em /termos e /privacidade; `<!-- RASCUNHO -->` = aviso)
scripts/                 # check-migrations.sh (CI), backup.sh / restore.sh (pg_dump custom + sha256 + age), check-launch.sh
smoke-test.md            # runbook de lançamento, smoke test pós-deploy e rollback
deploy/ + fly.*.toml     # imagens Docker (worker, web, redis) e Fly.io em gru; worker com UMA máquina (crons);
                         #   passo a passo em docs/deploy-fly.md
  web/                   # Next.js App Router: /entrar, / (resumo), /lancamentos, /metas, /termos, /privacidade (públicas); ?mes=AAAA-MM; proxy /web/* → worker
                         #   PWA instalável: app/manifest.ts + ícones gerados (app/icon.tsx, apple-icon.tsx); sem service worker
                         #   (nada financeiro em cache); no app do iPhone (sem cookies do Safari) o login aceita colar o link
                         #   sem banco: `pnpm --filter worker dev:web-mock` + `pnpm --filter web dev`
packages/
  db/prisma/schema.prisma
  db/src/index.ts        # exporta prisma client
```
