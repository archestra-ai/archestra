#!/usr/bin/env bash
# The dev VM's one PostgreSQL server. Every worktree's stack has a database of
# its own in it, where each used to run a PostgreSQL of its own: one server's
# buffers and background processes instead of one set per stack. start.sh
# starts it and makes the stack's database; cleanup.sh drops it.
#
#   dev-vm/postgres.sh start            start the server if it is not running
#   dev-vm/postgres.sh status           whether it runs, and its databases
#   dev-vm/postgres.sh createdb NAME    make a database, if it is not there
#   dev-vm/postgres.sh dropdb NAME      delete a database with all its data
#   dev-vm/postgres.sh url NAME         the URL a stack connects with
#
# The server is the installed PostgreSQL (provision.sh: postgresql-18 with
# pgvector), with a data folder under ~/.archestra-dev-vm and durability off,
# as scripts/dev-lite.sh runs its own. It listens on the VM's localhost only,
# so trust authentication is enough: the password in the URL is not checked.
set -euo pipefail

PG_MAJOR=18
# Not a stack's port: stack N's own PostgreSQL was on 15432 + 1000 N, and a
# worktree on an older branch still starts one there.
PORT=5432
ROLE=archestra
STATE="$HOME/.archestra-dev-vm"
DATA="$STATE/postgres"
LOG="$STATE/postgres.log"
export PATH="/usr/lib/postgresql/$PG_MAJOR/bin:$PATH"

die() {
  echo "postgres.sh: $*" >&2
  exit 1
}

sql() {
  psql -h 127.0.0.1 -p "$PORT" -U "$ROLE" -d postgres -v ON_ERROR_STOP=1 -tAc "$1"
}

# A stack's database, named for the stack's number: it needs no quoting and
# cannot name one of the server's own.
checked_name() {
  [[ "$1" =~ ^archestra_stack_[0-9]+$ ]] || die "not a stack's database: $1"
  printf '%s' "$1"
}

running() {
  pg_ctl -D "$DATA" status >/dev/null 2>&1
}

cmd_start() {
  command -v initdb >/dev/null 2>&1 \
    || die "PostgreSQL $PG_MAJOR is not installed. First: dev-vm run sudo ../dev-vm/provision.sh"
  mkdir -p "$STATE"
  # Two worktrees can start at once: one of them starts the server.
  exec 8> "$STATE/postgres.lock"
  flock 8
  if [ ! -s "$DATA/PG_VERSION" ]; then
    initdb -D "$DATA" -U "$ROLE" --auth=trust -E UTF8 > "$STATE/postgres-initdb.log" 2>&1 \
      || die "initdb failed: $STATE/postgres-initdb.log"
  fi
  if ! running; then
    # Every stack's backend keeps a pool of up to 50 connections; ten stacks
    # fit. Development data only: no durability guarantees.
    pg_ctl -D "$DATA" -w -t 90 -l "$LOG" -o "-p $PORT -k $STATE \
      -c listen_addresses=127.0.0.1 -c shared_buffers=256MB -c max_connections=600 \
      -c fsync=off -c synchronous_commit=off -c full_page_writes=off \
      -c log_min_messages=warning -c log_checkpoints=off" start > /dev/null 2>&1 8>&- \
      || die "the server did not start: $LOG"
  fi
  flock -u 8
}

cmd_status() {
  if ! running; then
    echo "not running (data in $DATA)"
    return 1
  fi
  echo "running on 127.0.0.1:$PORT (data in $DATA)"
  sql "select datname || '  ' || pg_size_pretty(pg_database_size(datname)) from pg_database where datname like 'archestra\_stack\_%' order by 1"
}

cmd_createdb() {
  local name
  name="$(checked_name "${1:?createdb needs a name}")"
  [ "$(sql "select 1 from pg_database where datname = '$name'")" = 1 ] \
    || createdb -h 127.0.0.1 -p "$PORT" -U "$ROLE" "$name"
}

cmd_dropdb() {
  local name
  name="$(checked_name "${1:?dropdb needs a name}")"
  # FORCE ends the sessions of a backend that still runs: the caller decided
  # that this stack is over.
  sql "drop database if exists $name with (force)" > /dev/null
}

cmd_url() {
  local name
  name="$(checked_name "${1:?url needs a name}")"
  printf 'postgresql://%s:archestra_dev_password@localhost:%s/%s?schema=public\n' "$ROLE" "$PORT" "$name"
}

case "${1:-}" in
  start) cmd_start ;;
  status) cmd_status ;;
  createdb) cmd_createdb "${2:-}" ;;
  dropdb) cmd_dropdb "${2:-}" ;;
  url) cmd_url "${2:-}" ;;
  *) echo "usage: postgres.sh start | status | createdb NAME | dropdb NAME | url NAME" >&2; exit 1 ;;
esac
