#!/usr/bin/env bash
# Starts a local SQL Server with the synthetic ClinicDemo database for the Sigma SQL agent demo, then prints what to
# type into Settings → Databases. Passwords are generated once into .env next to this script (git-ignored).
set -euo pipefail
cd "$(dirname "$0")"

CONTAINER=clinicle-sqlserver-demo
PORT=${CLINIC_SQLSERVER_PORT:-51433}
IMAGE=${CLINIC_SQLSERVER_IMAGE:-mcr.microsoft.com/mssql/server:2022-latest}

touch .env && chmod 600 .env
# shellcheck disable=SC1091
source .env
gen() { python3 -c 'import secrets; print("Ci1!" + secrets.token_urlsafe(18))'; }
if [ -z "${CLINIC_SQLSERVER_SA_PASSWORD:-}" ]; then
  CLINIC_SQLSERVER_SA_PASSWORD=$(gen); echo "CLINIC_SQLSERVER_SA_PASSWORD=$CLINIC_SQLSERVER_SA_PASSWORD" >> .env
fi
if [ -z "${CLINIC_SQLSERVER_READER_PASSWORD:-}" ]; then
  CLINIC_SQLSERVER_READER_PASSWORD=$(gen); echo "CLINIC_SQLSERVER_READER_PASSWORD=$CLINIC_SQLSERVER_READER_PASSWORD" >> .env
fi

if ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  docker run -d --name "$CONTAINER" -p "127.0.0.1:${PORT}:1433" -e ACCEPT_EULA=Y -e MSSQL_PID=Developer \
    -e MSSQL_SA_PASSWORD="$CLINIC_SQLSERVER_SA_PASSWORD" "$IMAGE" >/dev/null
else
  docker start "$CONTAINER" >/dev/null
fi

SQLCMD=(docker exec -i -e SQLCMDPASSWORD="$CLINIC_SQLSERVER_SA_PASSWORD" "$CONTAINER" /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -C -b)
for _ in $(seq 1 90); do "${SQLCMD[@]}" -Q "SELECT 1" >/dev/null 2>&1 && break; sleep 2; done

"${SQLCMD[@]}" -Q "IF SUSER_ID('clinic_reader') IS NULL CREATE LOGIN clinic_reader WITH PASSWORD = '${CLINIC_SQLSERVER_READER_PASSWORD}', CHECK_POLICY = OFF; ELSE ALTER LOGIN clinic_reader WITH PASSWORD = '${CLINIC_SQLSERVER_READER_PASSWORD}', CHECK_POLICY = OFF;" >/dev/null
"${SQLCMD[@]}" < sqlserver-seed.sql >/dev/null

echo "ClinicDemo is ready. In Settings → Databases, add:"
echo "  Name agents use: clinic"
echo "  Server: 127.0.0.1    Port: ${PORT}    Database: ClinicDemo    User name: clinic_reader"
echo "  Password: CLINIC_SQLSERVER_READER_PASSWORD in demo/sql-agent/.env"
echo "  Trust a self-signed certificate: on (local test server)"
