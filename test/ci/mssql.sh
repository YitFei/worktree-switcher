#!/usr/bin/env bash
# CI db job, mssql (slice 13h, design docs/01.db-snapshots/README.md 4b, 6a, 6c, 9a, 13j). Runs wts
# itself, as a person would, against the job's SQL Server service container, docker mode only:
#   seed a source (login app owns database app) -> wts db add mssql (init-first, no wts.json) ->
#   the 7n attacks (setup refuses existing logins it did not create) -> wts db setup twice ->
#   a copy by BACKUP/RESTORE for a worktree whose path carries quoting payloads -> who owns the
#   copy -> G1 as the restricted login -> prune lists, --yes drops -> a wrong password is refused
#   -> the source is unchanged. Each check fails the job when it does not hold.
# Needs (env): WTS_CI_MS_SUPERUSER, MS_DEV_DB_URL, WTS_MS_DB_URL, WTS_TEST_MS_CONTAINER. Connection
# strings are read by name; no password is put on a command line or printed.
set -euo pipefail
shopt -s inherit_errexit

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
WTS_CLI="$ROOT/dist/src/cli.js"
MS="$HERE/ms.mjs"
C="$WTS_TEST_MS_CONTAINER"
TMP="${RUNNER_TEMP:-$(mktemp -d)}/wts-ci-ms"
rm -rf "$TMP" && mkdir -p "$TMP"

wts() { node "$WTS_CLI" "$@"; }
ms() { node "$MS" "$@"; }
asa() { ms sql WTS_CI_MS_SUPERUSER "$1"; } # T-SQL on stdin, as sa, in database $1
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
# source_sum: everything about the source a copy or a drop could change: rows, objects, users, the
# database's owner, options and extended properties. Each part is checked on its own (review m1 of 13f).
source_sum() {
  local part="$TMP/sum"
  ms sum MS_DEV_DB_URL >"$part.rows" || fail "source_sum: reading the rows failed"
  grep -Eq '^app [1-9][0-9]* [0-9a-f]{64}$' "$part.rows" || fail "source_sum: no rows read"
  # CONCAT_WS converts each value; COLLATE avoids Msg 451 between catalog columns of different collations.
  asa master >"$part.db" <<<"SELECT CONCAT_WS('|', name COLLATE DATABASE_DEFAULT, SUSER_SNAME(owner_sid) COLLATE DATABASE_DEFAULT, state_desc COLLATE DATABASE_DEFAULT, user_access_desc COLLATE DATABASE_DEFAULT, recovery_model_desc COLLATE DATABASE_DEFAULT, is_read_only, collation_name COLLATE DATABASE_DEFAULT) FROM sys.databases WHERE name = N'app';
SELECT CONCAT_WS('|', 'prop', name COLLATE DATABASE_DEFAULT, CAST(value AS nvarchar(4000)) COLLATE DATABASE_DEFAULT) FROM app.sys.extended_properties WHERE class = 0 ORDER BY name;
SELECT CONCAT_WS('|', 'obj', o.name COLLATE DATABASE_DEFAULT, o.type COLLATE DATABASE_DEFAULT, CONVERT(varchar(30), o.modify_date, 126)) FROM app.sys.objects o WHERE o.is_ms_shipped = 0 ORDER BY o.name;
SELECT CONCAT_WS('|', 'user', p.name COLLATE DATABASE_DEFAULT, p.type COLLATE DATABASE_DEFAULT, CONVERT(varchar(200), p.sid, 1)) FROM app.sys.database_principals p ORDER BY p.name;" ||
    { cat "$part.db" >&2; fail "source_sum: reading the database failed"; }
  grep -q '^app|app|ONLINE|MULTI_USER|' "$part.db" || fail "source_sum: the database row was not read"
  grep -q '^obj|items|U |' "$part.db" || fail "source_sum: the items table was not read"
  cat "$part.rows" "$part.db" | sha256sum | cut -d' ' -f1
}

step "server and tools"
asa master <<<"SELECT @@VERSION;"
docker exec "$C" ls /opt/mssql-tools18/bin/

step "seed the source: login app owns database app (1000 rows, a view, a CHECK with a function)"
APP_PW=$(ms pw MS_DEV_DB_URL)
asa master <<SQL
CREATE LOGIN [app] WITH PASSWORD = N'$APP_PW', CHECK_POLICY = OFF;
CREATE DATABASE [app];
ALTER AUTHORIZATION ON DATABASE::[app] TO [app];
SQL
unset APP_PW
ms sql MS_DEV_DB_URL app <<'SQL'
EXEC (N'CREATE FUNCTION dbo.positive(@n int) RETURNS bit AS BEGIN RETURN CASE WHEN @n > 0 THEN 1 ELSE 0 END END');
CREATE TABLE dbo.items (id int PRIMARY KEY CHECK (dbo.positive(id) = 1), name nvarchar(100) NOT NULL);
WITH n AS (SELECT TOP (1000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
INSERT dbo.items SELECT i, N'item ' + CAST(i AS nvarchar(10)) FROM n;
EXEC (N'CREATE VIEW dbo.first_items AS SELECT * FROM dbo.items WHERE id <= 10');
SQL
ms sum MS_DEV_DB_URL
bash "$HERE/mssql-explore.sh" # TEMPORARY
SEEDED=$(source_sum)
[[ "$SEEDED" =~ ^[0-9a-f]{64}$ ]] || fail "source checksum is empty or malformed"
cp "$TMP/sum.db" "$TMP/seeded.db"
echo "source checksum after the seed: $SEEDED"

step "fixture repo with one dev server and no wts.json"
FIX="$TMP/fixture"
mkdir -p "$FIX/api"
echo '{ "name": "api", "scripts": { "dev": "node server.js --port 5000" } }' >"$FIX/api/package.json"
echo 'require("http").createServer((q, s) => s.end("ok")).listen(5000);' >"$FIX/api/server.js"
git -C "$FIX" init -q -b main
git -C "$FIX" -c user.name=ci -c user.email=ci@example.invalid add -A
git -C "$FIX" -c user.name=ci -c user.email=ci@example.invalid commit -qm fixture
cd "$FIX"

step "wts db add mssql --mode run (init-first path): proposal, then --write"
out=$(wts db add mssql --mode run --from env:MS_DEV_DB_URL --admin env:WTS_MS_DB_URL --service api --env DATABASE_URL)
echo "$out"
echo "$out" | grep -q "(not written; add --write)" || fail "the proposal must say it was not written"
echo "$out" | grep -Eq "found container .* publishing localhost:1433 .*docker mode" || fail "the service container must be found (docker mode)"
[ ! -e wts.json ] || fail "wts.json written without --write"
wts db add mssql --mode run --from env:MS_DEV_DB_URL --admin env:WTS_MS_DB_URL --service api --env DATABASE_URL --write | tee "$TMP/add1.txt"
grep -q "next, once per machine: wts db setup" "$TMP/add1.txt" || fail "setup hint"
cat wts.json
node -e '
  const c = JSON.parse(require("fs").readFileSync("wts.json", "utf8"));
  const db = c.resources.db;
  if (db.type !== "mssql" || !db.docker || db.from !== "env:MS_DEV_DB_URL" || db.admin !== "env:WTS_MS_DB_URL") throw new Error("resource");
  if (c.services.api.env.DATABASE_URL !== "{db.url}") throw new Error("env wiring");'
git add wts.json
git -c user.name=ci -c user.email=ci@example.invalid commit -qm "wts.json"
ok "wts.json: db (mssql, docker), env refs only"

step "host mode is refused for mssql in this version"
cp wts.json "$TMP/wts.json.bak"
node -e 'const f="wts.json",c=JSON.parse(require("fs").readFileSync(f,"utf8"));delete c.resources.db.docker;require("fs").writeFileSync(f,JSON.stringify(c,null,2))'
expect_fail "setup in host mode" "host mode is not supported by this version of wts" wts db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env
cp "$TMP/wts.json.bak" wts.json

LOGINS_Q="SELECT COUNT(*) FROM sys.server_principals WHERE name LIKE N'wts%';"
step "decision 7n: the admin variable naming an existing login that setup did not create is refused, nothing changed"
expect_fail "admin variable naming the source owner (login app)" "login app already exists and was not created by wts db setup" \
  env WTS_MS_DB_URL="$MS_DEV_DB_URL" node "$WTS_CLI" db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env
asa master <<<"CREATE LOGIN [wts_taken] WITH PASSWORD = N'Taken-Only-1x', CHECK_POLICY = OFF;"
TAKEN=$(WTS_MS_DB_URL="$WTS_MS_DB_URL" node -e 'process.stdout.write(process.env.WTS_MS_DB_URL.replace(/User Id=[^;]*/i, "User Id=wts_taken"))')
expect_fail "admin variable naming an unmarked login wts_taken" "login wts_taken already exists and was not created by wts db setup" \
  env WTS_MS_DB_URL="$TAKEN" node "$WTS_CLI" db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env
unset TAKEN
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.server_permissions p JOIN sys.server_principals s ON s.principal_id = p.grantee_principal_id WHERE s.name IN (N'app', N'wts_taken') AND p.permission_name = N'CREATE ANY DATABASE';")" = "0" ] || fail "a right was granted"
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.database_principals WHERE name IN (N'app', N'wts_taken');")" = "0" ] || fail "a user was created in master"
[ "$(asa master <<<"$LOGINS_Q")" = "1" ] || fail "a login was created"
ok "logins app and wts_taken unchanged, nothing created"

step "wts db setup, first run"
wts db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env | tee "$TMP/setup1.txt"
grep -q "created login wts_app" "$TMP/setup1.txt" || fail "first run creates wts_app"
grep -q "check as wts_app: cannot drop or alter app: ok" "$TMP/setup1.txt" || fail "G1 check"
grep -q "warning: login app owns app" "$TMP/setup1.txt" || fail "the hardening warning names the owner"

step "wts db setup, second run: every step unchanged"
wts db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env | tee "$TMP/setup2.txt"
! grep -Eq '^  (created|granted|aligned|saved|set) ' "$TMP/setup2.txt" || fail "the second run changed something"
[ "$(grep -c '^  unchanged ' "$TMP/setup2.txt")" -ge 5 ] || fail "the second run reports unchanged steps"
ok "second run: only unchanged (plus the ok checks and the hardening warning)"

step "setup's only change to the source: the user wts_app (for db_backupoperator); then the baseline for the rest"
BEFORE=$(source_sum)
[[ "$BEFORE" =~ ^[0-9a-f]{64}$ ]] || fail "source checksum is empty or malformed"
diff "$TMP/seeded.db" "$TMP/sum.db" | tee "$TMP/setup.diff" || true
[ "$(grep -c '^[<>]' "$TMP/setup.diff")" = "1" ] && grep -Eq '^> user\|wts_app\|S\|0x[0-9A-F]+$' "$TMP/setup.diff" || fail "setup changed more in the source than adding user wts_app"
asa app <<<"SELECT CONCAT('roles of wts_app in app: ', STRING_AGG(r.name, ',')) FROM sys.database_role_members m JOIN sys.database_principals u ON u.principal_id = m.member_principal_id JOIN sys.database_principals r ON r.principal_id = m.role_principal_id WHERE u.name = N'wts_app';" | tee "$TMP/roles.txt"
grep -qx "roles of wts_app in app: db_backupoperator" "$TMP/roles.txt" || fail "wts_app has only db_backupoperator in app"
echo "source checksum (baseline): $BEFORE"

step "the login marker: on the user wts_app in master, and setup's login has only its own rights"
asa master <<<"SELECT CAST(e.value AS nvarchar(200)) FROM sys.extended_properties e JOIN sys.database_principals u ON e.class = 4 AND e.major_id = u.principal_id WHERE u.name = N'wts_app' AND e.name = N'wts_role';" | tee "$TMP/marker.txt"
grep -qF 'wts-role:v1:{"role":"wts_app","by":"wts db setup"}' "$TMP/marker.txt" || fail "login marker"

# BLOCKED (PR #12, escalated 2026-12-09, owner decision pending): a non-sysadmin restoring login
# gets no rights on its copy (dbo keeps the source owner's SID), so the marker write after RESTORE
# fails and the copy is left for a person. Until the decision, this block asserts that behaviour:
# create fails safely (nothing dropped, the copy recorded "refused"), so any change shows here.
step "a copy for a worktree whose path carries quoting payloads (' ]] \$(SQLCMDUSER) -- non-ASCII): BACKUP and RESTORE work, the marker write is refused (known blocker)"
W1="$TMP/wt-表'; \$(SQLCMDUSER) ]] GO --x"
git worktree add -q -b w1 "$W1"
cd "$W1"
code=0
wts env api --dotenv >/dev/null 2>"$TMP/create.txt" || code=$?
cat "$TMP/create.txt"
[ "$code" -ne 0 ] || fail "the create was expected to fail at the marker (known blocker); it passed: update this script and the PR"
grep -Eq "BACKUP DATABASE app WITH COPY_ONLY to /var/opt/mssql/data/wts-snapshot-app_wt_[a-z0-9_]+\.bak" "$TMP/create.txt" || fail "BACKUP to the server's own backup directory"
grep -Eq "RESTORE DATABASE app_wt_[a-z0-9_]+ WITH MOVE \(2 files to /var/opt/mssql/data, /var/opt/mssql/data\)" "$TMP/create.txt" || fail "RESTORE WITH MOVE"
grep -q "Msg 1088" "$TMP/create.txt" || fail "the marker write is refused by the server (Msg 1088)"
grep -q "the half copy could not be dropped (no wts marker in it)" "$TMP/create.txt" || fail "rollback refused: no marker, never dropped"
COPY=$(asa master <<<"SELECT name FROM sys.databases WHERE name LIKE N'app[_]wt[_]%';")
echo "copy: $COPY"
[ "$(wc -w <<<"$COPY")" = "1" ] || fail "one copy, kept for a person"

step "BACKUP/RESTORE paths: COPY_ONLY in msdb, the copy's files next to the server's, the .bak deleted"
asa master <<<"SELECT TOP 1 CONCAT('backupset: ', database_name COLLATE DATABASE_DEFAULT, ' copy_only=', is_copy_only, ' to ', m.physical_device_name COLLATE DATABASE_DEFAULT) FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id WHERE b.database_name = N'app' ORDER BY b.backup_finish_date DESC;" | tee "$TMP/bset.txt"
grep -Eq "copy_only=1 to /var/opt/mssql/data/wts-snapshot-$COPY\.bak" "$TMP/bset.txt" || fail "a COPY_ONLY backup of app"
asa master <<<"SELECT CONCAT('file: ', type_desc COLLATE DATABASE_DEFAULT, ' ', physical_name COLLATE DATABASE_DEFAULT) FROM sys.master_files WHERE database_id = DB_ID(N'$COPY') ORDER BY file_id;" | tee "$TMP/files.txt"
grep -qx "file: ROWS /var/opt/mssql/data/$COPY.mdf" "$TMP/files.txt" && grep -Eqx "file: LOG /var/opt/mssql/data/${COPY}_2\.ldf" "$TMP/files.txt" || fail "the copy's own files"
! docker exec "$C" sh -c 'ls /var/opt/mssql/data/' | grep -q 'wts-snapshot' || fail "the backup file was left in the container"
ok "COPY_ONLY backup, MOVE to the copy's own files, backup file deleted"

step "who owns the restored copy (design 6a, a known unknown): sys.databases names wts_app, but dbo is the source owner's login and wts_app has no right in it"
asa master <<<"SELECT CONCAT('sys.databases owner: ', SUSER_SNAME(owner_sid)) FROM sys.databases WHERE name = N'$COPY';
SELECT CONCAT('dbo in the copy maps to: ', COALESCE(SUSER_SNAME(sid), '(no login)')) FROM [$COPY].sys.database_principals WHERE name = N'dbo';" | tee "$TMP/owner.txt"
ms sql WTS_MS_DB_URL "$COPY" <<<"SELECT 'as wts_app in the copy: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar(2)) + ' control=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS varchar(2));" | tee -a "$TMP/owner.txt"
grep -qx "sys.databases owner: wts_app" "$TMP/owner.txt" || fail "sys.databases names the restoring login"
grep -qx "dbo in the copy maps to: app" "$TMP/owner.txt" || fail "dbo keeps the source owner"
grep -q "user=wts_app db_owner=0 control=0" "$TMP/owner.txt" || fail "the blocker changed: wts_app now has rights in its copy; update this script and the PR"
ok "proven: the restoring login owns the copy only by name; dbo stays login app (the blocker of PR #12)"

step "G1 on the real server: wts_app cannot drop or alter the source, nor take it over"
for q in "DROP DATABASE [app];" "ALTER DATABASE [app] MODIFY NAME = [app_x];" "ALTER DATABASE [app] SET READ_ONLY;" "ALTER AUTHORIZATION ON DATABASE::[app] TO [wts_app];" \
  "EXEC [app].sys.sp_addextendedproperty @name = N'wts_owner', @value = N'forged';" "ALTER LOGIN [app] WITH PASSWORD = N'Taken-Over-1x';" "EXECUTE AS LOGIN = N'app';"; do
  expect_fail "as wts_app: $q" "permission|not able to access|does not exist|Cannot|cannot" ms sql WTS_MS_DB_URL master <<<"$q"
done
[ "$(asa master <<<"SELECT CONCAT_WS('|', name COLLATE DATABASE_DEFAULT, SUSER_SNAME(owner_sid) COLLATE DATABASE_DEFAULT, is_read_only) FROM sys.databases WHERE name = N'app';")" = "app|app|0" ] || fail "app changed"

step "remove: the worktree is gone; the refused copy is listed for a person and never dropped by wts"
cd "$FIX"
git worktree remove --force "$W1"
wts prune | tee "$TMP/prune1.txt"
grep -q "^refused db $COPY " "$TMP/prune1.txt" || fail "prune lists the refused copy for a person"
expect_fail "wts prune --yes keeps the refused copy" "kept for a person, never dropped by wts" wts prune --yes
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.databases WHERE name = N'$COPY';")" = "1" ] || fail "wts dropped a refused copy"
echo "a person drops it by hand (sa), then wts forgets the record:"
asa master <<<"DROP DATABASE [$COPY];"
wts prune --forget-refused | tee "$TMP/forget.txt"
grep -q "forgot 1 refused record" "$TMP/forget.txt" || fail "forget the refused record"
ok "refused copy kept until a person dropped it; record forgotten"

step "a wrong admin password is refused by the server, not printed, nothing created"
git worktree add -q -b w2 "$TMP/w2"
cd "$TMP/w2"
WRONG="Wrong-$RANDOM-pw"
BAD=$(WTS_MS_DB_URL="$WTS_MS_DB_URL" WRONG="$WRONG" node -e 'process.stdout.write(process.env.WTS_MS_DB_URL.replace(/Password=[^;]*/i, "Password=" + process.env.WRONG))')
out=$(WTS_MS_DB_URL="$BAD" node "$WTS_CLI" env api --dotenv 2>&1) && fail "a wrong password must fail" || true
echo "$out" | sed 's/^/    | /'
echo "$out" | grep -q "Login failed for user 'wts_app'" || fail "the server's refusal"
! grep -qF -- "$WRONG" <<<"$out" || fail "the password was printed"
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.databases WHERE name LIKE N'app[_]w2';")" = "0" ] || fail "a copy was created"
ok "refused by the server, password not printed, nothing created"
cd "$FIX"
git worktree remove --force "$TMP/w2"

step "the source is unchanged"
AFTER=$(source_sum)
[[ "$AFTER" =~ ^[0-9a-f]{64}$ ]] || fail "source checksum is empty or malformed"
echo "source checksum: $AFTER"
[ "$AFTER" = "$BEFORE" ] || fail "the source changed"
ok "source unchanged; all copies gone"
