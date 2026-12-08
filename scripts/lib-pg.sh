# Funções comuns de backup.sh e restore.sh (use com `source`).
#
# pg_dump/pg_restore precisam ser da MESMA versão principal do servidor: um cliente mais novo grava
# comandos que o servidor antigo não conhece (ex.: o 17 emite `SET transaction_timeout`, que o 16 rejeita).
# Ordem: binário local se a versão bater → container `postgres:<versão>-alpine` (ou PG_DOCKER_IMAGE) → erro.

pg_major_of() { # versão principal de um binário local (ex.: 16), vazio se não existir
  command -v "$1" >/dev/null 2>&1 || return 0
  "$1" --version | grep -oE '[0-9]+' | head -1
}

# Versão principal do servidor em $1 (URL). Usa o psql local se houver; senão, via Docker.
server_major() {
  local num
  if command -v psql >/dev/null 2>&1; then
    num=$(psql "$1" -Atc 'show server_version_num')
  else
    num=$(DATABASE_URL="$1" docker run --rm --network host -e DATABASE_URL postgres:16-alpine \
      sh -c 'psql "$DATABASE_URL" -Atc "show server_version_num"')
  fi
  echo $(( num / 10000 ))
}

# pg <binário> <args...> — roda com a versão do servidor (PG_MAJOR deve estar definido).
pg() {
  local bin="$1"; shift
  if [[ -z "${PG_DOCKER_IMAGE:-}" && "$(pg_major_of "$bin")" == "$PG_MAJOR" ]]; then
    "$bin" "$@"
    return
  fi
  local image="${PG_DOCKER_IMAGE:-postgres:${PG_MAJOR}-alpine}"
  command -v docker >/dev/null 2>&1 || {
    echo "erro: $bin ${PG_MAJOR} não encontrado (local: $(pg_major_of "$bin" || true)). Instale o cliente do Postgres ${PG_MAJOR} ou o Docker." >&2
    exit 1
  }
  # A URL (com senha) vai por variável de ambiente, não na linha de comando do container.
  docker run --rm -i --network host -e DATABASE_URL "$image" sh -c "$bin \"\$@\"" -- "$@"
}
