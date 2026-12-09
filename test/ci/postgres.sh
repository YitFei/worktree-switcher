#!/usr/bin/env bash
# CI db job, postgres (slice 13f, design docs/01.db-snapshots/README.md 13j). Runs wts itself, as a
# person would, against the job's postgres service container, which checks every password
# (POSTGRES_INITDB_ARGS scram-sha-256 for local and host connections, no trust line):
#   seed a source -> wts db add (init-first, no wts.json) -> wts db setup twice -> a copy in docker
#   mode and one in host mode -> G1 as the restricted role -> wts prune lists, --yes drops ->
#   source unchanged -> a wrong password is refused. Each check fails the job when it does not hold.
# Needs (job env): WTS_CI_SUPERUSER, DEV_DB_URL, WTS_DB_URL, WTS_TEST_PG_CONTAINER. Connection
# strings are read by name; no password is put on a command line or printed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
WTS_CLI="$ROOT/dist/src/cli.js"
PG="$HERE/pg.mjs"
C="$WTS_TEST_PG_CONTAINER"
TMP="${RUNNER_TEMP:-$(mktemp -d)}/wts-ci-pg"
rm -rf "$TMP" && mkdir -p "$TMP"

wts() { node "$WTS_CLI" "$@"; }
pg() { node "$PG" "$@"; }
asu() { pg psql WTS_CI_SUPERUSER "$1"; } # SQL on stdin, as the superuser, to database $1
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }
# expect_fail LABEL REGEX CMD...: CMD must fail and print REGEX (stdout or stderr).
expect_fail() {
  local label=$1 re=$2 out code=0
  shift 2
  out=$("$@" 2>&1) || code=$?
  echo "$out" | sed 's/^/    | /'
  [ "$code" -ne 0 ] || fail "$label: expected a failure, got exit 0"
  echo "$out" | grep -Eq -- "$re" || fail "$label: output does not match /$re/"
  ok "$label (exit $code)"
}
# source_sum: everything about the source a copy or a drop could change: rows, schema, owner, comment, settings.
# Each part goes to a file and is checked on its own (set -e does not reach inside the $(...) that
# calls this, and a pipeline reports only its last command), so a failed or empty read stops the job
# instead of giving a checksum that the same failure would repeat after the copies (review m1).
source_sum() {
  local part="$TMP/sum"
  pg sum DEV_DB_URL >"$part.rows" || fail "source_sum: reading the rows failed"
  grep -Eq '^app [1-9][0-9]* [0-9a-f]{32}$' "$part.rows" || fail "source_sum: no rows read"
  asu postgres >"$part.db" <<<"SELECT pg_get_userbyid(datdba) || '|' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = 'app';
SELECT coalesce(string_agg(array_to_string(setconfig, ','), ';'), '') FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = 'app';" ||
    fail "source_sum: reading the database's owner and settings failed"
  grep -q '^app|' "$part.db" || fail "source_sum: the database's owner was not read"
  PGPASSWORD=$(pg pw WTS_CI_SUPERUSER) pg_dump --schema-only -h localhost -U postgres -d app >"$part.schema" ||
    fail "source_sum: pg_dump failed"
  grep -q '^CREATE TABLE public.items ' "$part.schema" || fail "source_sum: the schema dump has no items table"
  { cat "$part.rows" "$part.db"; grep -Ev '^(--|\\restrict|\\unrestrict)' "$part.schema"; } | md5sum | cut -d' ' -f1
}

step "client tools and server"
psql --version
pg_dump --version
docker exec "$C" postgres --version
asu postgres <<<"SELECT version();"

step "the server checks passwords (no trust), on the network address and inside the container"
expect_fail "host psql without a password" "no password supplied|password authentication failed" \
  env -u PGPASSWORD psql -X -w -h localhost -U postgres -d postgres -c "SELECT 1"
expect_fail "psql inside the container on 127.0.0.1 without a password" "no password supplied|password authentication failed" \
  docker exec "$C" psql -X -w -h 127.0.0.1 -U postgres -d postgres -c "SELECT 1"
[ "$(asu postgres <<<"SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust';")" = "0" ] || fail "pg_hba.conf has trust lines"
ok "pg_hba.conf has no trust line"

step "seed the source: role app owns database app (1000 rows, a view, a CHECK function)"
APP_PW=$(pg pw DEV_DB_URL) asu postgres <<'SQL'
\getenv app_pw APP_PW
CREATE ROLE app LOGIN PASSWORD :'app_pw';
CREATE DATABASE app OWNER app;
SQL
asu app <<'SQL'
SET ROLE app;
CREATE FUNCTION public.positive(n int) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT n > 0';
CREATE TABLE public.items (id int PRIMARY KEY CHECK (public.positive(id)), name text NOT NULL);
INSERT INTO public.items SELECT i, 'item ' || i FROM generate_series(1, 1000) i;
CREATE VIEW public.first_items AS SELECT * FROM public.items WHERE id <= 10;
SQL
pg sum DEV_DB_URL
BEFORE=$(source_sum)
[[ "$BEFORE" =~ ^[0-9a-f]{32}$ ]] || fail "source checksum is empty or malformed"
echo "source checksum: $BEFORE"

step "fixture repo with one dev server and no wts.json"
FIX="$TMP/fixture"
mkdir -p "$FIX/api"
echo '{ "name": "api", "scripts": { "dev": "node server.js --port 5000" } }' >"$FIX/api/package.json"
echo 'require("http").createServer((q, s) => s.end("ok")).listen(5000);' >"$FIX/api/server.js"
git -C "$FIX" init -q -b main
git -C "$FIX" -c user.name=ci -c user.email=ci@example.invalid add -A
git -C "$FIX" -c user.name=ci -c user.email=ci@example.invalid commit -qm fixture
cd "$FIX"

step "wts db add postgres --mode run (init-first path): proposal, nothing written"
out=$(wts db add postgres --mode run --from env:DEV_DB_URL --admin env:WTS_DB_URL --service api --env DATABASE_URL)
echo "$out"
echo "$out" | grep -q "(not written; add --write)" || fail "the proposal must say it was not written"
echo "$out" | grep -Eq "found container .* publishing localhost:5432 .*docker mode" || fail "the service container must be found (docker mode)"
[ ! -e wts.json ] || fail "wts.json written without --write"
ok "proposal only"

step "the same with --write, then a second database in host mode (--docker none) added to the file"
wts db add postgres --mode run --from env:DEV_DB_URL --admin env:WTS_DB_URL --service api --env DATABASE_URL --write | tee "$TMP/add1.txt"
grep -q "^wrote " "$TMP/add1.txt" && grep -q "next, once per machine: wts db setup" "$TMP/add1.txt" || fail "write and setup hint"
wts db add postgres --resource hostdb --from env:DEV_DB_URL --admin env:WTS_DB_URL --docker none --name 'apph_{worktree}' --service api --env HOST_DATABASE_URL --write
cat wts.json
node -e '
  const c = JSON.parse(require("fs").readFileSync("wts.json", "utf8"));
  const { db, hostdb } = c.resources;
  if (!db.docker || hostdb.docker) throw new Error("db must be docker mode and hostdb host mode");
  if (!/^env:/.test(db.from) || !/^env:/.test(db.admin)) throw new Error("connection strings must be env:NAME");
  if (c.services.api.env.DATABASE_URL !== "{db.url}" || c.services.api.env.HOST_DATABASE_URL !== "{hostdb.url}") throw new Error("env wiring");'
git add wts.json
git -c user.name=ci -c user.email=ci@example.invalid commit -qm "wts.json"
ok "wts.json: db (docker), hostdb (host), env refs only; committed so worktrees get it"

step "13e B9 attack: an admin variable naming an existing role setup did not create is refused, role unchanged"
expect_fail "setup with the admin variable naming the source owner" "role app already exists and was not created by wts db setup" \
  env WTS_DB_URL="$DEV_DB_URL" node "$WTS_CLI" db setup --superuser-env WTS_CI_SUPERUSER --no-save-env
[ "$(asu postgres <<<"SELECT rolcreatedb::text || rolsuper::text FROM pg_roles WHERE rolname = 'app';")" = "falsefalse" ] || fail "role app changed"
[ "$(asu postgres <<<"SELECT count(*) FROM pg_roles WHERE rolname = 'wts_app';")" = "0" ] || fail "a role was created"
ok "role app unchanged, no role created"

step "wts db setup, first run"
wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env | tee "$TMP/setup1.txt"
grep -q "created role wts_app" "$TMP/setup1.txt" || fail "first run creates wts_app"
[ "$(grep -c "check as wts_app: cannot drop or alter app: ok" "$TMP/setup1.txt")" = "2" ] || fail "G1 check for both resources"
! grep -qi "trust" "$TMP/setup1.txt" || fail "setup reports trust lines"

step "wts db setup, second run: every step unchanged"
wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env | tee "$TMP/setup2.txt"
! grep -Eq '^  (created|granted|aligned|saved|set) ' "$TMP/setup2.txt" || fail "the second run changed something"
[ "$(grep -c '^  unchanged ' "$TMP/setup2.txt")" -ge 6 ] || fail "the second run reports unchanged steps"
ok "second run: only unchanged (plus the ok checks and the hardening warning)"

step "copies for a worktree whose path carries the 13d B3 payload: docker mode (db) and host mode (hostdb)"
W1="$TMP/wt-表\\'; SELECT 4242 AS injected; --"
git worktree add -q -b w1 "$W1"
cd "$W1"
wts env api --dotenv >/dev/null # creates both copies; the values (with the password) are not printed
DBS=$(asu postgres <<<"SELECT string_agg(datname || ':' || pg_get_userbyid(datdba), ' ' ORDER BY datname) FROM pg_database WHERE datname LIKE 'app%\_wt\_%';")
echo "copies: $DBS"
[ "$(wc -w <<<"$DBS")" = "2" ] || fail "two copies"
[[ "$DBS" == *"app_wt_"*":wts_app"* && "$DBS" == *"apph_wt_"*":wts_app"* ]] || fail "both owned by wts_app"
for db in ${DBS//:wts_app/}; do
  got=$(asu postgres <<<"SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = '$db';" | pg marker-worktree)
  [ "$got" = "$W1" ] || fail "marker of $db names another worktree: $got"
done
ok "markers name the worktree byte for byte"
echo "the service gets {db.url} and {hostdb.url}; as wts_app (password checked) each copy has the source's rows:"
SUMS=$(wts env api -- node "$PG" sum DATABASE_URL HOST_DATABASE_URL)
echo "$SUMS"
SRC=$(pg sum DEV_DB_URL | cut -d' ' -f2-)
[ "$(cut -d' ' -f2- <<<"$SUMS" | sort -u)" = "$SRC" ] || fail "a copy differs from the source ($SRC)"
ok "both copies: $SRC"

step "G1 on the real server: wts_app cannot drop or alter the source (host and inside the container)"
for sql in "DROP DATABASE app" "ALTER DATABASE app RENAME TO app_x" "ALTER DATABASE app SET work_mem = '1MB'" "ALTER DATABASE app OWNER TO wts_app" "COMMENT ON DATABASE app IS 'x'"; do
  expect_fail "as wts_app: $sql" "must be owner of database app|permission denied" pg psql WTS_DB_URL postgres <<<"$sql;"
done
expect_fail "as wts_app inside the container: DROP DATABASE app" "must be owner of database app" \
  env PGPASSWORD="$(pg pw WTS_DB_URL)" docker exec -e PGPASSWORD "$C" psql -X -w -h 127.0.0.1 -U wts_app -d postgres -c "DROP DATABASE app"

step "remove: the worktree is gone; wts prune lists and drops nothing; wts prune --yes drops both"
cd "$FIX"
git worktree remove --force "$W1"
wts prune | tee "$TMP/prune1.txt"
[ "$(grep -c '^would drop ' "$TMP/prune1.txt")" = "2" ] || fail "prune lists both copies"
[ "$(asu postgres <<<"SELECT count(*) FROM pg_database WHERE datname LIKE 'app%\_wt\_%';")" = "2" ] || fail "prune without --yes dropped something"
wts prune --yes | tee "$TMP/prune2.txt"
grep -q "^dropped db" "$TMP/prune2.txt" && grep -q "^dropped hostdb" "$TMP/prune2.txt" && grep -q "marker ok" "$TMP/prune2.txt" || fail "both dropped after the marker check"
[ "$(asu postgres <<<"SELECT count(*) FROM pg_database WHERE datname LIKE 'app%\_wt\_%';")" = "0" ] || fail "a copy is left"
ok "both copies dropped"

step "a wrong admin password is refused by the server (docker mode, 127.0.0.1 in the container), nothing created"
git worktree add -q -b w2 "$TMP/w2"
cd "$TMP/w2"
WRONG="wrong-$RANDOM-pw"
BAD=$(WTS_DB_URL="$WTS_DB_URL" WRONG="$WRONG" node -e 'const u = new URL(process.env.WTS_DB_URL); u.password = process.env.WRONG; process.stdout.write(u.href)')
out=$(WTS_DB_URL="$BAD" node "$WTS_CLI" env api --dotenv 2>&1) && fail "a wrong password must fail" || true
echo "$out" | sed 's/^/    | /'
echo "$out" | grep -q "password authentication failed for user \"wts_app\"" || fail "the server's refusal"
! grep -qF -- "$WRONG" <<<"$out" || fail "the password was printed"
[ "$(asu postgres <<<"SELECT count(*) FROM pg_database WHERE datname LIKE 'app%\_w2';")" = "0" ] || fail "a copy was created"
ok "refused by the server, password not printed, nothing created"
cd "$FIX"
git worktree remove --force "$TMP/w2"

step "the source is unchanged"
AFTER=$(source_sum)
[[ "$AFTER" =~ ^[0-9a-f]{32}$ ]] || fail "source checksum is empty or malformed"
echo "source checksum: $AFTER"
[ "$AFTER" = "$BEFORE" ] || fail "the source changed"
wts prune | tee "$TMP/prune3.txt"
ok "source unchanged; all copies gone"
