#!/bin/sh
# The postgres image runs this once, while it first makes its data folder; it does not run it again after a failure, so
# a first start that failed needs the volume removed. The image's superuser is for administration only: the owner role
# migrates, and the app's role reads and writes rows. Needs psql 15 or newer (\getenv).
set -eu
: "${OMB_DB_NAME:?}" "${OMB_DB_OWNER_PASSWORD:?}" "${OMB_DB_APP_PASSWORD:?}"
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres <<'SQL'
\getenv db OMB_DB_NAME
\getenv owner_password OMB_DB_OWNER_PASSWORD
\getenv app_password OMB_DB_APP_PASSWORD
CREATE ROLE clinicle_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE clinicle_app LOGIN PASSWORD :'app_password';
CREATE DATABASE :"db" OWNER clinicle_owner;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO clinicle_app;
SQL
