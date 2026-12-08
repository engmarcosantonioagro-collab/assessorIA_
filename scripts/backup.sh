#!/usr/bin/env bash
# Backup do Postgres (formato custom do pg_dump), com checksum, verificação e retenção local.
#
# Uso:  DATABASE_URL=postgresql://... scripts/backup.sh [diretório]     (padrão: ./backups)
#
# Variáveis opcionais:
#   BACKUP_AGE_RECIPIENT  chave pública do `age` (age1...): o arquivo sai cifrado (.dump.age). Recomendado:
#                         o dump tem lançamentos e nomes em claro (só o telefone é cifrado pela aplicação).
#   BACKUP_KEEP_DAYS      apaga backups locais mais velhos que N dias (padrão 14; 0 = não apaga).
#   PG_DOCKER_IMAGE       força o container do cliente (padrão automático: postgres:<versão do servidor>-alpine
#                         quando o pg_dump local não é da mesma versão do servidor).
#
# Não salva o Redis (só filas, histórico de 24 h e estados temporários) nem as chaves ENCRYPTION_KEY /
# PHONE_HASH_KEY: guarde-as no cofre de segredos, SEPARADAS do backup — sem elas os telefones não voltam.
set -euo pipefail
umask 077

: "${DATABASE_URL:?defina DATABASE_URL}"
dir="${1:-./backups}"
keep="${BACKUP_KEEP_DAYS:-14}"
mkdir -p "$dir"

# shellcheck source=lib-pg.sh
source "$(dirname "$0")/lib-pg.sh"
PG_MAJOR="$(server_major "$DATABASE_URL")"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="assessoria-${stamp}.dump"
tmp="$(mktemp "${dir}/.${name}.XXXXXX")"
trap 'rm -f "$tmp" "$tmp.age"' EXIT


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
