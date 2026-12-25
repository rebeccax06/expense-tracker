#!/usr/bin/env bash
# Disposable local PostgreSQL only. Never connects to the project's Supabase.
set -euo pipefail
task_test_root="$(cd "$(dirname "$0")/.." && pwd)"
task_pg_bin="${PLAID_TEST_PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
task_test_dir="$(mktemp -d /tmp/expense-plaid-db.XXXXXX)"
cleanup() {
  "$task_pg_bin/pg_ctl" -D "$task_test_dir/data" stop -m immediate >/dev/null 2>&1 || true
  rm -rf "$task_test_dir"
}
trap cleanup EXIT
"$task_pg_bin/initdb" -D "$task_test_dir/data" -U postgres -A trust --no-locale >/dev/null
"$task_pg_bin/pg_ctl" -D "$task_test_dir/data" -l "$task_test_dir/postgres.log" \
  -o "-k $task_test_dir -h '' -c unix_socket_permissions=0700" start >/dev/null
task_psql=("$task_pg_bin/psql" -X -q -v ON_ERROR_STOP=1 -h "$task_test_dir" -U postgres -d postgres)
"${task_psql[@]}" <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth, public to authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
SQL
"${task_psql[@]}" -f "$task_test_root/supabase/migrations/0001_init.sql"
"${task_psql[@]}" -f "$task_test_root/supabase/migrations/0003_views.sql"
"${task_psql[@]}" -f "$task_test_root/supabase/migrations/0005_plaid_connections.sql"
"${task_psql[@]}" -f "$task_test_root/tests/plaid-sync.sql"
echo "Plaid database integration checks passed."
