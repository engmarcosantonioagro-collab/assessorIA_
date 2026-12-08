# Runbook de lançamento e smoke test

Use na primeira subida de produção e depois de cada deploy relevante. Marque cada item; se algo da seção
**Bloqueia** falhar, não abra para usuários. Use `<worker>` para a URL pública do worker e `<app>` para a do
painel.

Nos testes, use um número de WhatsApp **interno**, nunca o de um cliente. Não cole telefones, tokens ou
prints com dados pessoais em issues ou no chat do time: identifique sempre pelo `user.id`.

---

## 0. Antes do deploy (D-7 a D-1)

### Bloqueia
- [ ] `scripts/check-launch.sh` passa: textos legais revisados (sem `RASCUNHO`, sem `[CAMPOS]`) e versão igual a
      `TERMS_VERSION`.
- [ ] CI verde na `main`: segredos (gitleaks), unitários com cobertura, integração, migrations
      (aditivas, sem drift, backup→restore) e build do painel.
- [ ] Segredos de produção no cofre do provedor (nunca em arquivo no repositório):
      - `ENCRYPTION_KEY` e `PHONE_HASH_KEY` **novas**, geradas com `openssl rand -base64 32` cada.
      - **Cópia das duas guardada fora do servidor:** sem elas, backup nenhum recupera os telefones.
      - `WHATSAPP_*`, `ANTHROPIC_API_KEY`, `STRIPE_SECRET_KEY` **live** + `STRIPE_WEBHOOK_SECRET`,
        `TRANSCRIPTION_*`, `SENTRY_DSN`, `ADMIN_ALERT_WEBHOOK_URL`, `DEADMAN_PING_URL`.
- [ ] `NODE_ENV=production`. O worker **recusa subir** se `APP_URL`/`TERMS_URL`/`PRIVACY_URL` não forem https
      públicos, se faltar `STRIPE_WEBHOOK_SECRET` ou se a chave do Stripe for de teste.
- [ ] `TRUST_PROXY` configurado com os proxies à frente do worker (no Fly.io já vem no `fly.worker.toml`). Sem
      isso, o rate limit enxerga só o IP do proxy e todo mundo divide o mesmo limite.
- [ ] `WORKER_URL` do painel aponta para o worker pela **rede interna**. O worker não precisa (nem deve) aceitar
      `/web/*` direto da internet; só `/webhook`, `/stripe/webhook` e `/health` são públicos.
- [ ] Banco: Postgres 16 gerenciado, com backup automático do provedor (PITR) **e** `scripts/backup.sh` agendado
      (diário, `BACKUP_AGE_RECIPIENT` definido, cópia fora da região).
- [ ] **Restore testado** num banco descartável a partir do backup de produção:
      `scripts/restore.sh <arquivo>` + subir um worker apontando para ele + `meus dados` de um usuário de teste.
- [ ] Redis com senha/TLS e `maxmemory-policy noeviction` (o BullMQ exige).
- [ ] Meta (WhatsApp):
      - Número verificado e nome de exibição aprovado.
      - Webhook `https://<worker>/webhook` com o `WHATSAPP_VERIFY_TOKEN`, campo `messages` assinado.
      - **Templates aprovados** (`pt_BR`, Utility): `aviso_fim_trial`, `pagamento_falhou`, `resumo_semanal`,
        `relatorio_mensal` (cabeçalho documento), `lembrete_recorrente`, `aviso_preco`.
- [ ] Stripe (modo live): produtos/preços BRL, portal do cliente ativo, webhook `https://<worker>/stripe/webhook`
      com os eventos de `docs/billing.md`.
- [ ] Monitoramento:
      - Sentry recebendo eventos do ambiente `production`.
      - Dead-man externo configurado (alerta se o ping parar).
      - Webhook de alerta do admin chegando no canal do time.
      - Uptime externo em `https://<worker>/health`.

### Não bloqueia, mas faça
- [ ] DNS: `<app>` e `<worker>` com HTTPS (certificado automático) e HSTS. Depois de estável, considerar o
      preload do HSTS.
- [ ] `LLM_DAILY_CAP_USD` revisado para o preço do plano. O digest de custo das 08:30 chega no canal.

---

## 1. Deploy (dia D)

1. Anuncie a janela no canal do time. Ninguém mexe em produção durante o deploy.
2. Backup manual antes de migrar:
   ```bash
   DATABASE_URL=… BACKUP_AGE_RECIPIENT=age1… scripts/backup.sh /backups
   ```
3. Migrations (sempre aditivas, então o código antigo continua funcionando com o schema novo). No Fly.io o
   `release_command` do worker já roda isto antes de trocar a máquina; fora dele:
   ```bash
   pnpm --filter db migrate:deploy
   ```
4. Suba o worker e depois o painel. O worker roda com **uma máquina só** (os crons ficam nele). Passo a passo
   no Fly.io, inclusive a primeira subida: [docs/deploy-fly.md](docs/deploy-fly.md).
5. Confira os logs de boot: sem erro de env e com a linha de cron agendado para cada job.

---

## 2. Smoke test (até 30 min após o deploy)

### Infra
- [ ] `curl -s https://<worker>/health` → `200` e `status: ok`: banco, Redis, heartbeat < 10 min, fila sem
      acúmulo.
- [ ] `curl -sI https://<worker>/health` traz `strict-transport-security`, `x-content-type-options: nosniff` e
      `content-security-policy`, e **não** traz `access-control-allow-origin`.
- [ ] `curl -sI https://<app>/termos` traz CSP, HSTS e `x-frame-options: DENY`, e **não** traz `x-powered-by`.
- [ ] `/termos` e `/privacidade` abrem sem o aviso de rascunho, no celular e no desktop.
- [ ] Rate limit: 25 `POST https://<worker>/web/auth/consume` seguidos (limite: 20/min) (tokens inválidos) começam a voltar
      `429` com mensagem em português. Faça de um IP só e confirme que outro IP não foi afetado (prova do
      `TRUST_PROXY`).
- [ ] `POST https://<worker>/webhook` com corpo JSON e sem assinatura → `401`. `POST /stripe/webhook` sem assinatura → `400`.

### WhatsApp (número de teste novo, fluxo completo)
- [ ] "oi" → onboarding pede o aceite com os links de termos e privacidade, que abrem.
- [ ] Nenhuma mensagem chega à IA antes do **ACEITO**: confira que não há `LlmUsage` para esse `user.id`.
- [ ] Texto "mercado 52,30" → registra **R$ 52,30** (centavos certos) com data de hoje no fuso.
- [ ] Áudio curto → transcreve e registra.
- [ ] Foto de comprovante → pede confirmação; só grava depois do "SIM".
- [ ] Extrato OFX e CSV (fixtures anonimizadas de `apps/worker/test/fixtures`) → importa. Reimportar → 0 novos.
- [ ] "resumo do mês" → bate com o painel.
- [ ] "painel" → link abre o painel, vale uma vez e expira em 15 min.
- [ ] Painel instalável: "Adicionar à Tela de Início" (iPhone/Safari) e "Instalar app" (Android/Chrome) mostram o ícone
      **R$** e abrem em tela cheia. No iPhone, dentro do app: copie o link do WhatsApp, cole em "Link de acesso" e entre.
- [ ] Assinatura:
      - "assinar" → checkout Stripe live (use um cartão real seu e estorne depois) → plano vira Pro pelo
        webhook.
      - "assinatura" → portal abre.
- [ ] Família: "convidar" → código → outro número entra → privado não aparece para o outro.
- [ ] "meus dados" → chegam o JSON e o CSV.
- [ ] "excluir conta" → confirmação dupla → conta apagada, assinatura cancelada no Stripe.

### Observabilidade
- [ ] Erro proposital (ex.: rota inexistente com corpo inválido) aparece no Sentry **sem** telefone, nome ou
      texto da mensagem.
- [ ] Busque o número de teste nos logs da última hora (formato com e sem DDI): **zero ocorrências**.
- [ ] `job_runs` registra execuções de `heartbeat` e `deadman` sem `FAILED`.

---

## 3. Primeiras 24–72 h

- [ ] Acompanhar o Sentry, o digest de custo de IA e o tempo de fila (alerta se a fila acumular).
- [ ] Dia seguinte, 02:30 e 09:00: detecção e lembrete de recorrentes rodaram (`job_runs`).
- [ ] Primeiro domingo, 19h: resumo semanal. Dia 1º, 08h: relatório mensal (só para premium).
- [ ] Backup automático do dia existe e tem tamanho coerente.

---

## 4. Rollback

1. **Código:** volte para a imagem/commit anterior (no Fly.io: seção *Rollback* de `docs/deploy-fly.md`). As migrations são aditivas, então o código antigo roda com o
   schema novo. Não reverta migrations.
2. **Dados** (último caso, por exemplo corrupção):
   - Restaure em um banco **novo**: `scripts/restore.sh <arquivo>`.
   - Valide as contagens.
   - Troque a `DATABASE_URL`.
   - Mensagens entre o backup e o incidente se perdem; avise os usuários afetados.
3. Registre o incidente: o que houve, impacto em `user.id`/contagens (sem PII) e se a ANPD/usuários precisam ser
   avisados (incidente com dados pessoais: ver a Política de Privacidade, seção 7).

---

## 5. Contatos e acessos

| O quê | Onde | Responsável |
|---|---|---|
| Hospedagem / banco / Redis | Fly.io (fly.io/dashboard) | [NOME] |
| Meta Business / WhatsApp | business.facebook.com | [NOME] |
| Stripe | dashboard.stripe.com | [NOME] |
| Anthropic Console | console.anthropic.com | [NOME] |
| Sentry / dead-man / uptime | [URLS] | [NOME] |
| Chave privada do `age` (backups) e cópia das chaves de cifra | [COFRE] | [NOME] + 1 suplente |
