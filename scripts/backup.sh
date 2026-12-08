#!/usr/bin/env bash
# Backup do Postgres (formato custom do pg_dump), com checksum, verificação e retenção local.
#
# Uso:  DATABASE_URL=postgresql://... scripts/backup.sh [diretório]     (padrão: ./backups)
#
# Variáveis opcionais:
#   BACKUP_AGE_RECIPIENT  chave pública do `age` (age1...): o arquivo sai cifrado (.dump.age). Recomendado:
#                         o dump tem lançamentos e nomes em claro (só o telefone é cifrado pela aplicação).
#   BACKUP_KEEP_DAYS      apaga backups locais mais velhos que N dias (padrão 14; 0 = não apaga).
#   PG_DOCKER_IMAGE       roda pg_dump dentro desse container (ex.: postgres:16-alpine) se não houver pg_dump local.
#
# Não salva o Redis (só filas, histórico de 24 h e estados temporários) nem as chaves ENCRYPTION_KEY /
# PHONE_HASH_KEY: guarde-as no cofre de segredos, SEPARADAS do backup — sem elas os telefones não voltam.
set -euo pipefail
umask 077

: "${DATABASE_URL:?defina DATABASE_URL}"
dir="${1:-./backups}"
keep="${BACKUP_KEEP_DAYS:-14}"
mkdir -p "$dir"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="assessoria-${stamp}.dump"
tmp="$(mktemp "${dir}/.${name}.XXXXXX")"
trap 'rm -f "$tmp" "$tmp.age"' EXIT

pg() { # pg <binário> <args...> — local ou via Docker (a URL vai por variável de ambiente, nunca na linha de comando)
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

echo "backup: gerando dump…"
# --no-owner/--no-acl: restaura em outro servidor/usuário sem depender dos papéis originais.
pg pg_dump --dbname="$DATABASE_URL" --format=custom --compress=9 --no-owner --no-acl > "$tmp"

# Verificação: o arquivo precisa ser legível pelo pg_restore e conter as tabelas principais.
toc="$(pg pg_restore --list < "$tmp")"
for table in users expenses incomes _prisma_migrations; do
  grep -q "TABLE DATA public ${table} " <<<"$toc" || { echo "erro: tabela ${table} ausente no dump" >&2; exit 1; }
done

final="${dir}/${name}"
if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  command -v age >/dev/null || { echo "erro: BACKUP_AGE_RECIPIENT definido mas 'age' não está instalado" >&2; exit 1; }
  age -r "$BACKUP_AGE_RECIPIENT" -o "$tmp.age" "$tmp"
  final="${final}.age"
  mv "$tmp.age" "$final"
else
  echo "aviso: backup SEM cifra (defina BACKUP_AGE_RECIPIENT em produção)" >&2
  mv "$tmp" "$final"
fi

( cd "$dir" && shasum -a 256 "$(basename "$final")" > "$(basename "$final").sha256" )
echo "backup: ok → ${final} ($(du -h "$final" | cut -f1))"

if [[ "$keep" -gt 0 ]]; then
  find "$dir" -maxdepth 1 -name 'assessoria-*.dump*' -mtime "+${keep}" -print -delete | sed 's/^/backup: removido (retenção) /'
fi
