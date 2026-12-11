#!/usr/bin/env bash
# Runs schema + policies + seed + SQL tests against a throwaway local Postgres.
# Usage: PGURL=postgres://postgres@localhost:5432/postgres supabase/tests/run.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PGURL:?set PGURL to a scratch database, e.g. postgres://postgres@localhost:5432/qp_test}"
psql "$PGURL" -v ON_ERROR_STOP=1 -q -c 'drop schema if exists public cascade; drop schema if exists auth cascade; create schema public;'
psql "$PGURL" -v ON_ERROR_STOP=1 -q -f tests/supabase_stub.sql
psql "$PGURL" -v ON_ERROR_STOP=1 -q -c 'grant all on all tables in schema public to authenticated, service_role;' >/dev/null
psql "$PGURL" -v ON_ERROR_STOP=1 -q -f schema.sql
psql "$PGURL" -v ON_ERROR_STOP=1 -q -c 'grant select, insert, update, delete on all tables in schema public to authenticated, service_role; grant usage on all sequences in schema public to authenticated, service_role;'
psql "$PGURL" -v ON_ERROR_STOP=1 -q -f policies.sql
psql "$PGURL" -v ON_ERROR_STOP=1 -q -f seed.sql
psql "$PGURL" -v ON_ERROR_STOP=1 -q -f tests/test_rpc.sql
echo "SQL tests passed"
# setup.sql must match its sources
tmp=$(mktemp); cp setup.sql "$tmp"; bash build_setup.sh >/dev/null
if ! diff -q "$tmp" setup.sql >/dev/null; then echo "supabase/setup.sql is stale: run supabase/build_setup.sh"; exit 1; fi
