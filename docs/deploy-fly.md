# Deploy no Fly.io (São Paulo)

Três apps no Fly, todos na região `gru`, mais o Postgres gerenciado:

| App | Config | O que roda | Exposto |
|---|---|---|---|
| `assessoria-worker` | `fly.worker.toml` | Fastify (webhooks, API do painel), fila e crons | público (`api.<domínio>`) |
| `assessoria-web` | `fly.web.toml` | painel Next.js | público (`app.<domínio>`) |
| `assessoria-redis` | `fly.redis.toml` | Redis 7 da fila (volume, senha, `noeviction`) | só rede privada |
| Managed Postgres | dashboard do Fly | Postgres 16 com backup do provedor | só rede privada |

O painel fala com o worker pela rede privada (`assessoria-worker.internal`), e o worker fala com o Redis do mesmo
jeito. Os nomes de app são globais no Fly: se algum estiver ocupado, troque nos três `fly.*.toml` e no `REDIS_URL`.

> **O worker roda sempre com uma máquina só.** Os crons ficam dentro dele; duas máquinas rodariam cada job duas
> vezes. Por isso todo deploy do worker usa `--ha=false`, e o `fly.worker.toml` não deixa a máquina dormir.

Todos os comandos rodam **na raiz do repositório**.

---

## 1. Uma vez só: preparar

1. Instale o `flyctl` e entre na conta:
   ```bash
   brew install flyctl
   ```
   ```bash
   fly auth login
   ```
2. Crie os três apps:
   ```bash
   fly apps create assessoria-worker
   ```
   ```bash
   fly apps create assessoria-web
   ```
   ```bash
   fly apps create assessoria-redis
   ```
3. **Postgres:** no dashboard do Fly, *Managed Postgres → Create*, região **São Paulo (gru)**, Postgres 16, na
   mesma organização. Copie a **connection string direta** (não a do pooler: o Prisma precisaria de
   `pgbouncer=true`). Ela vira o segredo `DATABASE_URL` do worker no passo 5.

## 2. Redis

```bash
fly volumes create redis_data -a assessoria-redis -r gru -s 1
```
Gere a senha (hex, para não precisar escapar na URL) e guarde no gerenciador de senhas:
```bash
openssl rand -hex 32
```
```bash
fly secrets set -a assessoria-redis --stage REDIS_PASSWORD=<senha>
```
```bash
fly deploy -c fly.redis.toml --ha=false
```

## 3. Segredos do worker

Monte um arquivo **fora do repositório** (ex.: `~/assessoria-prod.env`) com uma variável por linha e importe
de uma vez, para os valores não ficarem no histórico do shell. Depois apague o arquivo.

```
DATABASE_URL=postgresql://...            # string direta do passo 1.3
REDIS_URL=redis://default:<senha>@assessoria-redis.internal:6379
ENCRYPTION_KEY=...                       # openssl rand -base64 32 (nova; cópia fora do servidor)
PHONE_HASH_KEY=...                       # openssl rand -base64 32 (nova; nunca trocar depois)
ANTHROPIC_API_KEY=...
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_ACCESS_TOKEN=...
WHATSAPP_VERIFY_TOKEN=...
WHATSAPP_APP_SECRET=...
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_PRO=price_...
STRIPE_PRICE_FAMILY=price_...
APP_URL=https://app.<domínio>
TERMS_URL=https://app.<domínio>/termos
PRIVACY_URL=https://app.<domínio>/privacidade
TERMS_VERSION=2026-12-01
TRANSCRIPTION_API_URL=...
TRANSCRIPTION_API_KEY=...
SENTRY_DSN=...
ADMIN_ALERT_WEBHOOK_URL=...
DEADMAN_PING_URL=...
LLM_DAILY_CAP_USD=1
```

```bash
fly secrets import -a assessoria-worker --stage < ~/assessoria-prod.env
```
```bash
rm ~/assessoria-prod.env
```

`NODE_ENV`, `WORKER_HOST`, `TRUST_PROXY` e o fuso já estão no `[env]` do `fly.worker.toml`. O worker **recusa
subir** em produção se as URLs não forem https públicas, se faltar o segredo do webhook do Stripe ou se a chave
for de teste: o erro aparece em `fly logs`.

## 4. Primeiro deploy

1. **Worker** (o `release_command` roda `prisma migrate deploy` antes de trocar a máquina):
   ```bash
   fly deploy -c fly.worker.toml --ha=false
   ```
   ```bash
   fly scale count 1 -a assessoria-worker
   ```
   ```bash
   fly logs -a assessoria-worker
   ```
   Nos logs: nenhum erro de env, a linha de cada cron agendado e o `/health` passando.
2. **Painel:** troque `NEXT_PUBLIC_APP_URL` em `fly.web.toml` pelo domínio final e:
   ```bash
   fly deploy -c fly.web.toml
   ```

## 5. Domínios

```bash
fly certs add api.<domínio> -a assessoria-worker
```
```bash
fly certs add app.<domínio> -a assessoria-web
```
Crie no DNS os registros que cada comando mostrar e espere `fly certs show <domínio> -a <app>` ficar *Ready*.
Depois aponte os webhooks:

- **Meta:** `https://api.<domínio>/webhook` com o `WHATSAPP_VERIFY_TOKEN`, campo `messages`.
- **Stripe (live):** `https://api.<domínio>/stripe/webhook` com os eventos de `docs/billing.md`.
- **Uptime externo:** `https://api.<domínio>/health`.

Siga então o smoke test (seção 2 de `smoke-test.md`).

## 6. Backup próprio

O backup do provedor não substitui o `scripts/backup.sh` (cópia cifrada fora do Fly). Rode-o diariamente de
um lugar com acesso ao banco, por exemplo uma máquina sua ligada à rede privada pelo WireGuard do Fly
(`fly wireguard create`) ou um `fly proxy 15432:5432` temporário, com `BACKUP_AGE_RECIPIENT` definido.

---

## Deploys seguintes

```bash
fly deploy -c fly.worker.toml --ha=false
```
```bash
fly deploy -c fly.web.toml
```

O deploy do worker troca a única máquina: por alguns segundos o webhook fica fora. A Meta reenvia o que falhar
e o `jobId` da fila descarta repetidos, então nada se perde. Mudou só o painel? Basta o deploy do painel.

## Rollback

Liste as versões e suba a imagem anterior (as migrations são aditivas: o código antigo roda com o schema novo):

```bash
fly releases -a assessoria-worker --image
```
```bash
fly deploy -c fly.worker.toml --ha=false --image <imagem da versão anterior>
```

O mesmo vale para o painel, com `assessoria-web` e `fly.web.toml`.

## Limitação conhecida

O domínio público do worker também responde `/web/*` (a API do painel). Continua protegido pelo cookie de
sessão (que só existe no domínio do painel), pela checagem de `Origin` e pelo rate limit, mas o ideal é o
worker recusar `/web/*` que não venha da rede privada.
