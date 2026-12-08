#!/usr/bin/env bash
# Restaura um backup gerado por scripts/backup.sh.
#
# Uso:  DATABASE_URL=postgresql://... scripts/restore.sh <arquivo.dump[.age]> [--force]
#
#   - Confere o .sha256 ao lado do arquivo (se existir).
#   - .age: decifra com a identidade em BACKUP_AGE_IDENTITY (arquivo da chave privada).
#   - Por segurança, recusa um banco que já tem tabelas; --force apaga e recria os objetos (pg_restore --clean).
#   - Pede para digitar o nome do banco antes de mexer (pule com RESTORE_CONFIRM=<nome do banco>, para automação).
#   - PG_DOCKER_IMAGE: igual ao backup.sh.
#
# Depois de restaurar: suba o worker com as MESMAS ENCRYPTION_KEY e PHONE_HASH_KEY da época do backup.
set -euo pipefail
umask 077

: "${DATABASE_URL:?defina DATABASE_URL}"
file="${1:?uso: restore.sh <arquivo.dump[.age]> [--force]}"
force="${2:-}"
[[ -f "$file" ]] || { echo "erro: $file não existe" >&2; exit 1; }

pg() {
  local bin="$1"; shift
  if command -v "$bin" >/dev/null 2>&1; then
    "$bin" "$@"
  elif [[ -n "${PG_DOCKER_IMAGE:-}" ]]; then
    docker run --rm -i --network host -e DATABASE_URL "$PG_DOCKER_IMAGE" sh -c "$bin \"\$@\"" -- "$@"
  else
    echo "erro: $bin não encontrado (instale o cliente do Postgres 16 ou defina PG_DOCKER_IMAGE)" >&2
    exit 1
  fi
}

if [[ -f "${file}.sha256" ]]; then
  ( cd "$(dirname "$file")" && shasum -a 256 -c "$(basename "$file").sha256" >/dev/null ) \
    || { echo "erro: checksum não confere — arquivo corrompido?" >&2; exit 1; }
  echo "restore: checksum ok"
else
  echo "aviso: sem ${file}.sha256, checksum não conferido" >&2
fi

dump="$file"
if [[ "$file" == *.age ]]; then
  : "${BACKUP_AGE_IDENTITY:?arquivo cifrado: defina BACKUP_AGE_IDENTITY (chave privada do age)}"
  dump="$(mktemp)"
  trap 'rm -f "$dump"' EXIT
  age -d -i "$BACKUP_AGE_IDENTITY" -o "$dump" "$file"
fi

pg pg_restore --list < "$dump" >/dev/null || { echo "erro: arquivo não é um dump válido" >&2; exit 1; }

db="$(pg psql "$DATABASE_URL" -Atc 'select current_database()')"
tables="$(pg psql "$DATABASE_URL" -Atc "select count(*) from pg_tables where schemaname = 'public'")"
if [[ "$tables" -gt 0 && "$force" != "--force" ]]; then
  echo "erro: o banco \"$db\" já tem $tables tabelas. Restaure num banco vazio ou use --force (APAGA os dados atuais)." >&2
  exit 1
fi

if [[ "${RESTORE_CONFIRM:-}" != "$db" ]]; then
  read -r -p "Restaurar em \"$db\"$( [[ "$force" == --force ]] && echo ' APAGANDO o conteúdo atual' )? Digite o nome do banco: " answer
  [[ "$answer" == "$db" ]] || { echo "cancelado"; exit 1; }
fi

echo "restore: restaurando em \"$db\"…"
args=(--dbname="$DATABASE_URL" --no-owner --no-acl --single-transaction --exit-on-error)
[[ "$force" == "--force" ]] && args+=(--clean --if-exists)
pg pg_restore "${args[@]}" < "$dump"

# Conferência rápida: contagens (só números, nada de dados pessoais na saída).
pg psql "$DATABASE_URL" -At -c 'select '"'"'usuarios='"'"' || count(*) from users' \
  -c 'select '"'"'gastos='"'"' || count(*) from expenses' \
  -c 'select '"'"'migrations='"'"' || count(*) from "_prisma_migrations"'
echo "restore: ok. Rode 'pnpm --filter db migrate:deploy' se o código for mais novo que o backup."
