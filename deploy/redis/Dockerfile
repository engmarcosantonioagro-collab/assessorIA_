# Redis da fila (BullMQ). Só na rede privada: o fly.redis.toml não publica nenhuma porta.
FROM redis:7-alpine
# - requirepass: senha vem do segredo REDIS_PASSWORD (fly secrets set).
# - noeviction: o BullMQ exige; com memória cheia, gravações falham em vez de jobs sumirem.
# - maxmemory abaixo da RAM da máquina (512 MB) para o processo não ser morto por falta de memória.
# - appendonly: fila sobrevive a reinício (volume em /data).
# - bind "* -::*": IPv4 e IPv6 (a rede privada do Fly é IPv6).
CMD ["sh", "-c", "test -n \"$REDIS_PASSWORD\" || { echo 'REDIS_PASSWORD ausente' >&2; exit 1; }; exec redis-server --requirepass \"$REDIS_PASSWORD\" --maxmemory 384mb --maxmemory-policy noeviction --appendonly yes --dir /data --bind '* -::*' --protected-mode no"]
