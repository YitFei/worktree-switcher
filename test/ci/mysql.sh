#!/usr/bin/env bash
# CI db-mysql job (slice 13g, design docs/01.db-snapshots/README.md 13j), once per server version
# (8.0 and 8.4). Runs wts itself, as a person would, against the job's mysql service container:
#   seed a source (rows, a view, a trigger, a procedure, a function, an event, owned by user app) ->
#   wts db add (init-first, no wts.json) -> 7n attack refused -> wts db setup twice -> a copy in docker
#   mode and one in host mode -> G1 as the restricted user (and what it still can: triggers, events)
#   -> a superuser admin refused (7m) -> wts prune lists, --yes drops -> a wrong password refused ->
#   source unchanged. Each check fails the job when it does not hold.
# Needs (job env): WTS_CI_SUPERUSER, DEV_DB_URL, WTS_DB_URL, WTS_TEST_MY_CONTAINER. Connection strings
# are read by name; no password is put on a command line or printed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
WTS_CLI="$ROOT/dist/src/cli.js"
MY="$HERE/my.mjs"
C="$WTS_TEST_MY_CONTAINER"
TMP="${RUNNER_TEMP:-$(mktemp -d)}/wts-ci-my"
rm -rf "$TMP" && mkdir -p "$TMP"

wts() { node "$WTS_CLI" "$@"; }
my() { node "$MY" "$@"; }
asu() { my sql WTS_CI_SUPERUSER "$@"; } # SQL on stdin, as root
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }
expect_fail() {
  local label=$1 re=$2 out code=0
  shift 2
  out=$("$@" 2>&1) || code=$?
  echo "$out" | sed 's/^/    | /'
  [ "$code" -ne 0 ] || fail "$label: expected a failure, got exit 0"
  echo "$out" | grep -Eq -- "$re" || fail "$label: output does not match /$re/"
  ok "$label (exit $code)"
}
copies() { asu <<<"SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'app%\\_wt\\_%' OR SCHEMA_NAME LIKE 'app%\\_w2';"; }
# objects DB: "views triggers routines events" in DB, as root.
objects() {
  asu <<<"SELECT CONCAT_WS(' ', (SELECT COUNT(*) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = '$1'), (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$1'), (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = '$1'), (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = '$1'));"
}
# source_sum: rows, schema (with definers, routines, triggers, events), database options and the
# grants on app. Each part checked on its own so a failed or empty read stops the job (13f review m1).
source_sum() {
  local part="$TMP/sum"
  my sum DEV_DB_URL >"$part.rows" || fail "source_sum: reading the rows failed"
  grep -Eq '^app [1-9][0-9]* [0-9a-f]{32}$' "$part.rows" || fail "source_sum: no rows read"
  my schema WTS_CI_SUPERUSER app >"$part.schema" || fail "source_sum: mysqldump failed"
  grep -q '^CREATE TABLE `items`' "$part.schema" && grep -q 'TRIGGER `items_ai`' "$part.schema" || fail "source_sum: the schema dump lacks items or its trigger"
  asu >"$part.db" <<<"SHOW CREATE DATABASE app; SELECT GROUP_CONCAT(CONCAT_WS(':', TABLE_SCHEMA, PRIVILEGE_TYPE) ORDER BY 1 SEPARATOR ';') FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE = \"'app'@'%'\";" ||
    fail "source_sum: reading the database and grants failed"
  grep -q '^app' "$part.db" || fail "source_sum: SHOW CREATE DATABASE"
  cat "$part.rows" "$part.schema" "$part.db" | md5sum | cut -d' ' -f1
}

step "client tools and server"
mysql --version
mysqldump --version
docker exec "$C" mysql --version
docker exec "$C" mysqldump --version
asu <<<"SELECT VERSION(), @@GLOBAL.log_bin, @@GLOBAL.log_bin_trust_function_creators, @@GLOBAL.sql_mode;"

step "seed the source: user app owns database app (1000 rows, a view, a trigger, a procedure, a function, an event)"
APP_PW=$(my pw DEV_DB_URL)
[[ "$APP_PW" =~ ^[A-Za-z0-9-]+$ ]] || fail "the CI app password must be plain"
# Binary logging is on in the image, so a user without SUPER can create triggers and stored
# functions only with log_bin_trust_function_creators = ON (ERROR 1419 otherwise, first CI run):
# the source's own user needs it as much as wts_app does when it copies them.
asu <<<"SET GLOBAL log_bin_trust_function_creators = ON; CREATE USER 'app'@'%' IDENTIFIED BY '$APP_PW'; CREATE DATABASE app; GRANT ALL ON app.* TO 'app'@'%';"
my sql DEV_DB_URL app <<'SQL'
CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, CHECK (id > 0));
INSERT INTO items WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 1000) SELECT n, CONCAT('item ', n) FROM s;
UPDATE items SET name = 'C:\\wt\\表 \' "x"' WHERE id = 7;
CREATE TABLE audit (id INT AUTO_INCREMENT PRIMARY KEY, item INT NOT NULL);
CREATE VIEW first_items AS SELECT * FROM items WHERE id <= 10;
CREATE TRIGGER items_ai AFTER INSERT ON items FOR EACH ROW INSERT INTO audit (item) VALUES (NEW.id);
CREATE PROCEDURE count_items() SELECT COUNT(*) FROM items;
CREATE FUNCTION double_it(n INT) RETURNS INT DETERMINISTIC NO SQL RETURN n * 2;
CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY STARTS '2030-01-01 00:00:00' DO DELETE FROM audit WHERE id < 0;
SQL
my sum DEV_DB_URL
SRC_OBJECTS=$(objects app)
[ "$SRC_OBJECTS" = "1 1 2 1" ] || fail "source objects: $SRC_OBJECTS"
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

step "wts db add mysql --mode run (init-first path): proposal, nothing written"
out=$(wts db add mysql --mode run --from env:DEV_DB_URL --admin env:WTS_DB_URL --service api --env DATABASE_URL)
echo "$out"
echo "$out" | grep -q "(not written; add --write)" || fail "the proposal must say it was not written"
echo "$out" | grep -Eq "found container .* publishing localhost:3306 .*docker mode" || fail "the service container must be found (docker mode)"
[ ! -e wts.json ] || fail "wts.json written without --write"
ok "proposal only"

step "the same with --write, then a second database in host mode (--docker none)"
wts db add mysql --mode run --from env:DEV_DB_URL --admin env:WTS_DB_URL --service api --env DATABASE_URL --write | tee "$TMP/add1.txt"
grep -q "^wrote " "$TMP/add1.txt" && grep -q "next, once per machine: wts db setup" "$TMP/add1.txt" || fail "write and setup hint"
wts db add mysql --resource hostdb --from env:DEV_DB_URL --admin env:WTS_DB_URL --docker none --name 'apph_{worktree}' --service api --env HOST_DATABASE_URL --write
cat wts.json
node -e '
  const c = JSON.parse(require("fs").readFileSync("wts.json", "utf8"));
  const { db, hostdb } = c.resources;
  if (db.type !== "mysql" || !db.docker || hostdb.docker) throw new Error("db must be docker mode and hostdb host mode");
  if (db.name !== "app_{worktree}") throw new Error("default name");
  if (c.services.api.env.DATABASE_URL !== "{db.url}" || c.services.api.env.HOST_DATABASE_URL !== "{hostdb.url}") throw new Error("env wiring");'
git add wts.json
git -c user.name=ci -c user.email=ci@example.invalid commit -qm "wts.json"
ok "wts.json: db (docker), hostdb (host), env refs only"

step "7n attack: an admin variable naming an existing user setup did not create is refused, user unchanged"
GRANTS_APP=$(asu <<<"SHOW GRANTS FOR 'app'@'%';")
expect_fail "setup with the admin variable naming the source's user" "user app already exists and was not created by wts db setup" \
  env WTS_DB_URL="$DEV_DB_URL" node "$WTS_CLI" db setup --superuser-env WTS_CI_SUPERUSER --no-save-env
[ "$(asu <<<"SHOW GRANTS FOR 'app'@'%';")" = "$GRANTS_APP" ] || fail "user app's grants changed"
my sql DEV_DB_URL <<<"SELECT 1;" >/dev/null || fail "user app's password changed"
[ "$(asu <<<"SELECT COUNT(*) FROM mysql.user WHERE user = 'wts_app';")" = "0" ] || fail "a user was created"
ok "user app unchanged, no user created"

step "wts db setup --print-sql: the plan, nothing run, no password"
wts db setup --print-sql | tee "$TMP/print.txt"
! grep -qF -- "$(my pw WTS_DB_URL)" "$TMP/print.txt" || fail "print-sql printed the password"
[ "$(asu <<<"SELECT COUNT(*) FROM mysql.user WHERE user = 'wts_app';")" = "0" ] || fail "print-sql created a user"

step "wts db setup, first run"
wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env | tee "$TMP/setup1.txt"
grep -q "created user wts_app@'%'" "$TMP/setup1.txt" || fail "first run creates wts_app"
[ "$(grep -c "check as wts_app: cannot drop or alter app: ok" "$TMP/setup1.txt")" = "2" ] || fail "G1 check for both resources"
asu <<<"SHOW GRANTS FOR 'wts_app'@'%'; SELECT ATTRIBUTE FROM information_schema.USER_ATTRIBUTES WHERE USER = 'wts_app';"
echo "the copies' wildcard grant on this server (granted again, a no-op), with any warning the server gives about it:"
asu <<<"GRANT SELECT ON \`app\_%\`.* TO 'wts_app'@'%'; SHOW WARNINGS;"

step "wts db setup, second run: every step unchanged"
wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env | tee "$TMP/setup2.txt"
! grep -Eq '^  (created|granted|aligned|saved|set) ' "$TMP/setup2.txt" || fail "the second run changed something"
[ "$(grep -c '^  unchanged ' "$TMP/setup2.txt")" -ge 8 ] || fail "the second run reports unchanged steps"
ok "second run: only unchanged (plus the ok checks and the warnings)"

step "copies for a worktree whose path carries the quoting payload: docker mode (db) and host mode (hostdb)"
W1="$TMP/wt-表\\'; SELECT 4242 AS injected; --"
git worktree add -q -b w1 "$W1"
cd "$W1"
wts env api --dotenv >/dev/null # creates both copies; the values (with the password) are not printed
DBS=$(asu <<<"SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'app%\\_wt\\_%' ORDER BY 1;" | tr '\n' ' ')
echo "copies: $DBS"
[ "$(wc -w <<<"$DBS")" = "2" ] || fail "two copies"
for db in $DBS; do
  got=$(asu <<<"SELECT HEX(v) FROM \`$db\`._wts_owner WHERE k = 'marker';" | my marker-worktree)
  [ "$got" = "$W1" ] || fail "marker of $db names another worktree: $got"
  [ "$(objects "$db")" = "$SRC_OBJECTS" ] || fail "$db lacks a view, trigger, routine or event: $(objects "$db")"
  asu <<<"SELECT CONCAT_WS(' ', 'definers in $db:', (SELECT GROUP_CONCAT(DISTINCT DEFINER) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = '$db'), (SELECT GROUP_CONCAT(DISTINCT DEFINER) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$db'), (SELECT GROUP_CONCAT(DISTINCT DEFINER) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = '$db'), (SELECT GROUP_CONCAT(DISTINCT DEFINER) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = '$db'));" | tee "$TMP/definers.txt"
  ! grep -Ewq "app@%" "$TMP/definers.txt" || fail "$db has objects defined as app (the DEFINER was not removed)"
done
ok "markers name the worktree byte for byte; views, triggers, routines and events copied, defined as wts_app"
echo "the service gets {db.url} and {hostdb.url}; as wts_app each copy has the source's rows:"
SUMS=$(wts env api -- node "$MY" sum DATABASE_URL HOST_DATABASE_URL)
echo "$SUMS"
SRC=$(my sum DEV_DB_URL | cut -d' ' -f2-)
[ "$(cut -d' ' -f2- <<<"$SUMS" | sort -u)" = "$SRC" ] || fail "a copy differs from the source ($SRC)"
ok "both copies: $SRC"

step "G1 on the real server: wts_app cannot drop or alter the source, nor change its tables or rows"
while IFS= read -r stmt; do
  expect_fail "as wts_app: $stmt" "denied" my sql WTS_DB_URL <<<"$stmt"
done <<'SQL'
DROP DATABASE app;
ALTER DATABASE app CHARACTER SET latin1;
DROP TABLE app.items;
ALTER TABLE app.items ADD COLUMN x INT;
RENAME TABLE app.items TO app.items2;
TRUNCATE TABLE app.items;
CREATE TABLE app.t (x INT);
CREATE TABLE app._wts_owner (k VARCHAR(16), v TEXT);
INSERT INTO app.items VALUES (5000, 'x');
UPDATE app.items SET name = 'x' WHERE id = 1;
DELETE FROM app.items WHERE id = 1;
CREATE VIEW app.v2 AS SELECT 1;
DROP VIEW app.first_items;
CREATE PROCEDURE app.p2() SELECT 1;
DROP PROCEDURE app.count_items;
GRANT SELECT ON app.* TO 'app'@'%';
SQL
WTS_PW=$(my pw WTS_DB_URL)
expect_fail "as wts_app inside the container: DROP DATABASE app" "denied" \
  env MYSQL_PWD="$WTS_PW" docker exec -e MYSQL_PWD "$C" mysql --protocol=TCP -h 127.0.0.1 -u wts_app -e "DROP DATABASE app"

step "what wts_app can still do on the source (known limit: TRIGGER and EVENT are needed to copy them)"
my sql WTS_DB_URL <<<"CREATE TRIGGER app.wts_ci_trg BEFORE UPDATE ON app.items FOR EACH ROW SET NEW.name = NEW.name; DROP TRIGGER app.wts_ci_trg;" || fail "expected: wts_app can create and drop a trigger in app"
ok "wts_app can create and drop a trigger in app (known limit, README Hardening)"
my sql WTS_DB_URL <<<"CREATE EVENT app.wts_ci_ev ON SCHEDULE AT '2030-01-01 00:00:00' DO SELECT 1; DROP EVENT app.wts_ci_ev;" || fail "expected: wts_app can create and drop an event in app"
ok "wts_app can create and drop an event in app (known limit, README Hardening)"

step "7m: a superuser admin is refused at create, nothing recorded or created"
git -C "$FIX" worktree add -q -b w2 "$TMP/w2"
cd "$TMP/w2"
expect_fail "root as the admin role" "role root can drop or alter the source database app .*root has global privileges" \
  env WTS_DB_URL="$WTS_CI_SUPERUSER" node "$WTS_CLI" env api --dotenv
[ "$(copies)" = "2" ] || fail "a copy was created for w2"

step "2f on mysql: with log_bin_trust_function_creators off the restore of the trigger fails; the half copy is dropped, nothing recorded"
asu <<<"SET GLOBAL log_bin_trust_function_creators = OFF;"
expect_fail "create while the server refuses the trigger" "create failed .*1419.*the half copy was dropped" node "$WTS_CLI" env api --dotenv
asu <<<"SET GLOBAL log_bin_trust_function_creators = ON;"
[ "$(copies)" = "2" ] || fail "a half copy is left"
ok "rolled back"

step "a wrong admin password is refused by the server (docker mode), not printed, nothing created"
WRONG="wrong-$RANDOM-pw"
BAD=$(WTS_DB_URL="$WTS_DB_URL" WRONG="$WRONG" node -e 'const u = new URL(process.env.WTS_DB_URL); u.password = process.env.WRONG; process.stdout.write(u.href)')
out=$(WTS_DB_URL="$BAD" node "$WTS_CLI" env api --dotenv 2>&1) && fail "a wrong password must fail" || true
echo "$out" | sed 's/^/    | /'
echo "$out" | grep -q "Access denied for user 'wts_app'" || fail "the server's refusal"
! grep -qF -- "$WRONG" <<<"$out" || fail "the password was printed"
[ "$(copies)" = "2" ] || fail "a copy was created"
ok "refused by the server, password not printed, nothing created"
cd "$FIX"
git worktree remove --force "$TMP/w2"

step "remove: the worktree is gone; wts prune lists and drops nothing; wts prune --yes drops both"
git worktree remove --force "$W1"
wts prune | tee "$TMP/prune1.txt"
[ "$(grep -c '^would drop ' "$TMP/prune1.txt")" = "2" ] || fail "prune lists both copies"
[ "$(copies)" = "2" ] || fail "prune without --yes dropped something"
wts prune --yes | tee "$TMP/prune2.txt"
grep -q "^dropped db" "$TMP/prune2.txt" && grep -q "^dropped hostdb" "$TMP/prune2.txt" && grep -q "marker ok" "$TMP/prune2.txt" || fail "both dropped after the marker check"
[ "$(copies)" = "0" ] || fail "a copy is left"
ok "both copies dropped"

step "the source is unchanged"
AFTER=$(source_sum)
[[ "$AFTER" =~ ^[0-9a-f]{32}$ ]] || fail "source checksum is empty or malformed"
echo "source checksum: $AFTER"
[ "$AFTER" = "$BEFORE" ] || fail "the source changed"
ok "source unchanged; all copies gone"
