# Assinaturas (Stripe) e templates do WhatsApp

## Planos
| Plano | Acesso | Trial |
|---|---|---|
| Gratuito (`FREE`) | Registrar, listar, editar e excluir por **texto** | — |
| Pro (`PRO`) | Tudo + áudio, foto de comprovante, extratos, `resumo_periodo` | 14 dias (1 por usuário) |
| Família (`FAMILY`) | Igual ao Pro, para até 5 pessoas (convite `FAM-…`; privados não são compartilhados) | 14 dias |

`hasAccess(u)` (`apps/worker/src/billing/access.ts`): plano pago **e** status `TRIALING`, `ACTIVE` ou `PAST_DUE`
(enquanto o Stripe tenta cobrar de novo), com folga de 3 dias após o fim do período caso um webhook se perca.

## Configuração no Stripe
1. Crie um produto por plano com preço **recorrente mensal em BRL** e copie os IDs para
   `STRIPE_PRICE_PRO` e `STRIPE_PRICE_FAMILY`.
2. Ative o **Portal do cliente** (Settings → Billing → Customer portal): troca de cartão, cancelamento
   e troca entre os dois preços.
3. Crie o endpoint de webhook `https://<worker>/stripe/webhook` com os eventos:
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `customer.subscription.paused`, `customer.subscription.resumed`, `customer.subscription.trial_will_end`
   - `invoice.paid`, `invoice.payment_failed`

   Copie o signing secret para `STRIPE_WEBHOOK_SECRET`.
4. Recomendado: em Settings → Billing → Subscriptions, configure as novas tentativas de cobrança e o que acontece
   ao esgotá-las (cancelar ou marcar como unpaid). Isso define quanto tempo `PAST_DUE` mantém o acesso.

Teste local: `stripe listen --forward-to localhost:3001/stripe/webhook`.

## Templates do WhatsApp (cadastrar e aprovar na Meta, idioma `pt_BR`, categoria *Utility*)
Os parâmetros precisam ter exatamente esta ordem.

### `pagamento_falhou`
Enviado em `invoice.payment_failed`. Parâmetros: `{{1}}` primeiro nome, `{{2}}` valor (ex.: `R$ 29,90`).

> Olá, {{1}}! Não conseguimos processar o pagamento de {{2}} da sua assinatura. Para continuar com acesso aos
> recursos do plano, responda *assinatura* e atualize sua forma de pagamento.

### `aviso_fim_trial`
Enviado pelo cron 3 dias antes do fim do teste, quando o usuário está fora da janela de 24h (dentro dela vai texto livre).
Parâmetros: `{{1}}` primeiro nome, `{{2}}` plano (`Pro`/`Família`), `{{3}}` data de término (`dd/mm/aaaa`).

> Olá, {{1}}! Seu teste grátis do plano {{2}} termina em {{3}}. Depois disso a assinatura será cobrada no cartão
> cadastrado. Para trocar o cartão ou cancelar, responda *assinatura*.

A resposta do usuário ("assinatura") abre a janela de 24h, e o link do portal vai como texto livre.

### `resumo_semanal`
Enviado pelo cron aos domingos a partir das 19h (fuso do usuário) para quem deu opt-in no onboarding, quando o
usuário está fora da janela de 24h (dentro dela vai texto livre, com quebras de linha). Categoria: *Utilidade*.
Parâmetros (sem quebras de linha — a Meta rejeita):
`{{1}}` primeiro nome, `{{2}}` total da semana (`R$ 1.234,56`), `{{3}}` comparação com a semana anterior
(ex.: `12% a mais que a semana anterior (R$ 1.100,00)`), `{{4}}` top 3 categorias
(ex.: `1. Mercado R$ 500,00 · 2. Alimentação R$ 300,00 · 3. Transporte R$ 120,00`),
`{{5}}` metas em risco (ex.: `Lazer: 92% de R$ 400,00` ou `nenhuma meta em risco`).

> 📊 Olá, {{1}}! Seu resumo da semana: você gastou {{2}}, {{3}}.
> Top categorias: {{4}}.
> Metas: {{5}}.
> Para detalhes, responda por exemplo "quanto gastei este mês?". Para não receber mais, responda "parar resumo".

### `lembrete_recorrente`
Enviado pelo cron das 09:00 (`runRecurringReminder`) na véspera de cobranças recorrentes mensais/anuais detectadas
(semanais não geram lembrete), um aviso por data prevista (`Recurring.reminderSentFor`). Só fora da janela de 24h;
dentro dela vai texto livre. Categoria: *Utilidade*. Parâmetros:
`{{1}}` primeiro nome, `{{2}}` data (`08/12`), `{{3}}` lista (ex.: `Netflix R$ 55,90 · Spotify R$ 21,90`).

> 🔔 Oi, {{1}}! Amanhã ({{2}}) tem cobrança prevista: {{3}}.
> Para ver suas assinaturas, responda "minhas recorrentes". Para parar de avisar sobre alguma, responda "ignorar recorrente" e o nome.

### `aviso_preco`
Enviado no cron das 09:00 quando uma cobrança recorrente nova veio mais de 10% diferente da anterior (uma vez por
mudança). Categoria: *Utilidade*. Parâmetros: `{{1}}` primeiro nome, `{{2}}` descrição (ex.: `Netflix`),
`{{3}}` valor anterior, `{{4}}` valor novo, `{{5}}` `aumento de 40%` / `redução de 15%`.

> 💸 {{1}}, a cobrança de {{2}} mudou de {{3}} para {{4}} ({{5}}).
> Se não reconhece essa mudança, vale conferir com a empresa.

### `relatorio_mensal`
Enviado pelo cron do relatório mensal (`runMonthlyReport`) no dia 1, a partir das 08:00 no fuso do usuário, para quem
tem plano Pro/Família (próprio ou da família) e não desligou o envio (`config_relatorio`). Só fora da janela de 24h;
dentro dela o PDF vai como documento livre. Categoria: *Utilidade*.
**Cabeçalho: DOCUMENT** (o PDF, `relatorio-AAAA-MM.pdf`, enviado por media id). Parâmetros do corpo:
`{{1}}` primeiro nome, `{{2}}` mês (`novembro de 2026`), `{{3}}` total de gastos (`R$ 5.230,45`), `{{4}}` saldo (`R$ 1.269,55`).

> 📄 Oi, {{1}}! Seu relatório de {{2}} chegou: você gastou {{3}} e terminou o mês com saldo de {{4}}.
> Os detalhes por categoria, metas e maiores gastos estão no PDF. Para não receber mais, responda "parar relatório".
