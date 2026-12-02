#!/usr/bin/env bash
# Starts a local Postgres with the synthetic clinic database for the Sigma SQL agent demo.
# Credentials are generated once into .env next to this script (git-ignored) and reused after.
set -euo pipefail
cd "$(dirname "$0")"

CONTAINER=clinicle-sql-demo
PORT=${CLINIC_DEMO_PORT:-55432}
# Any Postgres 16 image works; pgvector's is plain Postgres 16 plus one extension.
IMAGE=${CLINIC_DEMO_IMAGE:-pgvector/pgvector:pg16}

if [ ! -f .env ]; then
  gen() { python3 -c 'import secrets; print(secrets.token_urlsafe(18))'; }
  cat > .env <<EOF
CLINIC_DEMO_ADMIN_PASSWORD=$(gen)
CLINIC_DEMO_READONLY_PASSWORD=$(gen)
EOF
  chmod 600 .env
fi
# shellcheck disable=SC1091
source .env

if ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  docker run -d --name "$CONTAINER" -p "127.0.0.1:${PORT}:5432" \
    -e POSTGRES_PASSWORD="$CLINIC_DEMO_ADMIN_PASSWORD" -e POSTGRES_DB=clinic_demo "$IMAGE" >/dev/null
else
  docker start "$CONTAINER" >/dev/null
fi

until docker exec "$CONTAINER" pg_isready -U postgres -d clinic_demo >/dev/null 2>&1; do sleep 1; done
sleep 1

docker exec -i "$CONTAINER" psql -q -v ON_ERROR_STOP=1 -U postgres -d clinic_demo < seed.sql
docker exec -i "$CONTAINER" psql -q -v ON_ERROR_STOP=1 -U postgres -d clinic_demo \
  -c "ALTER ROLE clinic_readonly PASSWORD '${CLINIC_DEMO_READONLY_PASSWORD}';"

echo "clinic_demo is ready on 127.0.0.1:${PORT}."
echo "Agent connection string (read-only):"
echo "  postgres://clinic_readonly:<CLINIC_DEMO_READONLY_PASSWORD from .env>@127.0.0.1:${PORT}/clinic_demo"
