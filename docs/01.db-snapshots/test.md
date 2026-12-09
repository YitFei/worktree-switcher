# Test: README "Database snapshots" > "Try it" (9 steps, three engines)

Role: ttk-qa. Run date: 2026-12-09. Built from main at `1a1a7b6` (`npm ci`, `npm run build`, `node dist/src/cli.js`, version 0.2.0).
Owner's OK for throwaway containers: 2026-12-09 (task spec).

## Setup of the run

| item | value |
|---|---|
| Containers (new, throwaway) | `wts-try-pg` (postgres:16, host port 15432), `wts-try-mysql` (mysql:8.4, 13306; server 8.4.13), `wts-try-mssql` (mssql/server:2022-latest, 11433; SQL Server 2022 RTM-CU28-GDR). Ports differ from the README's (5432, 3306, 1433) because 5432 is the owner's InsightHub Postgres. |
| Repo | throwaway git repo under `%TEMP%` with one `api/package.json` (`dev` script on port 5090) and two worktrees. Removed at the end. |
| Secrets | letters-and-digits passwords in a scratch file and shell variables only; `DEV_DB_URL`, `WTS_SUPERUSER` and `WTS_DB_URL` set in the shell of each command; `--no-save-env` on every `wts db setup`. In the excerpts below passwords show as `<app-pw>`, `<su-pw>`, `<wts-pw>` (masked by `sed` on the output). |
| Engines in turn | one container at a time; each engine started from a repo without wts.json so step 4 shows the detection. |

Legend: **pass** = output matched what the README says. **diff** = real output differs from the README text (finding F-n, see the end).

## PostgreSQL 16 — result: pass, findings F1, F2

| # | README says you will see | What I saw |
|---|---|---|
| 1 | server starts | `docker run ... -p 15432:5432 postgres:16`, `pg_isready` = accepting connections. **pass** |
| 2 | role `app` owns database `app` with a table and rows | Exactly the README's `psql -c "CREATE ROLE app ...; CREATE DATABASE app OWNER app;"` failed: `ERROR:  CREATE DATABASE cannot run inside a transaction block`, and the role was rolled back too (`role "app" does not exist` afterwards). With one statement per `-c` it worked; table `items` with 3 rows. **diff (F1)** |
| 3 | `DEV_DB_URL`, `WTS_SUPERUSER` | set in shell (`postgresql://app:<app-pw>@localhost:15432/app`). **pass** |
| 4 | detected services, `found container ... docker mode`, wts.json, `(not written; add --write)`; with `--write`: `wrote ...wts.json`, `next, once per machine: wts db setup` | `api: node in api, port 5090 (from api/package.json)`; JSON with `"docker": "wts-try-pg"`; `note: found container wts-try-pg publishing localhost:15432 (postgres:16): docker mode, nothing to install`; `(not written; add --write)`. With `--write`: `wrote ...\wts.json`, `next, once per machine: wts db setup`. **pass** |
| 5 | statements printed, nothing created | `wts db setup --print-sql`: read-only probes, `CREATE ROLE "wts_app" LOGIN CREATEDB ... PASSWORD E'<SCRAM-SHA-256 verifier, computed by wts>'`, `GRANT pg_read_all_data`, probe; last line `-- (printed only; nothing was run)`; exit 0; role did not exist afterwards (the later setup said `created role`). **pass** |
| 6 | role created and granted, `check as wts_app: cannot drop or alter app: ok`; again: `unchanged` | First run: `created role wts_app (LOGIN CREATEDB; password sent pre-hashed)`, `granted pg_read_all_data to wts_app`, `unchanged WTS_DB_URL (already set)`, `check as wts_app: cannot drop or alter app: ok`, two warnings (app owns app; `pg_hba.conf` trust), `done`. Second run: `unchanged role wts_app ...`, `unchanged pg_read_all_data of wts_app`, check ok, same warnings. Not every line says `unchanged` (tools line, superuser line, check line, warnings, `done`). **diff (F2)** (the changed-line wording only) |
| 7 | `created db (...)`; new database `app_<worktree>` with the source's rows; second worktree gets its own | wt1: `creating db for wts-try-wt1: postgres snapshot app -> app_wts_try_wt1 (docker wts-try-pg)`, `created db (values: name, host, port, user, url)`, `ready api :5090`. wt2 the same, `previous owner: wts-try-wt1`. Server: `app`, `app_wts_try_wt1`, `app_wts_try_wt2`; each has 3 rows. **pass** |
| 8 | a row inserted through `{db.url}` changes only that copy | `wts env api` (wt1): `DATABASE_URL=postgresql://wts_app:<wts-pw>@localhost:15432/app_wts_try_wt1`. Inserted one row as `wts_app` into `app_wts_try_wt1`: rows app=3, wt1=4, wt2=3. **pass** |
| 9 | `wts remove`: `dropped db`; `wts prune` lists, drops nothing; `wts prune --yes` drops | `wts remove` in wt1: `marker ok: wts ...`, `dropped db`, `removed wts-try-wt1 (dropped db)`; databases left: `app`, `app_wts_try_wt2`. wt2 deleted with `git worktree remove --force`: `wts prune` = `would drop db app_wts_try_wt2 ... (worktree no longer exists)` + `nothing was dropped; run wts prune --yes ...`; database still there. `wts prune --yes` = `dropped db`, `pruned`; only `app` left (3 rows). **pass** |

## MySQL 8.4 — result: pass (README steps as written), no new finding

| # | README says you will see | What I saw |
|---|---|---|
| 1 | server starts | `mysql:8.4` (8.4.13) up, `mysqladmin ping` alive. **pass** |
| 2 | user and database `app`, table, rows | README SQL ran as written via `mysql -e`; `items` with 3 rows as `app`. **pass** |
| 3 | env vars | `mysql://app:<app-pw>@localhost:13306/app`; superuser `mysql://root:<su-pw>@localhost:13306/mysql`. **pass** |
| 4 | as PostgreSQL | detected `api`; `found container wts-try-mysql publishing localhost:13306 (mysql:8.4): docker mode`; with `--write` `wrote ...wts.json`, `next, once per machine: wts db setup`. (A first attempt in a repo that already had a wts.json printed `note: wts.json exists: it keeps its mode and services (--mode ignored)` and no detection line; I removed wts.json and redid it, so this run follows the README.) **pass** |
| 5 | statements printed | `--print-sql`: read-only probes, `CREATE USER 'wts_app'@'%' IDENTIFIED BY '<password>' COMMENT 'wts-role:v1:...'`, `GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON app.*`, copy-pattern grant on `app\_%`, `GRANT SHOW_ROUTINE`, probe; `(printed only; nothing was run)`. **pass** |
| 6 | role created and granted, check ok; again `unchanged` | `created user wts_app@'%' (with its wts user marker)`, `granted SELECT, SHOW VIEW, TRIGGER, EVENT on app`, `granted the copies' rights on app\_%`, `granted SHOW_ROUTINE`, `check as wts_app: cannot drop or alter app: ok`, three warnings (app can drop app; TRIGGER/EVENT; binary logging on and `log_bin_trust_function_creators` off). Second run: `unchanged user/read rights/rights on the copies/SHOW_ROUTINE`, check ok. Same wording as F2. **pass** |
| 7 | as PostgreSQL | `db\| mysqldump app \| mysql app_wts_try_wt1 (in container wts-try-mysql)`, `created db`, `ready api :5090`; wt2 likewise; databases `app`, `app_wts_try_wt1`, `app_wts_try_wt2`, 3 rows each. **pass** |
| 8 | only that copy changes | `DATABASE_URL=mysql://wts_app:<wts-pw>@localhost:13306/app_wts_try_wt1`; insert as `wts_app`: app=3, wt1=4, wt2=3. **pass** |
| 9 | remove, prune, prune --yes | `dropped db` / `would drop db app_wts_try_wt2 ...; nothing was dropped` / `dropped db`, `pruned`; databases after: `app` only. **pass** |

## SQL Server 2022 — result: pass, finding F3

| # | README says you will see | What I saw |
|---|---|---|
| 1 | server starts | `mssql/server:2022-latest`, `@@version` = SQL Server 2022 (RTM-CU28-GDR). Took about 2 minutes to accept logins. **pass** |
| 2 | login and database `app`, table, rows | README SQL ran as written with `sqlcmd` from `/opt/mssql-tools18/bin` inside the container; `items` with 3 rows as `app`. The README gives no `sqlcmd` path or flags: with tools18 the call needs `-C` (trust the server certificate) and the full path. **diff (F3, wording)** |
| 3 | env vars | `Server=localhost,11433;Database=app;User Id=app;Password=<app-pw>;TrustServerCertificate=True`; superuser as `sa`. **pass** |
| 4 | as PostgreSQL | detected `api`; `found container wts-try-mssql publishing localhost:11433 (mcr.microsoft.com/mssql/server:2022-latest): docker mode`; `wrote ...wts.json`, `next, once per machine: wts db setup`. **pass** |
| 5 | statements printed | `--print-sql`: probes, `CREATE LOGIN [wts_app] ...`, `CREATE USER`, certificate `wts_clone_v1`, procedures `wts_clone_v1` and `wts_drop_v1`, `GRANT EXECUTE`, probe; `(printed only; nothing was run)`. **pass** |
| 6 | role created and granted, check ok; again `unchanged` | `created login wts_app`, `created procedures master.dbo.wts_clone_v1 and wts_drop_v1, signed by certificate ...`, `granted EXECUTE on wts_clone_v1/wts_drop_v1 to wts_app`, `recorded source app for wts_app`, `check as wts_app: cannot drop or alter app: ok`, one warning (login app owns app). Second run: every change line `unchanged ...`, check ok. **pass** |
| 7 | as PostgreSQL | `db\| EXEC master.dbo.wts_clone_v1 @source = app, @copy = app_wts_try_wt1 (in container wts-try-mssql: BACKUP ..., RESTORE ...)`, `created db`, `ready api :5090`; wt2 likewise; databases `app`, `app_wts_try_wt1`, `app_wts_try_wt2`, 3 rows each. **pass** |
| 8 | only that copy changes | `DATABASE_URL='Server=localhost,11433;Database=app_wts_try_wt1;User Id=wts_app;Password=<wts-pw>;TrustServerCertificate=True'` (quoted, unlike the two other engines); insert as `wts_app`: app=3, wt1=4, wt2=3. **pass** |
| 9 | remove, prune, prune --yes | `dropped db` / `would drop ... nothing was dropped` / `dropped db`, `pruned`; databases after: `app` only; no `wts-clone-*.bak` left in `/var/opt/mssql/data`. **pass** |

## Findings

| id | step | what | action |
|---|---|---|---|
| F1 | PostgreSQL step 2 | The README's `CREATE ROLE ...; CREATE DATABASE ...;` fails when given as one `psql -c` (one transaction): `CREATE DATABASE cannot run inside a transaction block`, and the role is rolled back. | One-line README wording fix in this PR (one statement per `-c`, or interactive psql). |
| F2 | step 6 | "Run it again: every line says `unchanged`" is not true: the tools line, the superuser line, `check as wts_app: ... ok`, the warnings and `done` stay. Only the change lines say `unchanged`. | One-line README wording fix in this PR ("every change line"). |
| F3 | SQL Server step 2 | README says "`sqlcmd` inside the container" with no path or flag. In `mssql/server:2022-latest` it is `/opt/mssql-tools18/bin/sqlcmd` and it needs `-C` (trust the self-signed certificate). | Not changed here: needs a decision on wording (not one line). Proposed: add `/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa` to step 2. |
| O1 | step 8 | `wts env api` prints the copy's full connection string including the restricted role's password. The README says it "shows it"; fine by design, but it appears in terminal logs and agent transcripts. | Observation, no change. |
| O2 | step 8, SQL Server | The `DATABASE_URL` value is single-quoted in `wts env` output; PostgreSQL and MySQL are not. | Observation (quoting for shell safety is probably intended). |
| O3 | step 6 | With `WTS_DB_URL` set in the shell and `--no-save-env`, the line is `unchanged WTS_DB_URL (already set)`, not a "saved" line. This is the README's non-Windows path run on Windows. | Observation. |

## Not tested

- The Windows save-env path (`wts db setup` without `--no-save-env`, saving `WTS_DB_URL` to the user environment): every run used `--no-save-env` and shell-only variables, so nothing was written to the owner's user environment.
- The hidden password prompt for the superuser (`--superuser-env` was always used).
- Proxy mode, `wts watch`, the MCP tools / agent tool calls that also create a copy, `wts init --db` (only `wts db add` was run), `wts restart`.
- `wts remove --delete-worktree`, `--force` (ending connected sessions), `wts prune --forget-refused`, refused copies, a recreated container, `guard: "wts"`, `allowHosts`, host mode (PostgreSQL, MySQL).
- Sources with triggers, functions, routines, views, events or row-level security; large data; copy timeouts.
- MariaDB, MySQL 9.x, PostgreSQL below 14, SQL Server other than 2022.
- Containers named and ported differently from the README (`wts-try-*`, 15432/13306/11433), so the README's default ports were not exercised.
- wts was run as `node dist/src/cli.js` from a build of main, not as an installed `wts` binary.
- No screenshots: this is a CLI feature; the proof is the command output above.

## Cleanup

Three containers removed (`docker ps -a` lists no `wts-try-*`); throwaway repo, its worktrees and the scratch password file removed; wts's own entry for the throwaway repo removed from `~/.wts/repos.json`; nothing listens on port 5090. No existing container, database or role was touched.
