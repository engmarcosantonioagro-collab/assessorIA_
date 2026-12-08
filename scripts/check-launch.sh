#!/usr/bin/env bash
# Checagens de "pronto para lançar" que não cabem em teste: rode antes do deploy de produção.
# Uso: scripts/check-launch.sh   (sai com erro se algo bloquear o lançamento)
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
err() { echo "✗ $*"; fail=1; }
ok() { echo "✓ $*"; }

for f in docs/legal/termos.md docs/legal/privacidade.md; do
  [[ -f "$f" ]] || { err "$f não existe"; continue; }
  grep -qi '<!--[[:space:]]*RASCUNHO' "$f" && err "$f ainda é RASCUNHO (revisão jurídica pendente)"
  placeholders=$(grep -oE '\[[A-ZÀ-Ú0-9 /._-]{1,}\]' "$f" | sort -u | tr '\n' ' ')
  [[ -n "$placeholders" ]] && err "$f tem campos a preencher: $placeholders"
done

# A versão dos textos tem de bater com a que o worker grava no aceite (TERMS_VERSION, padrão no env.ts).
default_version=$(grep -oE "TERMS_VERSION: .*default\('[^']+'\)" apps/worker/src/env.ts | grep -oE "'[^']+'" | tr -d "'")
for f in docs/legal/termos.md docs/legal/privacidade.md; do
  v=$(grep -oE '\*\*Versão:\*\* *[0-9-]+' "$f" | grep -oE '[0-9-]+$')
  [[ "$v" == "${TERMS_VERSION:-$default_version}" ]] || err "$f está na versão '$v', mas TERMS_VERSION é '${TERMS_VERSION:-$default_version}'"
done

grep -rqiE 'membros da família ainda não implementados' docs/billing.md && err "docs/billing.md diz que o plano Família não tem membros (já tem)"
[[ -f .env ]] && git ls-files --error-unmatch .env >/dev/null 2>&1 && err ".env está versionado"

[[ $fail -eq 0 ]] && ok "checagens de lançamento ok"
exit $fail
