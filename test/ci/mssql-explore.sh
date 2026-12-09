#!/usr/bin/env bash
# TEMPORARY (13h): facts about RESTORE ownership on the CI server. Removed before review.
set -uo pipefail
C="$WTS_TEST_MS_CONTAINER"
SA_PW=$(node -e 'process.stdout.write(/Password=([^;]*)/i.exec(process.env.WTS_CI_MS_SUPERUSER)[1])')
run() { # user password db  (sql on stdin)
  SQLCMDPASSWORD="$2" docker exec -i -e SQLCMDPASSWORD "$C" /opt/mssql-tools18/bin/sqlcmd -S tcp:127.0.0.1,1433 -U "$1" -d "$3" -C -x -h -1 -W -i /dev/stdin 2>&1 | sed "s/^/  [$1@$3] /"
}
P=Expl-only-Pw-1
run sa "$SA_PW" master <<SQL
CREATE LOGIN [x1] WITH PASSWORD = N'$P', CHECK_POLICY = OFF; GRANT CREATE ANY DATABASE TO [x1];
CREATE LOGIN [x2] WITH PASSWORD = N'$P', CHECK_POLICY = OFF; GRANT CREATE ANY DATABASE TO [x2];
CREATE LOGIN [x3] WITH PASSWORD = N'$P', CHECK_POLICY = OFF; GRANT CREATE ANY DATABASE TO [x3];
CREATE LOGIN [xb] WITH PASSWORD = N'$P', CHECK_POLICY = OFF;
GRANT IMPERSONATE ON LOGIN::[xb] TO [x3];
USE [app]; CREATE USER [x1] FOR LOGIN [x1]; ALTER ROLE [db_backupoperator] ADD MEMBER [x1];
CREATE USER [xb] FOR LOGIN [xb]; ALTER ROLE [db_backupoperator] ADD MEMBER [xb];
SQL
echo "== x1 (user in app, db_backupoperator) backs up and restores c1"
run x1 $P master <<'SQL'
BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/e1.bak' WITH COPY_ONLY, INIT, FORMAT;
RESTORE DATABASE [c1] FROM DISK = N'/var/opt/mssql/data/e1.bak' WITH MOVE N'app' TO N'/var/opt/mssql/data/c1.mdf', MOVE N'app_log' TO N'/var/opt/mssql/data/c1_log.ldf';
SELECT 'owner=' + SUSER_SNAME(owner_sid) FROM sys.databases WHERE name = N'c1';
SQL
run x1 $P c1 <<'SQL'
SELECT 'x1 in c1: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar) + ' control=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS varchar) + ' alter=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER') AS varchar) + ' takeown=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'TAKE OWNERSHIP') AS varchar);
SELECT 'perms: ' + STRING_AGG(permission_name, ',') FROM sys.fn_my_permissions(NULL, 'DATABASE');
SQL
echo "-- x1: ALTER AUTHORIZATION to itself"
run x1 $P master <<<"ALTER AUTHORIZATION ON DATABASE::[c1] TO [x1];"
run x1 $P c1 <<<"SELECT 'after: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar);"
echo "-- x1: DROP USER x1 in c1 from master context, then ALTER AUTHORIZATION"
run x1 $P master <<<"EXEC (N'USE [c1]; DROP USER [x1];'); ALTER AUTHORIZATION ON DATABASE::[c1] TO [x1];"
run x1 $P c1 <<<"SELECT 'after drop user: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar);"
echo "-- x1: drop c1"
run x1 $P master <<<"DROP DATABASE [c1]; SELECT 'dropped c1';"
echo "== sa backs up; x2 (no user in app) restores c2"
run sa "$SA_PW" master <<<"BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/e2.bak' WITH COPY_ONLY, INIT, FORMAT;"
run x2 $P master <<'SQL'
RESTORE DATABASE [c2] FROM DISK = N'/var/opt/mssql/data/e2.bak' WITH MOVE N'app' TO N'/var/opt/mssql/data/c2.mdf', MOVE N'app_log' TO N'/var/opt/mssql/data/c2_log.ldf';
SELECT 'owner=' + SUSER_SNAME(owner_sid) FROM sys.databases WHERE name = N'c2';
SQL
run x2 $P c2 <<<"SELECT 'x2 in c2: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar) + ' control=' + CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS varchar);"
run x2 $P master <<<"ALTER AUTHORIZATION ON DATABASE::[c2] TO [x2]; SELECT 'x2 alter auth ok';"
run x2 $P c2 <<<"SELECT 'x2 after: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar); EXEC sys.sp_addextendedproperty @name = N'wts_owner', @value = N'm'; SELECT 'x2 marker ok';"
run x2 $P master <<<"DROP DATABASE [c2]; SELECT 'x2 dropped c2';"
echo "== x3 (no user in app) impersonates xb (user in app, db_backupoperator) for BACKUP, restores c3 as itself"
run x3 $P master <<'SQL'
EXECUTE AS LOGIN = N'xb';
BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/e3.bak' WITH COPY_ONLY, INIT, FORMAT;
REVERT;
SELECT 'x3 back as ' + SUSER_SNAME();
RESTORE DATABASE [c3] FROM DISK = N'/var/opt/mssql/data/e3.bak' WITH MOVE N'app' TO N'/var/opt/mssql/data/c3.mdf', MOVE N'app_log' TO N'/var/opt/mssql/data/c3_log.ldf';
SELECT 'owner=' + SUSER_SNAME(owner_sid) FROM sys.databases WHERE name = N'c3';
SQL
run x3 $P c3 <<<"SELECT 'x3 in c3: user=' + USER_NAME() + ' db_owner=' + CAST(IS_MEMBER('db_owner') AS varchar);"
echo "== x2 CREATE DATABASE c4: user in it"
run x2 $P master <<<"CREATE DATABASE [c4];"
run x2 $P c4 <<<"SELECT 'x2 in c4: user=' + USER_NAME();"
echo "== cleanup"
run sa "$SA_PW" master <<'SQL'
DECLARE @s nvarchar(max) = N''; SELECT @s += N'DROP DATABASE [' + name + N'];' FROM sys.databases WHERE name IN (N'c1', N'c2', N'c3', N'c4'); EXEC (@s);
USE [app]; DROP USER [x1]; DROP USER [xb]; USE [master];
DROP LOGIN [x1]; DROP LOGIN [x2]; DROP LOGIN [x3]; DROP LOGIN [xb];
SQL
docker exec "$C" sh -c 'rm -f /var/opt/mssql/data/e*.bak'
