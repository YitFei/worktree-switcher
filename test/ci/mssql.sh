#!/usr/bin/env bash
# CI db job, mssql (slice 13h, design docs/01.db-snapshots/README.md 4b, 6a, 6c, 9a, 13j). Runs wts
# itself, as a person would, against the job's SQL Server service container, docker mode only:
#   seed a source (login app owns database app) -> wts db add mssql (init-first, no wts.json) ->
#   the 7n attacks (setup refuses existing logins it did not create) -> wts db setup twice (the
#   second only unchanged; the source unchanged) -> the signed procedures (7p) -> a copy through
#   wts_clone_v1 for a worktree whose path carries quoting payloads -> the copy keeps the source's
#   owner, wts_app reads, writes and runs DDL there without BACKUP -> the clone and drop procedures
#   called directly -> the review B1/B2 attacks as wts_app (ATTACH, RESTORE of an msdb backup,
#   BACKUP to another path, EXECUTE AS OWNER) and the procedures' refusals -> G1 as the restricted
#   login -> prune lists, --yes drops -> a wrong password is refused -> the source is unchanged.
#   Each check fails the job when it does not hold.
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
grep -q "created login wts_app (its wts login marker in master)" "$TMP/setup1.txt" || fail "first run creates wts_app"
grep -q "recorded source app for wts_app on master.dbo.wts_clone_v1" "$TMP/setup1.txt" || fail "first run records the source on the clone procedure"
grep -q "created procedures master.dbo.wts_clone_v1 and wts_drop_v1" "$TMP/setup1.txt" || fail "first run creates the procedures (7p)"
grep -q "granted EXECUTE on wts_clone_v1 to wts_app" "$TMP/setup1.txt" && grep -q "granted EXECUTE on wts_drop_v1 to wts_app" "$TMP/setup1.txt" || fail "first run grants EXECUTE on both"
grep -q "check as wts_app: cannot drop or alter app: ok" "$TMP/setup1.txt" || fail "G1 check"
grep -q "warning: login app owns app" "$TMP/setup1.txt" || fail "the hardening warning names the owner"

step "wts db setup, second run: every step unchanged"
wts db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env | tee "$TMP/setup2.txt"
! grep -Eq '^  (created|granted|aligned|saved|set|recorded) ' "$TMP/setup2.txt" || fail "the second run changed something"
[ "$(grep -c '^  unchanged ' "$TMP/setup2.txt")" -ge 5 ] && grep -q "unchanged source app of wts_app on master.dbo.wts_clone_v1" "$TMP/setup2.txt" && grep -q "unchanged procedures master.dbo.wts_clone_v1 and wts_drop_v1" "$TMP/setup2.txt" || fail "the second run reports unchanged steps"
ok "second run: only unchanged (plus the ok checks and the hardening warning)"

step "setup changes nothing in the source (7p: no user for wts_app there); this is the baseline"
BEFORE=$(source_sum)
[[ "$BEFORE" =~ ^[0-9a-f]{64}$ ]] || fail "source checksum is empty or malformed"
diff "$TMP/seeded.db" "$TMP/sum.db" || fail "setup changed the source"
[ "$BEFORE" = "$SEEDED" ] || fail "setup changed the source's rows"
echo "source checksum (baseline, same as after the seed): $BEFORE"

step "the login: its marker on its user in master, its source recorded on wts_clone_v1; no server right but CONNECT SQL"
asa master <<<"SELECT CONCAT(e.name COLLATE DATABASE_DEFAULT, '=', CAST(e.value AS nvarchar(200))) FROM sys.extended_properties e JOIN sys.database_principals u ON e.class = 4 AND e.major_id = u.principal_id WHERE u.name = N'wts_app' ORDER BY e.name;
SELECT CONCAT('server rights: ', STRING_AGG(p.permission_name COLLATE DATABASE_DEFAULT, ',')) FROM sys.server_permissions p JOIN sys.server_principals s ON s.principal_id = p.grantee_principal_id WHERE s.name = N'wts_app';
SELECT CONCAT('server roles: ', COUNT(*)) FROM sys.server_role_members m JOIN sys.server_principals s ON s.principal_id = m.member_principal_id WHERE s.name = N'wts_app';" | tee "$TMP/login.txt"
grep -qxF 'wts_role=wts-role:v1:{"role":"wts_app","by":"wts db setup"}' "$TMP/login.txt" || fail "login marker"
asa master <<<"SELECT CONCAT('recorded source: ', CAST(e.value AS nvarchar(200))) FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = OBJECT_ID(N'dbo.wts_clone_v1') AND e.minor_id = 0 AND e.name = N'wts_source:' + CONVERT(nvarchar(200), SUSER_SID(N'wts_app'), 1);" | tee -a "$TMP/login.txt"
grep -qx 'recorded source: app' "$TMP/login.txt" || fail "the source is recorded on wts_clone_v1 for wts_app's SID"
grep -qx 'server rights: CONNECT SQL' "$TMP/login.txt" && grep -qx 'server roles: 0' "$TMP/login.txt" || fail "wts_app has a server right or role beyond CONNECT SQL (no CREATE ANY DATABASE, 7p)"

step "the procedures (7p): both signed, the certificate without a private key, the signer a certificate login with only CONTROL SERVER"
asa master <<<"SELECT CONCAT('signed: clone=', IS_OBJECTSIGNED(N'OBJECT', OBJECT_ID(N'dbo.wts_clone_v1'), N'certificate', c.thumbprint), ' drop=', IS_OBJECTSIGNED(N'OBJECT', OBJECT_ID(N'dbo.wts_drop_v1'), N'certificate', c.thumbprint), ' key=', c.pvt_key_encryption_type) FROM sys.certificates c WHERE c.name = N'wts_clone_v1';
SELECT CONCAT('signer: ', type_desc COLLATE DATABASE_DEFAULT, ' rights=', (SELECT STRING_AGG(p.permission_name COLLATE DATABASE_DEFAULT, ',') WITHIN GROUP (ORDER BY p.permission_name) FROM sys.server_permissions p WHERE p.grantee_principal_id = s.principal_id), ' roles=', (SELECT COUNT(*) FROM sys.server_role_members m WHERE m.member_principal_id = s.principal_id)) FROM sys.server_principals s WHERE name = N'wts_clone_v1_signer';
SELECT CONCAT('sign with the certificate (as sa): ', COALESCE(CONVERT(varchar(20), SIGNBYCERT(CERT_ID(N'wts_clone_v1'), N'x'), 1), 'NULL'));
SELECT CONCAT('execute grants: ', STRING_AGG(CONCAT(OBJECT_NAME(p.major_id), ':', u.name) COLLATE DATABASE_DEFAULT, ',') WITHIN GROUP (ORDER BY OBJECT_NAME(p.major_id))) FROM sys.database_permissions p JOIN sys.database_principals u ON u.principal_id = p.grantee_principal_id WHERE p.major_id IN (OBJECT_ID(N'dbo.wts_clone_v1'), OBJECT_ID(N'dbo.wts_drop_v1'));" | tee "$TMP/procs.txt"
grep -qx "signed: clone=1 drop=1 key=NA" "$TMP/procs.txt" || fail "both procedures are signed and the private key is removed"
grep -Eqx "signer: CERTIFICATE_MAPPED_LOGIN rights=(CONNECT SQL,)?CONTROL SERVER roles=0" "$TMP/procs.txt" || fail "the signer is a certificate login with only CONTROL SERVER"
[ "$(asa master <<<"SELECT CONCAT('owner login: disabled=', is_disabled, ' roles=', (SELECT COUNT(*) FROM sys.server_role_members m WHERE m.member_principal_id = s.principal_id), ' rights=', (SELECT STRING_AGG(p.permission_name COLLATE DATABASE_DEFAULT, ',') FROM sys.server_permissions p WHERE p.grantee_principal_id = s.principal_id)) FROM sys.server_principals s WHERE name = N'wts_clone_v1_owner';")" = "owner login: disabled=1 roles=0 rights=CONNECT SQL" ] || fail "the copies' owner login is disabled, in no role, with only CONNECT SQL"
grep -qx "sign with the certificate (as sa): NULL" "$TMP/procs.txt" || fail "nothing can be signed with the certificate, not even by sa"
grep -qx "execute grants: wts_clone_v1:wts_app,wts_drop_v1:wts_app" "$TMP/procs.txt" || fail "EXECUTE on both, to wts_app only"
ok "signed, no private key, signer holds only CONTROL SERVER; EXECUTE only for wts_app"

step "a copy for a worktree whose path carries quoting payloads (' ]] \$(SQLCMDUSER) -- non-ASCII)"
W1="$TMP/wt-表'; \$(SQLCMDUSER) ]] GO --x"
git worktree add -q -b w1 "$W1"
cd "$W1"
wts env api --dotenv 2>&1 >/dev/null | tee "$TMP/create.txt" # creates the copy; values (with the password) are not printed
grep -Eq "EXEC master\.dbo\.wts_clone_v1 @source = app, @copy = app_wt_[a-z0-9_]+ " "$TMP/create.txt" || fail "the clone procedure ran"
COPY=$(asa master <<<"SELECT name FROM sys.databases WHERE name LIKE N'app[_]wt[_]%';")
echo "copy: $COPY"
[ "$(wc -w <<<"$COPY")" = "1" ] || fail "one copy"

step "the clone's BACKUP and RESTORE: COPY_ONLY to a wts-named file, the copy's own files, the .bak deleted"
asa master <<<"SELECT TOP 1 CONCAT('backupset: ', database_name COLLATE DATABASE_DEFAULT, ' copy_only=', is_copy_only, ' to ', m.physical_device_name COLLATE DATABASE_DEFAULT) FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id WHERE b.database_name = N'app' ORDER BY b.backup_finish_date DESC;" | tee "$TMP/bset.txt"
grep -Eq "copy_only=1 to /var/opt/mssql/data/wts-clone-$COPY-[0-9a-f-]{36}\.bak$" "$TMP/bset.txt" || fail "a COPY_ONLY backup of app to the clone's own file name"
asa master <<<"SELECT CONCAT('file: ', type_desc COLLATE DATABASE_DEFAULT, ' ', physical_name COLLATE DATABASE_DEFAULT) FROM sys.master_files WHERE database_id = DB_ID(N'$COPY') ORDER BY file_id;" | tee "$TMP/files.txt"
grep -qx "file: ROWS /var/opt/mssql/data/$COPY.mdf" "$TMP/files.txt" && grep -qx "file: LOG /var/opt/mssql/data/${COPY}_2.ldf" "$TMP/files.txt" || fail "the copy's own files"
! docker exec "$C" sh -c 'ls /var/opt/mssql/data/' | grep -q 'wts-clone' || fail "the backup file was left in the container"
ok "COPY_ONLY backup, MOVE to the copy's own files, backup file deleted"

step "who owns the copy (7p, review B3): the disabled login wts_clone_v1_owner (sys.databases and dbo), never the source's owner; wts_app is a user with read, write and DDL, never dbo, db_owner or BACKUP"
asa master <<<"SELECT CONCAT('sys.databases owner: ', SUSER_SNAME(owner_sid)) FROM sys.databases WHERE name = N'$COPY';
SELECT CONCAT('dbo in the copy maps to: ', COALESCE(SUSER_SNAME(sid), '(no login)')) FROM [$COPY].sys.database_principals WHERE name = N'dbo';
SELECT CONCAT('roles of wts_app in the copy: ', STRING_AGG(r.name COLLATE DATABASE_DEFAULT, ',') WITHIN GROUP (ORDER BY r.name)) FROM [$COPY].sys.database_role_members m JOIN [$COPY].sys.database_principals u ON u.principal_id = m.member_principal_id JOIN [$COPY].sys.database_principals r ON r.principal_id = m.role_principal_id WHERE u.name = N'wts_app';
SELECT CONCAT('dbo in the source maps to: ', SUSER_SNAME(sid)) FROM app.sys.database_principals WHERE name = N'dbo';" | tee "$TMP/owner.txt"
ms sql WTS_MS_DB_URL "$COPY" <<<"SELECT 'as wts_app in the copy: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar(2)) + ' control=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS varchar(2)) + ' backup=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'BACKUP DATABASE') AS varchar(2)) + ' impersonate dbo=' + CAST(HAS_PERMS_BY_NAME('dbo', 'USER', 'IMPERSONATE') AS varchar(2));" | tee -a "$TMP/owner.txt"
grep -qx "sys.databases owner: wts_clone_v1_owner" "$TMP/owner.txt" || fail "sys.databases names the copies' owner login"
grep -qx "dbo in the copy maps to: wts_clone_v1_owner" "$TMP/owner.txt" || fail "dbo of the copy is the copies' owner login, not the source's owner (B3)"
grep -qx "roles of wts_app in the copy: db_datareader,db_datawriter,db_ddladmin" "$TMP/owner.txt" || fail "wts_app's roles in the copy"
grep -qx "dbo in the source maps to: app" "$TMP/owner.txt" || fail "the source's dbo is still login app"
grep -q "user=wts_app db_owner=0 control=0 backup=0 impersonate dbo=0" "$TMP/owner.txt" || fail "wts_app is not dbo, db_owner, and cannot BACKUP its copy"
ms sql WTS_MS_DB_URL "$COPY" <<<"CREATE TABLE dbo.ci_ddl (id int PRIMARY KEY); INSERT dbo.ci_ddl VALUES (1); EXEC (N'CREATE VIEW dbo.ci_v AS SELECT id FROM dbo.ci_ddl'); DROP VIEW dbo.ci_v; DROP TABLE dbo.ci_ddl; UPDATE dbo.items SET name = name WHERE id = 1;" || fail "wts_app can run DDL and writes in its copy (migrations)"
ok "the copy is owned like the source; wts_app reads, writes and runs DDL there, and holds no BACKUP right"

step "the marker names the worktree byte for byte; the service gets {db.url} and reads the source's rows as wts_app"
got=$(asa master <<<"SELECT CAST(value AS nvarchar(4000)) FROM [$COPY].sys.extended_properties WHERE class = 0 AND name = N'wts_owner';" | ms marker-worktree)
[ "$got" = "$W1" ] || fail "marker names another worktree: $got"
asa master <<<"SELECT CAST(value AS nvarchar(4000)) FROM [$COPY].sys.extended_properties WHERE class = 0 AND name = N'wts_clone';" | tee "$TMP/clone.txt"
SID=$(asa master <<<"SELECT CONVERT(varchar(200), SUSER_SID(N'wts_app'), 1);")
grep -qx "wts-clone:v1:$SID:app" "$TMP/clone.txt" || fail "the clone record names wts_app's SID and the source"
SUMS=$(wts env api -- node "$MS" sum DATABASE_URL)
echo "$SUMS"
SRC=$(ms sum MS_DEV_DB_URL | cut -d' ' -f2-)
[ "$(cut -d' ' -f2- <<<"$SUMS")" = "$SRC" ] || fail "the copy differs from the source ($SRC)"
ok "marker and clone record ok; copy rows: $SRC"

step "the clone and drop procedures called directly: the clone names its backup file (the caller removes it), the drop checks the marker"
ms sql WTS_MS_DB_URL master <<<"EXEC [master].[dbo].[wts_clone_v1] @source = N'app', @copy = N'app_ci_direct', @marker = N'ci-m';" | tee "$TMP/direct.txt"
DBAK=$(grep -Eo '/var/opt/mssql/data/wts-clone-app_ci_direct-[0-9a-f-]{36}\.bak' "$TMP/direct.txt" | head -1)
[ -n "$DBAK" ] || fail "the clone procedure names its backup file"
docker exec "$C" test -e "$DBAK" || fail "the named backup file exists until the caller removes it"; docker exec "$C" rm -f -- "$DBAK"
expect_fail "drop app_ci_direct with another marker" "the marker of the database changed after it was checked; nothing was dropped" ms sql WTS_MS_DB_URL master <<<"EXEC [master].[dbo].[wts_drop_v1] @db = N'app_ci_direct', @marker = N'ci-x', @force = 0;"
ms sql WTS_MS_DB_URL master <<<"EXEC [master].[dbo].[wts_drop_v1] @db = N'app_ci_direct', @marker = N'ci-m', @force = 0;"
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.databases WHERE name = N'app_ci_direct';")" = "0" ] || fail "the drop procedure dropped the copy"
ok "clone, mark and drop through the procedures"

step "the reviewer's attacks (B1, B2) as wts_app: ATTACH, RESTORE of a backup listed in msdb, BACKUP to another path, each refused"
asa master <<SQL
BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH COPY_ONLY, INIT, FORMAT;
CREATE DATABASE [ci_victim];
CREATE DATABASE [ci_orphan];
SQL
asa master <<<"ALTER DATABASE [ci_victim] SET OFFLINE WITH ROLLBACK IMMEDIATE; EXEC sys.sp_detach_db @dbname = N'ci_orphan';"
VICTIMS="/var/opt/mssql/data/ci-msdb.bak /var/opt/mssql/data/ci_victim.mdf /var/opt/mssql/data/ci_orphan.mdf"
# shellcheck disable=SC2086
docker exec "$C" sha256sum $VICTIMS | tee "$TMP/victims.before"
as_app() { ms sql WTS_MS_DB_URL "$1"; } # T-SQL on stdin, as wts_app, in database $1
DENIED="permission|not able to access|does not exist|Cannot|cannot|not have|denied"
clone() { as_app master <<<"EXEC [master].[dbo].[wts_clone_v1] @source = N'$1', @copy = N'$2', @marker = N'ci-m';"; }
drop() { as_app master <<<"EXEC [master].[dbo].[wts_drop_v1] @db = N'$1', @marker = N'$2', @force = 0;"; }
expect_fail "B1: CREATE DATABASE ... FOR ATTACH of an offline database's file" "$DENIED" as_app master <<<"CREATE DATABASE [ci_attach] ON (FILENAME = N'/var/opt/mssql/data/ci_orphan.mdf') FOR ATTACH;"
expect_fail "B1: RESTORE of a backup listed in msdb (made by sa)" "$DENIED" as_app master <<<"RESTORE DATABASE [ci_stolen] FROM DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH MOVE N'app' TO N'/var/opt/mssql/data/ci_stolen.mdf', MOVE N'app_log' TO N'/var/opt/mssql/data/ci_stolen.ldf';"
expect_fail "B1: plain CREATE DATABASE" "$DENIED" as_app master <<<"CREATE DATABASE [ci_new];"
expect_fail "B2: BACKUP of the source over another file" "$DENIED" as_app master <<<"BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH INIT, FORMAT;"
expect_fail "B2: BACKUP of its copy over another file" "$DENIED" as_app "$COPY" <<<"BACKUP DATABASE [$COPY] TO DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH INIT, FORMAT;"
expect_fail "B2: BACKUP LOG of its copy over an offline database's file" "$DENIED" as_app "$COPY" <<<"BACKUP LOG [$COPY] TO DISK = N'/var/opt/mssql/data/ci_victim.mdf' WITH INIT, FORMAT;"
expect_fail "B2: EXECUTE AS USER = dbo in its copy" "$DENIED" as_app "$COPY" <<<"EXECUTE AS USER = N'dbo'; BACKUP DATABASE [$COPY] TO DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH INIT, FORMAT;"
# The DDL right in the copy: a module WITH EXECUTE AS OWNER runs as dbo of the copy. Recorded, judged at the end.
EAO=0
out=$(as_app "$COPY" 2>&1 <<<"EXEC (N'CREATE PROCEDURE dbo.ci_eao WITH EXECUTE AS OWNER AS BACKUP DATABASE [$COPY] TO DISK = N''/var/opt/mssql/data/ci-msdb.bak'' WITH INIT, FORMAT;'); EXEC dbo.ci_eao;") || EAO=$?
echo "$out" | sed 's/^/    | /'
if [ "$EAO" -eq 0 ]; then EAO_RESULT="NOT refused: a procedure WITH EXECUTE AS OWNER in its copy ran BACKUP as dbo"; else EAO_RESULT="refused (exit $EAO)"; fi
echo "B2 via EXECUTE AS OWNER in its copy: $EAO_RESULT"
asa "$COPY" <<<"IF OBJECT_ID(N'dbo.ci_eao') IS NOT NULL DROP PROCEDURE dbo.ci_eao;"
SRCX=0
out=$(as_app master 2>&1 <<<"DECLARE @n sysname = N'wts_source:' + CONVERT(nvarchar(200), SUSER_SID(), 1); EXEC sys.sp_updateextendedproperty @name = @n, @value = N'msdb', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'PROCEDURE', @level1name = N'wts_clone_v1';") || SRCX=$?
echo "$out" | sed 's/^/    | /'
if [ "$SRCX" -eq 0 ]; then SRCX_RESULT="NOT refused: wts_app changed its own recorded source"; else SRCX_RESULT="refused (exit $SRCX)"; fi
echo "wts_app changes its own recorded source: $SRCX_RESULT"
asa master <<<"SELECT CONCAT('recorded source: ', CAST(e.value AS nvarchar(200))) FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = OBJECT_ID(N'dbo.wts_clone_v1') AND e.minor_id = 0 AND e.name = N'wts_source:' + CONVERT(nvarchar(200), SUSER_SID(N'wts_app'), 1);" | tee "$TMP/src2.txt"
grep -qx "recorded source: app" "$TMP/src2.txt" || SRCX_RESULT="$SRCX_RESULT; the recorded source is now $(cat "$TMP/src2.txt")"

step "review B3: cross-database ownership chaining. With the old ownership (the source's owner as the copy's dbo) a procedure wts_app writes in its copy changes the source; with wts_clone_v1_owner it cannot; with chaining on, clone and setup refuse"
as_app "$COPY" <<<"EXEC (N'CREATE PROCEDURE dbo.ci_chain AS UPDATE app.dbo.items SET name = N''hacked'' WHERE id = 1;');"
asa master <<<"EXEC sys.sp_configure N'cross db ownership chaining', 1; RECONFIGURE;"
asa app <<<"GRANT CONNECT TO [guest];"
row1() { asa app <<<"SELECT name FROM dbo.items WHERE id = 1;"; }
# The old code's ownership, set by sa for this demonstration only.
asa master <<<"ALTER AUTHORIZATION ON DATABASE::[$COPY] TO [app];"
as_app "$COPY" <<<"EXEC dbo.ci_chain;" || fail "B3 demonstration: the chained update did not run under the old ownership"
[ "$(row1)" = "hacked" ] || fail "B3 demonstration: the source row did not change under the old ownership"
echo "old ownership (source's owner as the copy's dbo), chaining on: the source row became: $(row1)"
asa app <<<"UPDATE dbo.items SET name = N'item 1' WHERE id = 1;"
asa master <<<"ALTER AUTHORIZATION ON DATABASE::[$COPY] TO [wts_clone_v1_owner];"
expect_fail "B3: the same procedure with wts_clone_v1_owner as the copy's dbo, chaining on" "$DENIED" as_app "$COPY" <<<"EXEC dbo.ci_chain;"
[ "$(row1)" = "item 1" ] || fail "B3: the source row changed"
expect_fail "B3: clone with the server option on" "refused: cross-database ownership chaining is on" clone app ci_chain_copy
expect_fail "B3: wts db setup with the server option on" "cross-database ownership chaining is on .*turn it off" bash -c 'cd "$1" && node "$2" db setup --superuser-env WTS_CI_MS_SUPERUSER --no-save-env' _ "$FIX" "$WTS_CLI"
asa master <<<"EXEC sys.sp_configure N'cross db ownership chaining', 0; RECONFIGURE; ALTER DATABASE [app] SET DB_CHAINING ON;"
expect_fail "B3: clone with DB_CHAINING on the source" "refused: cross-database ownership chaining is on" clone app ci_chain_copy
asa master <<<"ALTER DATABASE [app] SET DB_CHAINING OFF;"
asa app <<<"REVOKE CONNECT FROM [guest];"
asa "$COPY" <<<"DROP PROCEDURE dbo.ci_chain;"
[ "$(asa master <<<"SELECT CONCAT(CAST(value_in_use AS int), '|', (SELECT is_db_chaining_on FROM sys.databases WHERE name = N'app'), '|', (SELECT COUNT(*) FROM sys.databases WHERE name = N'ci_chain_copy')) FROM sys.configurations WHERE name = N'cross db ownership chaining';")" = "0|0|0" ] || fail "chaining left on, or a copy was made"
ok "B3: reproduced with the old ownership, closed by the owner login and by the refusals; chaining off again"

step "the procedures refuse: another source, a system database, a taken or odd name, a source or foreign database to drop"
asa master <<SQL
RESTORE DATABASE [ci_other] FROM DISK = N'/var/opt/mssql/data/ci-msdb.bak' WITH MOVE N'app' TO N'/var/opt/mssql/data/ci_other.mdf', MOVE N'app_log' TO N'/var/opt/mssql/data/ci_other.ldf', RECOVERY;
SQL
asa ci_other <<<"EXEC sys.sp_addextendedproperty @name = N'wts_owner', @value = N'ci-m'; EXEC sys.sp_addextendedproperty @name = N'wts_clone', @value = N'wts-clone:v1:0x01:app';"
expect_fail "clone msdb" "refused: not the source wts db setup recorded for this login" clone msdb ci_x
expect_fail "clone ci_other (not the recorded source)" "refused: not the source wts db setup recorded for this login" clone ci_other ci_x
expect_fail "clone into a taken name (the offline ci_victim)" "refused: the copy name is taken" clone app ci_victim
expect_fail "clone into master" "refused: the copy name is taken" clone app master
expect_fail "clone with a name that is not plain" "refused: not plain database names" clone app "x]; DROP DATABASE [app]; --"
expect_fail "clone whose files collide with a detached database's (RESTORE never overwrites)" "already exists|cannot be overwritten|3156|1834|5170|in use|RESTORE DATABASE is terminating" clone app ci_orphan
docker exec "$C" sh -c 'ls /var/opt/mssql/data/' | grep -Eq '^wts-clone-ci_orphan-[0-9a-f-]{36}\.bak$' || fail "a failed RESTORE leaves the named backup file for the caller to remove"; docker exec "$C" sh -c 'rm -f /var/opt/mssql/data/wts-clone-ci_orphan-*.bak'
expect_fail "drop the source app" "refused: it is a source database" drop app ci-m
expect_fail "drop master" "refused: not an online user database" drop master ci-m
expect_fail "drop ci_other (restored by sa, a clone record of another login)" "refused: not a copy wts made for this login" drop ci_other ci-m
expect_fail "drop the copy with another marker" "the marker of the database changed after it was checked; nothing was dropped" drop "$COPY" ci-m
expect_fail "drop a name that is not plain" "refused: not a plain database name" drop "app]; --" ci-m
for q in "DROP DATABASE [ci_other];" "DROP DATABASE [$COPY];" "ALTER DATABASE [app] SET READ_ONLY;" "ALTER AUTHORIZATION ON DATABASE::[ci_other] TO [wts_app];" \
  "EXEC (N'ALTER PROCEDURE [dbo].[wts_clone_v1] @source nvarchar(256), @copy nvarchar(256), @marker nvarchar(4000) AS SELECT 1');" "ADD SIGNATURE TO [dbo].[wts_clone_v1] BY CERTIFICATE [wts_clone_v1];" \
  "ALTER CERTIFICATE [wts_clone_v1] WITH PRIVATE KEY (DECRYPTION BY PASSWORD = N'x');" "EXECUTE AS LOGIN = N'wts_clone_v1_signer';" "GRANT EXECUTE ON [dbo].[wts_drop_v1] TO [guest];"; do
  expect_fail "as wts_app: $q" "$DENIED" as_app master <<<"$q"
done
ms sql WTS_MS_DB_URL master <<<"SELECT CONCAT('sign as wts_app: ', COALESCE(CONVERT(varchar(20), SIGNBYCERT(CERT_ID(N'wts_clone_v1'), N'x'), 1), 'NULL'));" | tee "$TMP/sign.txt"
grep -qx "sign as wts_app: NULL" "$TMP/sign.txt" || fail "wts_app cannot sign with the certificate"
# shellcheck disable=SC2086
docker exec "$C" sha256sum $VICTIMS | tee "$TMP/victims.after"
diff "$TMP/victims.before" "$TMP/victims.after" || fail "a file another database owns was overwritten"
! docker exec "$C" sh -c 'ls /var/opt/mssql/data/' | grep -Eq 'wts-clone|ci_stolen|ci_attach|ci_x' || fail "a refused attempt left a file"
asa master <<<"SELECT CONCAT_WS('|', name COLLATE DATABASE_DEFAULT, SUSER_SNAME(owner_sid) COLLATE DATABASE_DEFAULT, state_desc COLLATE DATABASE_DEFAULT) FROM sys.databases WHERE name IN (N'app', N'ci_other', N'ci_victim', N'$COPY') OR name LIKE N'ci[_]%' ORDER BY name;" | tee "$TMP/others.txt"
grep -qx "app|app|ONLINE" "$TMP/others.txt" && grep -qx "ci_other|sa|ONLINE" "$TMP/others.txt" && grep -qx "ci_victim|sa|OFFLINE" "$TMP/others.txt" && grep -qx "$COPY|wts_clone_v1_owner|ONLINE" "$TMP/others.txt" || fail "a database changed"
[ "$(wc -l <"$TMP/others.txt")" = "4" ] || fail "a refused attempt created a database"
asa master <<<"DROP DATABASE [ci_other]; ALTER DATABASE [ci_victim] SET ONLINE; DROP DATABASE [ci_victim];"
docker exec "$C" rm -f /var/opt/mssql/data/ci-msdb.bak /var/opt/mssql/data/ci_orphan.mdf /var/opt/mssql/data/ci_orphan_log.ldf
ok "every refusal holds; no file or database changed; sa removed its test databases and files"

step "G1 on the real server: wts_app cannot drop or alter the source, nor take it over"
for q in "DROP DATABASE [app];" "ALTER DATABASE [app] MODIFY NAME = [app_x];" "ALTER DATABASE [app] SET READ_ONLY;" "ALTER AUTHORIZATION ON DATABASE::[app] TO [wts_app];" \
  "EXEC [app].sys.sp_addextendedproperty @name = N'wts_owner', @value = N'forged';" "ALTER LOGIN [app] WITH PASSWORD = N'Taken-Over-1x';" "EXECUTE AS LOGIN = N'app';"; do
  expect_fail "as wts_app: $q" "$DENIED" ms sql WTS_MS_DB_URL master <<<"$q"
done
[ "$(asa master <<<"SELECT CONCAT_WS('|', name COLLATE DATABASE_DEFAULT, SUSER_SNAME(owner_sid) COLLATE DATABASE_DEFAULT, is_read_only) FROM sys.databases WHERE name = N'app';")" = "app|app|0" ] || fail "app changed"

step "remove: the worktree is gone; wts prune lists and drops nothing; wts prune --yes drops the copy (through wts_drop_v1)"
cd "$FIX"
git worktree remove --force "$W1"
wts prune | tee "$TMP/prune1.txt"
[ "$(grep -c '^would drop ' "$TMP/prune1.txt")" = "1" ] || fail "prune lists the copy"
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.databases WHERE name = N'$COPY';")" = "1" ] || fail "prune without --yes dropped something"
wts prune --yes | tee "$TMP/prune2.txt"
grep -q "^dropped db" "$TMP/prune2.txt" && grep -q "marker ok" "$TMP/prune2.txt" || fail "dropped after the marker check"
[ "$(asa master <<<"SELECT CAST(COUNT(*) AS varchar(5)) FROM sys.databases WHERE name = N'$COPY';")" = "0" ] || fail "the copy is left"
ok "copy dropped"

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

step "decision 7p: the attacks recorded above"
echo "B2 via EXECUTE AS OWNER in its copy: $EAO_RESULT"
echo "wts_app changes its own recorded source: $SRCX_RESULT"
[[ "$EAO_RESULT" == refused* ]] || fail "B2 via EXECUTE AS OWNER: $EAO_RESULT"
[[ "$SRCX_RESULT" == refused* ]] || fail "the recorded source: $SRCX_RESULT"
ok "both refused"
