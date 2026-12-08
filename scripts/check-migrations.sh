#!/usr/bin/env bash
# Migrations são sempre aditivas (CLAUDE.md): falha se alguma tiver DROP/RENAME
# ou se uma migration já existente na branch base foi alterada.
set -euo pipefail
dir="packages/db/prisma/migrations"
status=0

if grep -rniE '\bDROP[[:space:]]+(TABLE|COLUMN|TYPE|SCHEMA|INDEX|CONSTRAINT)\b|\bRENAME\b|ALTER[[:space:]]+COLUMN[^;]*[[:space:]]TYPE[[:space:]]' "$dir" --include=migration.sql; then
  echo "::error::Migration destrutiva encontrada (DROP/RENAME/troca de tipo). Remoções são em etapas: deprecar → parar de usar → remover depois."
  status=1
fi

base="${1:-}"
if [[ -n "$base" ]] && git rev-parse --verify --quiet "$base" >/dev/null; then
  changed=$(git diff --name-only --diff-filter=MDR "$base"...HEAD -- "$dir" | grep 'migration.sql$' || true)
  if [[ -n "$changed" ]]; then
    echo "$changed"
    echo "::error::Migrations já existentes não podem ser editadas nem apagadas; crie uma nova."
    status=1
  fi
fi
exit $status
