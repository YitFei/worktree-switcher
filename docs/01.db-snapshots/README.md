# wts Database Snapshots

**Status: approved (owner, 2026-12-08)**

Design only, nothing built. Written against [`b116f9f`](https://github.com/YitFei/worktree-switcher/tree/b116f9f) of `main` (2026-12-07); line links below point at that commit. Decisions 7a-7e were approved on 2026-12-07; revision 2 added `wts db add` and `wts db setup`; revision 3 made `wts init` the one entry point (7f-7l, 8a-8c). Where it stands and what to build next: [handoff.md](handoff.md).

Labels: **verified** (with its source), **inferred** (and on what), **unknown**.

**Most serious risk: dropping the wrong database.** Drop safety rests on three layers, strongest first: (1) the database server (wts uses a role that has no right to drop or alter the source); (2) wts code, with a test for every refusal; (3) an agent hook, proposed outside this repo. Rules in docs or prompts are not counted as a layer. Section 6 lists every guard, which layer enforces it, how an agent could still get around it, and what closes that gap.

## 0. What you will see

**0a. Once per repo: `wts init --db` writes wts.json with the database**

```
$ wts init --mode run --db postgres --from env:DEV_DB_URL --service api --env DATABASE_URL
api: dotnet in backend, port 5000 (from backend/Properties/launchSettings.json)
web: vite in frontend, port 5173 (from frontend/vite.config.ts)
found container dev-postgres publishing localhost:5432 (postgres:16): docker mode, nothing to install
{ ... "resources": { "db": { "type": "postgres", "from": "env:DEV_DB_URL", "name": "app_{worktree}",
                             "admin": "env:WTS_DB_URL", "docker": "dev-postgres" } },
  "services": { "api": { ..., "env": { "DATABASE_URL": "{db.url}" } }, ... } }
(not written; add --write)
$ wts init --mode run --db postgres --from env:DEV_DB_URL --service api --env DATABASE_URL --write
wrote wts.json
next, once per machine: wts db setup
```

A repo that already has wts.json: `wts db add postgres --from env:DEV_DB_URL --service api --env DATABASE_URL --write`. It is the same code and adds only the database. On a repo without wts.json, `wts db add` runs the init proposal first and needs `--mode`, exactly as init does.

**0b. Once per machine: `wts db setup` (safe to run again)**

```
$ wts db setup
db: postgres, source app on localhost:5432, docker dev-postgres
superuser for this run only, not stored. user [postgres]:
password: ********
  tools: pg_dump, pg_restore, psql 16.4 inside dev-postgres: ok
  created role wts_app (LOGIN CREATEDB; password sent pre-hashed)
  granted pg_read_all_data to wts_app
  saved WTS_DB_URL to your user environment (value not shown)
  check as wts_app: cannot drop or alter app (server: not owner): ok
  warning: role app owns app, so anything holding DEV_DB_URL can drop it outside wts (README "Hardening")
done. A second run prints "unchanged" for every line.
```

**0c. First start of worktree `feat-login`**

```
$ wts switch
creating db for feat-login: postgres snapshot app -> app_feat_login (docker dev-postgres)
  db| checks: localhost allowed; pg_dump 17.2 in dev-postgres; role wts_snap cannot drop app
  db| CREATE DATABASE app_feat_login; wts marker written
  db| pg_dump app | pg_restore app_feat_login (one transaction) 41 MB in 12.4 s
created db (values: name, host, port, user, url, dotnet)
starting api :5000 ...
```

**0d. `wts remove feat-login`**

```
stopping api :5000 (pid 1234)
dropping db of feat-login: app_feat_login (postgres, docker dev-postgres)
  db| marker ok: wts 3f2a9c, worktree C:\src\app\feat-login, source app
dropped db
removed feat-login (dropped db)
```

**0e. `wts prune` lists, drops nothing without `--yes`**

```
would drop db app_old_ui (postgres, localhost:5432) of C:\src\app\old-ui (worktree no longer exists)
refused db app_tmp of C:\src\app\tmp: no wts marker in it (needs a person)
nothing was dropped; run `wts prune --yes` to drop the 1 listed above
```

**0f. Refusals, each a test**

```
refusing to drop app of C:\src\app\x: it is the source database (resources.db.from)
refusing to drop app_feat of C:\src\app\feat: its wts marker names another worktree (C:\src\app2\feat)
resources.db: WTS_DB_URL is not set. Run `wts db setup` once on this machine (it creates the restricted role and saves WTS_DB_URL)
wts db setup: wts.json has no database resource. Run `wts init --db postgres|mssql|mysql ...` first (or `wts db add ...` when wts.json already exists)
resources.db: role app can drop or alter the source database app (it owns it). wts creates and restores copies only as a role that cannot, because the source's own functions run as that role while copying: run `wts db setup`
resources.db: database app_feat_login already exists and wts did not create it; wts never takes over a database it finds by name
```

## 1-5. Overview: setup, lifecycle, adapters, guard layers

### 1. One time: init, then setup

- **1a.** `wts init --db <type>` (once per repo; `wts db add <type>` is the same function, with or without an existing wts.json) writes the typed resource and a service's env wiring. The candidate file goes through the same `parseConfig` as load time.
- **1b.** Fields: `type`, `from` (`env:NAME` only), `name` (must contain `{worktree}`), `admin` (`env:NAME`), `docker`, ... No `type` = today's command resource.
- **1c.** `wts db setup` (once per machine): takes a superuser connection for this run only, from an env var or a prompt, and never stores it.
- **1d.** Creates or aligns the restricted role and its grants (G1), and saves that role's connection to the user env var named in `admin`. The value is never shown.
- **1e.** Checks the tools (docker mode: inside the container, nothing on the host), then runs the G1 probe as the restricted role and reports. Running it twice changes nothing.
- **1f.** Values for env templates: `{db.name}` `{db.host}` `{db.port}` `{db.user}` `{db.url}` `{db.dotnet}` (url and dotnet computed when rendered, never stored).

### 2. Create: before the worktree's services first start

- **2a.** Checks, nothing changed yet (a guard step): env vars set (else: "run `wts db setup`"); host on the allow-list; tools present and new enough; source reachable; **server probe: the admin role cannot drop the source** (the same function setup uses); name is not the source, not a system database, and does not exist yet.
- **2b.** Write-ahead record in `.git/wts/resources.json`: phase `creating`, server, names, no secrets.
- **2c.** Create the database and write the **ownership marker** into it (wts id, worktree path, database, source). mssql: after restore.
- **2d.** Snapshot the running source and restore: pg_dump to pg_restore, BACKUP to RESTORE, mysqldump to mysql.
- **2e.** Read the marker back; record phase `ready`; values go to the service env.
- **2f.** Any failure after 2b: the guarded drop path (3b-3d) removes the half copy; if it cannot, the record is marked for `wts prune`.

### 3. Drop: `wts remove` / `wts prune --yes`

- **3a.** The name comes only from the record wts wrote at 2b-2e. Never from the template, never from listing the server.
- **3b.** Hard refusals (a guard step): name = source; system database; name lacks the worktree part; host not allowed; docker not local.
- **3c.** Marker check right before the drop (a guard step): present, and wts id, worktree, database and source all equal the record.
- **3d.** `DROP DATABASE` as the admin role. The server itself refuses the source (layer 1).
- **3e.** Forget the record. On failure the record is kept for `wts prune`; a refusal is listed for a person, never retried as a drop.
- **3f.** `prune` lists first, drops only with `--yes`; `remove` touches only its own worktree's records.

### 4. Adapters

| | postgres (4a) | mssql (4b) | mysql (4c) |
|---|---|---|---|
| Tools | pg_dump, pg_restore, psql | sqlcmd (host, or `/opt/mssql-tools18/bin/sqlcmd` in the container) | mysqldump, mysql |
| Snapshot | `pg_dump -Fc --no-owner --no-privileges` piped to `pg_restore --single-transaction` | `BACKUP ... WITH COPY_ONLY` then `RESTORE ... WITH MOVE` (never `REPLACE`); paths are the server's own | `mysqldump --single-transaction --routines --triggers --events --no-tablespaces` piped to `mysql` |
| Marker | `COMMENT ON DATABASE` (only the owner can set it) | database extended property `wts_owner` | table `_wts_owner` in the new database (no database comment option is known for MySQL, see 9c) |
| Password | `PGPASSWORD` in the child env only | `SQLCMDPASSWORD` in the child env only | temporary option file (`--defaults-file`, first, so no other option file is read), mode 0600, deleted after (13g) |
| Role | CREATEDB + `pg_read_all_data`, not owner of the source | CONNECT SQL and EXECUTE on the two signed procedures `wts_clone_v1`, `wts_drop_v1` (7p); no right in the source | `SELECT, SHOW VIEW, TRIGGER, EVENT` on the source, global `SHOW_ROUTINE`; every database right but GRANT OPTION on a name prefix like ``wt\_%`` (13g) |

### 5. The three layers

- **5a. Layer 1, the database server.** The admin role has no right to drop or alter the source; it owns only the copies. `wts db setup` creates it that way (1d). wts checks it before it creates anything (2a), and CI proves the server's refusal.
- **5b. Layer 2, wts code + tests.** Record-only drops, marker check, hard refusals, allow-list, `prune --yes`. Each refusal has a test that fails if the guard is removed.
- **5c. Layer 3, an agent hook.** A PreToolUse hook blocks direct drop commands outside wts and asks before `wts prune --yes`. Proposal only; the hook belongs in a separate agent-guards repo (7e), not in wts.

## 6. Never drop the wrong database: each guard, its layer, its gaps

Each guard: what it stops, who enforces it, how each database type does it, the test that says no, how an agent could get around it, and what closes that gap. G1 is the only guard that holds even when wts's own records are edited. G1 does **not** hold against an agent that has other credentials (see G1 bypass).

### 6a. G1. The wts role cannot drop or alter the source (and can only mark its own copies)

- **Layer:** 1, the server. The role and grants below are what `wts db setup` creates (8b); nobody types this SQL by hand. With `guard: "server"` (approved default) wts refuses to create anything while the admin role could drop the source (2a probe, the same probe setup runs at the end).
- **postgres:** Role `wts_snap`: `LOGIN CREATEDB`, granted `pg_read_all_data` (plus `BYPASSRLS` if the source uses row-level security, since that role "does not bypass row-level security", [docs](https://www.postgresql.org/docs/current/predefined-roles.html)), not superuser, not a member of the source owner's role. `DROP DATABASE` "can only be executed by the database owner" ([docs](https://www.postgresql.org/docs/current/sql-dropdatabase.html)); only the owner or a superuser can change settings or rename ([docs](https://www.postgresql.org/docs/current/sql-alterdatabase.html)). *Verified.* Copies are created by `wts_snap`, so it owns them and may drop them. Probe: `rolsuper OR pg_has_role(current_user, datdba, 'MEMBER')` for the source. *Inferred: membership grants owner rights; CI proves it.*
- **mssql:** Login `wts_snap` (7p): only `CONNECT SQL`, its user in master with EXECUTE on `master.dbo.wts_clone_v1` and `master.dbo.wts_drop_v1`, and no user in the source. It cannot CREATE, RESTORE, ATTACH or BACKUP a database itself (no `CREATE ANY DATABASE`, no `db_backupoperator`; *verified in CI*, the review B1/B2 attacks are refused). DROP needs CONTROL, ALTER ANY DATABASE, dbcreator or db_owner of that database ([docs](https://learn.microsoft.com/en-us/sql/t-sql/statements/drop-database-transact-sql)); it has none on the source or on its copies. Copies are made and dropped only by the two certificate-signed procedures (decision 7p). In a copy the login is a user with db_datareader, db_datawriter, db_ddladmin and EXECUTE, REFERENCES, VIEW DEFINITION, never dbo or db_owner (a dbo could BACKUP the copy over any file the server can write, review B2); the copy is owned by the disabled login `wts_clone_v1_owner`, never the source's owner (review B3).
- **mysql:** Account `wts_snap`: `SELECT, SHOW VIEW, TRIGGER, EVENT` on the source (what mysqldump needs with `--single-transaction --no-tablespaces`, [man page](https://github.com/mysql/mysql-server/blob/8.4/man/mysqldump.1), *verified*), and `ALL` on a prefix pattern such as ``wt\_%``.*, so the name template must start with that prefix. The source has no DROP grant. **Verified in CI on 8.0.46 and 8.4.13 (13g, see 9c):** the wildcard grant works on both; mysqldump also needs the global `SHOW_ROUTINE` (read-only) for `--routines`, and without it leaves the routines out *silently* (so create compares the object counts of source and copy and fails on a gap); the user cannot DROP or ALTER the source database, nor DROP, ALTER, RENAME, TRUNCATE or CREATE tables, views or routines there, nor INSERT, UPDATE or DELETE rows, nor GRANT. **Known limit (owner's decision, option A, 2026-12-09):** `TRIGGER` and `EVENT` let it create and drop triggers and events in the source; CI proves that too. The G1 probe is deny by default: it passes only when the user's own grant rows (`information_schema` USER/SCHEMA/TABLE/COLUMN_PRIVILEGES, which list dynamic privileges too) give no global right but USAGE and SHOW_ROUTINE, no role (APPLICABLE_ROLES, mandatory_roles), no grant option, and on the source (through any pattern that covers it) only that read set.
- **Test:** CI, per type: connected as `wts_snap`, `DROP DATABASE <source>` must fail with a permission error, and the probe must report "cannot drop". Unit: a probe answer "can drop" stops create before 2b.
- **Bypass:** An agent does not need wts. It can use (a) the app's own credentials from `DEV_DB_URL` when that role owns the source; (b) `docker exec <pg> psql -U postgres`: the postgres image "sets up trust authentication locally", so no password is needed inside the container ([image docs](https://github.com/docker-library/docs/blob/master/postgres/content.md), *verified*); (c) root or SA passwords in the container's environment (`MYSQL_ROOT_PASSWORD`, [image docs](https://github.com/docker-library/docs/blob/master/mysql/content.md)), readable with `docker inspect` (*inferred*).
- **Closes it:** Only the environment can close it, not wts: the source is owned by a role whose password no agent environment holds (the app's role gets table rights but does not own the database); containers start with `POSTGRES_INITDB_ARGS="--auth-local=scram-sha-256 --auth-host=scram-sha-256"` (documented knob, [image docs](https://github.com/docker-library/docs/blob/master/postgres/content.md)); and agents get no Docker access. Anyone with Docker access is root in the containers (*inferred*), so the last line is a backup of the source. The README gets one "Hardening" section for this (slice 13i). Part of it is a project decision (7d).

### 6b. G2. wts drops only what it created and recorded itself

- **Layer:** 2, wts code.
- **How:** The drop path takes the database name only from the `resources.json` record written at 2b-2e. It never renders it again from the template and never lists the server. Create refuses a name that already exists, so wts never takes over a database it found. Binky does take one over: it creates only when the name is missing ([adapters.py:235-241](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/adapters.py#L235-L241), [builtin_adapters.py:294-297](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L294-L297)). Same for all three types.
- **Test:** "create refuses an existing name and records nothing"; "remove of a worktree without a record drops nothing"; "prune never lists databases that are only on the server".
- **Bypass:** An agent writes a record for the source into `.git/wts/resources.json`.
- **Closes it:** G3: a record alone is not enough. G1: the server refuses anyway. Layer 3 also blocks agent edits of that file.

### 6c. G3. Ownership marker inside the new database, checked right before the drop

- **Layer:** 2, wts code. Layer 1 makes it unforgeable on the source: only the owner can write the marker, and the wts role does not own the source.
- **Content:** `wts-owner:v1:{"wts":"<id>","worktree":"<abs path>","database":"app_feat","source":"app","created":"..."}`. `<id>` is a random id kept in a new `.git/wts/id`, one per repo store ([state.ts:26-33](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/state.ts#L26-L33)). A second clone of the same repo has another id. The check passes only when all four fields equal the record and the drop target.
- **postgres:** `COMMENT ON DATABASE`. For most objects only the owner can set the comment ([docs](https://www.postgresql.org/docs/current/sql-comment.html)). Database comments "are stored globally", readable from any database in the cluster (same page, *verified*), so wts reads the marker from the maintenance connection (with `shobj_description`, *inferred*) right before the `DROP`. Not copied by pg_dump without `--create` (*inferred*). Chosen over a table so the app's migration tools see no extra object (7b).
- **mssql:** Database-level extended property: "if all object types and names are null, the property belongs to the current database itself". Only db_owner can add one to the database ([docs](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-addextendedproperty-transact-sql), *verified*). The check and the drop run in one T-SQL batch: `IF <marker matches> BEGIN ALTER DATABASE ... SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ... END ELSE THROW`. The batch form is Microsoft's own example ([docs](https://learn.microsoft.com/en-us/sql/t-sql/statements/drop-database-transact-sql)). A backup of a wts copy carries the property, so after RESTORE wts always overwrites it.
- **mysql:** Table `_wts_owner(k, v)` in the new database, written right after `CREATE DATABASE` and before the restore. The dump skips it with `--ignore-table`. `wts_snap` has no CREATE on the source, so it cannot forge one there. Risk: a schema-diff tool may see an extra table (*inferred*).
- **Test:** Unit with a fake dialect: marker missing / other wts id / other worktree / database field differs (a marker copied from another database) / source differs. Each one refuses and the database stays. CI: the same cases against real servers.
- **Bypass:** An agent with the **owner role's** credentials writes a matching marker into the source and edits the record.
- **Closes it:** G1: even then, the drop runs as `wts_snap` and the server refuses. With `guard: "wts"` this attack works, and the docs say so in that option's description.

### 6d. G4. Hard refusals

- **Layer:** 2, wts code. Checked at create (2a) and again at drop (3b).
- **Rules:** (1) The target equals the recorded source or the source in the current `from` (case-insensitive). (2) The target is a system database: postgres/template0/template1; master/model/msdb/tempdb; mysql/sys/information_schema/performance_schema. (3) The name lacks the folded worktree part of the record's worktree. (4) The name differs from the template rendered for that worktree. (5) `admin` and `from` point at different servers.
- **Test:** One test per rule, each asserting "refused, no command run, record kept".
- **Bypass:** Edit wts.json (template) and resources.json together.
- **Closes it:** G3, then G1.

### 6e. G5. Server allow-list: localhost and local containers only

- **Layer:** 2, wts code. Checked at create and at drop, against the host in the record.
- **Rule:** Host is `localhost`, `127.0.0.1`, `::1`, a socket or pipe, or for mssql `.` / `(local)` / `localhost\INSTANCE`, or listed in `allowHosts`. Docker mode also needs a local Docker endpoint (`npipe://` or `unix://`, no `DOCKER_HOST=tcp://...`). wts checks that the container publishes the port named in `from` (*inferred from [docker port](https://docs.docker.com/reference/cli/docker/container/port/)*).
- **Test:** Remote host refused; `DOCKER_HOST=tcp://x` refused; a container that does not publish the `from` port refused.
- **Bypass:** An agent adds a host to `allowHosts`.
- **Closes it:** The change shows in the PR diff of wts.json. G1 on that server. Layer 3 can flag edits that add `allowHosts`.

### 6f. G6. `prune` lists and needs `--yes`; `remove` drops only its own worktree's records

- **Layer:** 2, wts code, plus 3 (an "ask" for agents).
- **How:** `remove` already takes names from that worktree's records only ([commands/resources.ts:191-192](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L191-L192)). `prune` drops today without asking ([277-307](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L277-L307)). New: without `--yes` it prints each target (database, type, server, worktree, why) and drops nothing. `--dry-run` stays as an alias. Applies to command resources too: one way, decision 7c. The MCP server has no remove or prune tool ([mcp.ts:73-194](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/mcp.ts#L73-L194)), and none is added.
- **Test:** "prune without --yes drops nothing and exits 0 with the list"; "remove X never touches Y's records".
- **Bypass:** An agent runs `wts prune --yes`.
- **Closes it:** Layer 3 turns `wts prune --yes` by an agent into a question for the person. Everything prune drops still passes G2-G5 and G1.

### 6g. G7. Agent hook against direct drops (proposal, outside this repo)

- **Layer:** 3, agent-side. Proposed only. The hook lives in a separate agent-guards repo, not in wts. wts's own `wts hook` ([hook.ts:1-4](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/hook.ts#L1-L4)) guards only wts-managed worktrees; this guard is needed in every repo.
- **Blocks:** On Bash/PowerShell: `DROP DATABASE` / `DROP SCHEMA` in the command, in `-c`/`-e`/`-Q` arguments, and in files passed with `-f`/`-i`/`<` (the hook reads and scans them); `dropdb`; `mysqladmin drop`; `docker exec ... psql|mysql|sqlcmd` with a drop. On Write/Edit: `.git/wts/resources.json`. On MCP database tools: a query containing a drop. Asks the person before `wts prune --yes` and `wts db setup`.
- **Test:** In the agent-guards repo: a table of commands that must be blocked, and harmless ones that must pass.
- **Bypass:** Pattern matching cannot see everything: string building, base64, a node or python script using a driver, a .sql file generated at run time. wts's own hook already records that `bash -c "npm run dev"` slips through ([hook.ts:19-22](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/hook.ts#L19-L22)).
- **Closes it:** Nothing at this layer. It catches mistakes and obvious attempts. The guarantee comes from G1 plus keeping owner-role credentials and Docker away from agents (6a).

### 6h. Which role drops

The drop always runs as the `admin` connection, or as `from` when `admin` is not set. With `guard: "server"`, the 2a probe makes create fail unless that role cannot drop the source. So in the approved default setup, the role that drops can never drop the source, even if every file wts reads is wrong. The copy's `{db.url}` carries the same role's credentials. In postgres the role must own the restored objects (`--no-owner`), so the app connects to its copy as `wts_snap` (decision 7d). `wts db setup` names the role `wts_<source>` (e.g. `wts_app`) unless the `admin` env var already names a user.

### 6i. G8. `wts db setup` cannot weaken the guards

- **Layer:** 2, wts code + tests. Setup is the only wts command that holds a superuser connection, so it is boxed in mechanically.
- **Rules:** (1) The superuser connection lives only in memory for that run: it comes from `--superuser-env NAME` or a prompt, and is never written to wts.json, resources.json, the user environment or output. (2) The allow-list (G5) applies to setup too. (3) Setup's statement builder can only emit role or login creation (with the wts role marker, in the same transaction), attribute and password alignment, and GRANT. A static test fails if any builder output contains `DROP`, `REVOKE`, `ALTER DATABASE` or `OWNER`. The one exception is mssql's two procedures (decision 7p, replacing the adopt procedure of 7o), and only these statements, each matched exactly by the static test: `CREATE CERTIFICATE [wts_clone_v1]`, `EXEC (N'<procedure text>')` for `wts_clone_v1` and for `wts_drop_v1` (each text pinned by hash, and its own test lists what it may change), `ADD SIGNATURE TO [dbo].[wts_clone_v1]` and `TO [dbo].[wts_drop_v1] BY CERTIFICATE [wts_clone_v1]`, `ALTER CERTIFICATE [wts_clone_v1] REMOVE PRIVATE KEY`, `CREATE LOGIN [wts_clone_v1_signer] FROM CERTIFICATE [wts_clone_v1]`, `GRANT CONTROL SERVER TO [wts_clone_v1_signer]` and `GRANT EXECUTE ON OBJECT::[dbo].[wts_clone_v1]` / `[wts_drop_v1] TO <role>`. Every other line must start with one of rule 3's forms, and no `BACKUP`, `RESTORE`, `CREATE ANY DATABASE` or `db_backupoperator` appears anywhere else. (4) Setup changes only a role it created: an existing role without the wts role marker is refused by name before any statement runs (decision 7n). A marked role is still refused when it is a superuser or sysadmin, or the source owner or a member of the owner's role; it reports instead of revoking. (5) It ends with the same G1 probe as create, run **as the restricted role**, and fails if the server would let that role drop the source. (6) `--print-sql` shows every statement (passwords as placeholders) and changes nothing.
- **Test:** Static builder test (3) per type. Unit: an existing role without the marker is refused, and an existing superuser role is refused (4); a probe answer "can drop" fails setup (5). CI: setup run twice, the second run reports only "unchanged".
- **Bypass:** An agent that has a superuser connection runs `wts db setup`. Setup can only create the restricted role, but with that superuser connection the agent could also drop anything directly.
- **Closes it:** Superuser credentials stay out of agent environments (the prompt is the default, and the env var is meant to be set only for that one command). Layer 3 asks the person before `wts db setup`. The MCP server gets no setup tool (8c).

## 7. Decisions

### 7a-7e: approved by the owner, 2026-12-07

- **7a. Default `guard: "server"`.** Create refuses until a restricted role exists. The error says to run `wts db setup` (8b), which creates the role; `--print-sql` shows the SQL first for people who want to read it. `guard: "wts"` is the opt-out for people who accept wts-only checks at drop; since 7m it no longer skips the probe at create. *Why:* it is the only setting where a forged record plus marker still cannot drop the source. *Cost:* one-time setup per server. *Alternative:* default `"wts"` with a warning.
- **7b. Postgres marker = `COMMENT ON DATABASE`, not a table.** It is attached to the database object rather than its schema, invisible to app migrations, and only its owner can set it. *Alternative:* a table in a `_wts` schema, which is strictly "inside" but visible to schema tools.
- **7c. `wts prune` needs `--yes` for all resources**, command resources included (one way). This is a behavior change and goes in the CHANGELOG. *Alternative:* only typed resources need it, which means two ways.
- **7d. The app connects to its copy with the admin role's credentials.** Needed in postgres so the role can own, migrate and drop the copy. Whether the source's owner role stays out of agent environments is a project decision (6a) that wts documents but cannot enforce.
- **7e. The layer-3 hook goes to the agent-guards repo**, as the owner said, not to `wts hook`.

### 7f-7l: made in revisions 2 and 3, approved 2026-12-08 (reversible; the owner may correct them)

- **7f. Owner, revision 3: `wts init` is the one entry point.** `wts init --db` and `wts db add` are one function, and both propose first and write with `--write` (today's init rule, [init.ts:183-201](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/init.ts#L183-L201), [cli.ts:168-181](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L168-L181)). `wts db setup` stays separate because it needs a superuser.
- **7g. The database step picks docker mode by itself** when a running local container publishes the `from` port and its image matches the type. It says so in the proposal. `--docker none` forces host mode. *Why:* docker mode needs nothing installed.
- **7h. Setup saves the restricted role's connection to the user environment** (Windows: the user's registry environment, as [SetEnvironmentVariable](https://learn.microsoft.com/en-us/dotnet/api/system.environment.setenvironmentvariable) with the User target, *verified*), passing the value over stdin, never argv or output. wts resolves `env:NAME` from the process environment first, then from the saved user environment, so an editor that is already open works without a restart (*inferred: a running process keeps the environment it started with*). With `--no-save-env`, the variable must already be set. *Owner check:* this writes to the user's machine.
- **7i. Postgres passwords go to the server pre-hashed.** CREATE ROLE with a plain password "might also be logged in the client's command history or the server log", while a string "already in ... SCRAM-encrypted format ... is stored as-is" ([docs](https://www.postgresql.org/docs/current/sql-createrole.html), *verified*). wts computes the SCRAM-SHA-256 verifier with node:crypto, no dependency (*inferred format; CI proves the login works*). mssql and mysql get the password inside the statement over the connection (*inferred acceptable: no statement logging by default*).
- **7j. MCP: the database fields go on `wts_init`. There is no separate `wts_db_add` tool and no setup tool.** `wts_init` already reads an existing wts.json the same way `wts db add` does (8a), so a second tool would be a second way. Setup needs a superuser connection that must not sit in an agent's environment, and MCP cannot prompt. An agent tells the person to run `wts db setup` in a terminal.
- **7k. Postgres below 14 is refused by setup under `guard: "server"`.** `pg_read_all_data` is in the [14 docs](https://www.postgresql.org/docs/14/predefined-roles.html) and not in the [13 docs](https://www.postgresql.org/docs/13/default-roles.html) (*verified*). Since 7m, create needs the restricted role under every guard setting, so postgres below 14 cannot be used for copies.
- **7l. On a repo without wts.json, `--mode` is required for the database step too** (`wts db add` and `wts init --db`), with init's own error, "--mode run or --mode proxy is required" ([cli.ts:168-181](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L168-L181)). Mode is the person's choice; the MCP instructions say never to guess it ([mcp.ts:38](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/mcp.ts#L38)). With an existing wts.json, `--mode` is ignored with a note: the file keeps its mode and services.
- **7m. Owner, 2026-12-08 (13d review B6): copies are created and restored only as the restricted role; the source is trusted development data.** `pg_restore` runs the source's own code (CHECK functions, defaults, index expressions) as the role that restores, so a source owner could otherwise run code as a superuser admin. The G1 probe therefore runs at every create under every guard setting, and a role that is a superuser or can drop or alter the source is refused before anything is recorded or restored, with a pointer to `wts db setup`. The source's functions still run while copying, with the restricted role's rights only. The 13i README states this under "Database snapshots": point wts only at a source you would run on your own machine. *Alternative not taken:* refusing sources that contain functions.
- **7n. Owner, 2026-12-08 (13e review B9): setup changes only a role it created.** The `admin` variable lives in an environment an agent may write, so it can name any existing role; aligning that role gave it `LOGIN CREATEDB`, a password the agent chose and `pg_read_all_data`, and the agent then dropped a database the role owned (review proof). So setup creates a new role, writing a wts role marker with it in the same transaction (postgres: `COMMENT ON ROLE ... IS 'wts-role:v1:{"role":...,"by":"wts db setup"}'`), and updates only an existing role that carries exactly that marker for its name. Any other existing role is refused by name before any statement runs, whatever its rights; a person checks it and drops or renames it, or names a new role. No interactive confirmation. Only a superuser, or a CREATEROLE role with ADMIN on the role, can comment on a role (*verified on 16.13: a role cannot comment on itself, and CREATEROLE without ADMIN is refused*), so forging the marker needs rights over that role already. mysql and mssql (13g, 13h) need their own marker for logins. *Alternatives not taken:* confirming the role by name at the prompt; refusing only roles that own databases or have other memberships (the password would still change).
- **7o. Owner, 2026-12-09 (13h blocker, option A): mssql copies are adopted by a certificate-signed procedure.** *Its adopt part is replaced by 7p (review of PR #12, B1 and B2); kept here as the record.* A login without sysadmin that restores a database owns it only by name: `dbo` keeps the source owner's SID, so it cannot write the marker or drop its copy (*verified*, see 4b). `wts db setup` therefore also creates, in master and in one transaction, the procedure `dbo.wts_adopt_v1`, a certificate `wts_adopt_v1` that signs it (its private key protected by a one-time password, then removed, so nothing else can ever be signed with it), and the login `wts_adopt_v1_signer` made from that certificate, which cannot log in and holds only `CONTROL SERVER` (TAKE OWNERSHIP of a database needs CONTROL on it; *verified enough in CI*: the copy is adopted, marked and dropped by the restricted login). The restricted login gets EXECUTE on the procedure. After RESTORE, wts calls it on the copy; it refuses a name that is not a plain database name, a session that does not run as the login that connected, a system database, any database whose owner in `sys.databases` is not the caller (so never the source, and never a copy another login restored), and a database with database DDL triggers (they would run with the signature's rights). Otherwise it drops the caller's copied user in that database and runs `ALTER AUTHORIZATION` to the caller, who becomes `dbo` of its copy and of nothing else. Setup creates the three objects only when none exists, reports "unchanged" when all three are exactly what this version creates (text hash, signature, no private key, the signer's rights), and refuses anything else for a person to check; it never alters, re-signs or drops them. A changed procedure gets a new name (`_v2`). *Residual risk (inferred):* a principal that already holds DDL rights in the source (db_owner or db_ddladmin there, which G1 already treats as able to harm the source) could race a DDL trigger into a fresh copy between the check and `DROP USER`; the restricted login cannot. *Alternatives not taken:* (B) no server-enforced G1 for mssql (a login strong enough to own its copies could also drop the source); (C) mssql copies left out of 13h.
- **7p. Owner, 2026-12-09 (PR #12 review B1/B2, replaces the adopt part of 7o): one certificate-signed procedure makes the whole copy.** The review proved on SQL Server 2022 that the adopt procedure trusted only the owner in `sys.databases`, so the restricted login could ATTACH other files (`FOR ATTACH`) or RESTORE any backup listed in msdb, adopt it, read it and drop it (B1), and that `db_backupoperator` let it write `BACKUP ... INIT, FORMAT` over any file the server can write (B2). Now the restricted login holds only `CONNECT SQL` and EXECUTE on two procedures in master, both signed by the certificate `wts_clone_v1` (private key removed after signing) whose login `wts_clone_v1_signer` holds only `CONTROL SERVER`: `wts_clone_v1 @source, @copy, @marker` refuses names that are not plain, a marker that is not printable ASCII, a session that does not run as the login that connected, any source other than the one setup recorded for that login (an extended property of `wts_clone_v1` itself named `wts_source:<login SID>`, where the login has only EXECUTE; a property on the login's own user it could change, *verified in CI*), a system database or a snapshot as source, a source the caller owns or is dbo of, a copy name that is taken, and a source with files that are not data or log files. It takes no path: it backs the source up `WITH COPY_ONLY, INIT, FORMAT` to `<InstanceDefaultBackupPath>/wts-clone-<copy>-<new GUID>.bak` (a new name, so it never overwrites a file), restores it as the copy with the files `<data>/<copy>.mdf`, `<data>/<copy>_<id>.ndf`, `<log>/<copy>_<id>.ldf` and without `REPLACE` (RESTORE then refuses to overwrite an existing file; *verified in CI* against a detached database's file), gives the copy the owner `wts_clone_v1_owner` (a disabled login setup creates with the procedures; RESTORE would name the caller), writes the clone record `wts_clone` (`wts-clone:v1:<caller SID>:<source>`) and the marker, replaces a copied user of the caller's SID by a new user with db_datareader, db_datawriter, db_ddladmin and EXECUTE, REFERENCES, VIEW DEFINITION (the roles and grants run as the copy's dbo, `EXECUTE AS USER = N'dbo'` then `REVERT`, because adding a member to a fixed role needs db_owner and CONTROL SERVER does not give it: *verified in CI*, Msg 15151), and returns the backup file's path, also before it rethrows a failed BACKUP or RESTORE; wts then runs `rm -f` on that path in the container after checking its form (`xp_delete_file` needs the server's sysadmin even under the signature, *verified in CI*). `wts_drop_v1 @db, @marker, @force` refuses a recorded source of any login, a system or offline database, a database whose clone record does not name the caller's SID, and a marker that changed since wts checked it; then it drops (with `SINGLE_USER` first for `--force`). Setup creates the certificate, both procedures, the signer and the grants only when none of them exists, reports "unchanged" when all are exactly what this version creates, and refuses anything else; it no longer changes the source at all (no user, no role). *The DDL-trigger race of 7o is closed:* the reviewer verified that a DDL trigger fired inside the signed module runs with `CONTROL SERVER` = 0 (the signature's rights do not reach it), and in 7p the caller has no rights in a copy before the procedure has finished. *Checked in CI as the restricted login:* `CREATE DATABASE ... FOR ATTACH`, RESTORE of a backup sa made (listed in msdb), BACKUP of the source or its copy to another path, `EXECUTE AS USER = 'dbo'`, a procedure `WITH EXECUTE AS OWNER` in its copy that runs BACKUP, and changing its recorded source on the procedure are each refused, and the checksums of the files those attacks aimed at are unchanged. *Alternatives not taken:* the caller as dbo of its copy (dbo can BACKUP to any path, B2 again); keeping `db_backupoperator` with a path check (the login could still run BACKUP itself).
  - **7p, fix round 2 (review B3): ownership chaining cannot reach the source.** The review proved that with the server option `cross db ownership chaining` on, and any way for the login to open the source (guest, or a user there), a procedure the login creates in its copy's `dbo` schema updated a source row: the copy's dbo was the source's owner, so the chain from the copy into the source skipped the permission check, while the G1 probe still said "cannot harm the source". Two closes, both in place: (1) the copy is owned by `wts_clone_v1_owner`, a disabled login setup creates in the same transaction as the procedures (random password, never stored, no role, only CONNECT SQL), so a procedure in a copy has another owner than anything in the source and no chain forms, even if the option is turned on later; `wts_clone_v1` refuses a source owned by that login. (2) `wts_clone_v1`, `wts db setup` (before any statement, exit 2) and the G1 probe refuse while the server option or the source's `DB_CHAINING` is on. *Verified in CI* (job `db`): with the option on and guest enabled in the source, the same procedure changes the source row when sa gives the copy the old owner, and is refused (Msg 229) with `wts_clone_v1_owner`; clone and setup are refused with the option on, clone with `DB_CHAINING` on the source; the live test shows the probe refusing in both cases; the option is turned off again. *Residual (inferred):* all copies share one owner, so if a person turns chaining on later, a procedure in one copy could reach another copy the caller can open (another login's copies grant it nothing, so only through guest copied from the source); never the source. *Hardening:* keep `cross db ownership chaining` off on servers wts copies from.

## 8. wts.json shape, defaults and validation errors

| field | value | default | meaning |
|---|---|---|---|
| `type` | `"postgres"` \| `"mssql"` \| `"mysql"` | absent = command resource | built-in snapshot adapter |
| `from` | `"env:NAME"` | required | source (dev) connection string, read from the environment at run time |
| `name` | template with `{worktree}` only | required | new database name. `{worktree}` is folded: lower case, any character outside `a-z 0-9 _` becomes `_`. No truncation: over 63 (pg, [docs](https://www.postgresql.org/docs/current/sql-syntax-lexical.html)), 64 (mysql, *inferred*) or 128 (mssql, [docs](https://learn.microsoft.com/en-us/sql/relational-databases/databases/database-identifiers)) characters is an error |
| `admin` | `"env:NAME"` | = `from`; `wts init --db` / `wts db add` write `env:WTS_<RESOURCE>_URL` | connection that reads the source, creates, owns and drops copies; used in `{db.url}`; created and saved by `wts db setup` |
| `docker` | container name | none (host mode) | tools run by `docker exec` inside that container, against `127.0.0.1:dockerPort` |
| `dockerPort` | port | 5432 / 1433 / 3306 | the server's port inside the container |
| `allowHosts` | string[] | `[]` | extra local server names (e.g. a compose service name) |
| `guard` | `"server"` \| `"wts"` | `"server"` (7a) | require that the admin role cannot drop the source |
| `timeoutSec` | number | 900 | one snapshot (dump + restore). Command resources keep 300 ([config.ts:122](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/config.ts#L122)) |

**Load-time errors** (the format of [config.ts:115-136](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/config.ts#L115-L136)):

```
wts.json: resources.db.type must be "postgres", "mssql" or "mysql" (leave it out for a resource with create and drop)
wts.json: resources.db: a resource with a type has no create, drop or dir; remove them or remove type
wts.json: resources.db.from must be "env:NAME" (a connection string in wts.json would put its password in git)
wts.json: resources.db.admin must be "env:NAME"
wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"
wts.json: resources.db.name: unknown token {branch}; use {worktree}
wts.json: resources.db.name: outside {worktree} only a-z, 0-9 and _ (database names are folded to lower case)
wts.json: resources.db.dockerPort must be an integer 1-65535
wts.json: resources.db.allowHosts must be an array of host names
wts.json: resources.db.guard must be "server" or "wts"
wts.json: services.api.env.DATABASE_URL: unknown token {db.urll}: resource "db" provides name, host, port, user, url, dotnet
```

The last error is new: typed resources have a known key list, so [env.ts:66-68](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/env.ts#L66-L68) can reject a misspelled key at load time instead of at render time ([env.ts:102-108](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/env.ts#L102-L108)).

**Credentials.** Only `env:NAME`. The password reaches the tools only through the child process environment (`PGPASSWORD`, `SQLCMDPASSWORD`) or a temporary option file (mysql), never through argv. In docker mode it goes through `docker exec -e NAME`, which takes the value from the local environment, as [docker run](https://docs.docker.com/reference/cli/docker/container/run/) documents (*inferred for exec; CI proves it*). libpq notes that some systems show process environments to other users ([docs](https://www.postgresql.org/docs/current/libpq-envars.html)); on a single-user dev machine that is accepted. sqlcmd docs: "Avoid giving the password on the command line ... use the SQLCMDPASSWORD environment variable" ([docs](https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-utility), *verified*). Every message passes through a `redact()` that removes passwords. `resources.json` stores no password and no url. Today a create's values are stored as printed (README "Per-worktree resources"); typed resources do not do that.

### 8a. `wts init --db` and `wts db add`: one function, once per repo

```
wts init --mode run|proxy [--db postgres|mssql|mysql  DATABASE FLAGS] [--write] [--overwrite]
wts db add <postgres|mssql|mysql>  DATABASE FLAGS  [--mode run|proxy] [--write] [--overwrite]
    (wts db add <type> is wts init --db <type>: same function, same output)

DATABASE FLAGS (the same on both; MCP wts_init takes the same fields, 8c)
    --resource KEY               resource key, default "db"
    --from env:NAME              required
    --name TEMPLATE              default <source>_{worktree} when the --from variable is set; else required
    --admin env:NAME             default env:WTS_<RESOURCE>_URL
    --docker CONTAINER|none      default: a running local container that publishes the --from port (7g)
    --docker-port N              default 5432 / 1433 / 3306
    --allow-host HOST            repeatable
    --guard server|wts           default server
    --timeout SEC                default 900
    --service SVC --env VAR[=key]   repeatable --env; key defaults to url: "VAR": "{<resource>.url}"
    --write                      without it: show the proposal only (7f)
    --overwrite                  see the table below
```

| wts.json | command | what happens |
|---|---|---|
| missing | `wts init --mode M` | today's init, unchanged: detect the services, propose, write with `--write` |
| missing | `wts init --mode M --db T ...` | the same detection, then the database step on that candidate: one proposal, one file. No dev servers detected: init's own refusal, "nothing to write: no dev servers detected" ([init.ts:197](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/init.ts#L197)) |
| missing | `wts db add T ...` | exactly the row above. Without `--mode`: init's own refusal "--mode run or --mode proxy is required (your choice: see README)" (7l) |
| exists | `wts init --mode M` | today's init, unchanged: shows the proposal; writing needs `--overwrite`, which replaces the whole file |
| exists | `wts init --db T ...` or `wts db add T ...` | reads the file and adds only the resource and the env entry. Mode and services stay as they are; services are not detected again; `--mode` is ignored with a note |
| exists | same, with `--overwrite` | replaces only that resource or that env entry, never the whole file. To redo the whole file: `wts init --mode M --write --overwrite`, then the database step |

After a write that added a database, both print the next step: `next, once per machine: wts db setup`. Without `--write` they end with `(not written; add --write)`, as init does today ([cli.ts:176-180](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L176-L180)).

- **Same validation as load time, by construction:** the database step works on the candidate config (fresh from detection, or read from the file) and the result goes through `parseConfig` before anything is shown or written, as `buildConfig` already does ([init.ts:170](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/init.ts#L170)). Every error in section 8 comes out word for word. Only three errors belong to the database step: `resources.db already exists (--overwrite replaces it)`, `unknown service "apii"; wts.json has api, web` (on a new file: "detected api, web"), `services.api.env.DATABASE_URL already exists (--overwrite replaces it)`. A `--from` or other database flag without `--db` on `wts init` is refused: "--from needs --db".
- **Reads, never stores:** it may read the `--from` variable to propose a name and find the container. A variable that is not set is only a note ("set DEV_DB_URL before the first start").
- **Writing:** key order is kept and the file is re-indented in the style of `formatConfig` ([init.ts:174-181](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/init.ts#L174-L181), extended to resources). wts.json has no comments to lose. The diff is shown in git.

### 8b. `wts db setup`: once per machine, safe to run again

```
wts db setup                     every typed resource in wts.json
    --resource KEY               only this one
    --superuser-env NAME        superuser connection string for this run; else a prompt (TTY only)
    --print-sql                  show the plan and every statement (passwords as placeholders); change nothing
    --no-save-env                do not write the admin variable; it must already be set
```

| step | what it does | second run |
|---|---|---|
| **8b1** read | wts.json (the same `loadConfig`). No wts.json, or no resource with a `type`: it stops before connecting, with "wts.json has no database resource. Run `wts init --db postgres\|mssql\|mysql ...` first (or `wts db add ...` when wts.json already exists)". Then resolve `from` (must be set: it gives server, port and source); G5 allow-list on that host | same |
| **8b2** tools | Host: `pg_dump`/`pg_restore`/`psql`, `sqlcmd`, `mysqldump`/`mysql` `--version` on PATH, with the install hint when missing. Docker: the same tools **inside** the container via `docker exec` (mssql: `/opt/mssql-tools18/bin`, then `/opt/mssql-tools/bin`), so nothing is installed on the host; the container must be running and the Docker endpoint local | same |
| **8b3** superuser | `--superuser-env NAME`, or a prompt for user (default postgres / sa / root) and a hidden password; host and port come from `from`. Held in memory only (G8). Without a TTY and without the flag it stops: "pass --superuser-env NAME, set only for this command". It also checks that the connection really has the rights it needs (superuser / sysadmin / GRANT OPTION) | asked again: never stored |
| **8b4** role | Name: the user in the `admin` variable if set, else `wts_<source>`. Password: from the `admin` variable if set, else 32 random bytes. Only a role setup created is changed (7n): an existing role without the wts role marker is refused by name before any statement. **pg**: `CREATE ROLE ... LOGIN CREATEDB PASSWORD '<SCRAM verifier>'` and `COMMENT ON ROLE ... IS 'wts-role:v1:...'` in one transaction, or `ALTER ROLE` to align a marked role; `GRANT pg_read_all_data`; `ALTER ROLE ... BYPASSRLS` only if a source table has row security (only a superuser may grant it, [docs](https://www.postgresql.org/docs/current/sql-createrole.html)). **mssql** (7p): `CREATE LOGIN` if missing (needs ALTER ANY LOGIN, [docs](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-login-transact-sql)) with its user in master and the role marker in one transaction; no server right and no user in the source; then the two signed procedures, EXECUTE on them, and the recorded source (`wts_source:<SID>` on `wts_clone_v1`; decision 7p). A marked login that is in a server role, owns the source, has a server right other than CONNECT SQL, has a user in the source, or is recorded for another source is refused, not changed. **mysql** (13g, verified in CI on 8.0 and 8.4): `CREATE USER 'wts_app'@'%' IDENTIFIED BY ... COMMENT 'wts-role:v1:...'` (the marker in the same statement; 8.0.21+), or `ALTER USER ... IDENTIFIED BY ... ACCOUNT UNLOCK` for the marked `'%'` account when a login with the password fails; any other account of that user name, or one without the marker, is refused (7n); ``GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON `app`.*`` (`_` in the source name escaped); ``GRANT <every database right but GRANT OPTION> ON `<prefix>\_%`.*``, where the prefix is the literal part of `name` before `{worktree}`; `GRANT SHOW_ROUTINE ON *.*`. It refuses when that prefix is empty or the pattern matches the source. `'%'` because connections from the host into a container do not arrive as localhost (verified: they arrive from the bridge address) | "unchanged" when the role, attributes, grants and password already match |
| **8b5** save | If the `admin` variable is not set: build it from the `from` string (same format) with the role's user and password, save it to the user environment and to this process (7h). Print the name only | nothing to save |
| **8b6** verify | Connect **as the restricted role** with the saved string: it can read the source, and the G1 probe says it cannot drop or alter the source. This is the same code create runs at 2a. If the probe fails, setup fails and names the reason (for example "wts_app is a member of app, which owns app") | same |
| **8b7** hardening (read-only) | Warnings, nothing changed: the `from` role owns the source, so anything holding `DEV_DB_URL` can drop it outside wts (6a). Trust lines in `pg_hba_file_rules`, a view only superusers can read by default ([docs](https://www.postgresql.org/docs/current/view-pg-hba-file-rules.html)), which setup has for this run. Each warning points to the README "Hardening" section | same |
| **8b8** report | One line per step: created / granted / aligned / unchanged / saved / warning. Exit 0 only if 8b2 and 8b6 pass | all "unchanged" |

**Setup failures:** no database resource (8b1: the message names `wts init --db`); tool missing (host: install hint; docker: "container dev-postgres is not running"); superuser login failed (server message, redacted); missing right ("needs ALTER ANY LOGIN"); existing role unusable (G8 rule 4); probe fails (8b6). In every case setup has run only statements that are safe to repeat, so fixing the cause and running it again is the recovery. It never drops or revokes anything, so there is nothing to undo.

### 8c. One implementation: CLI first; MCP and any plugin or skill call the same code

- **Project setup is one function pair, the one that exists today.** `proposeInit(cwd, { mode?, db? })` / `writeInit(p, { overwrite })` in `src/init.ts` (today `proposeInit(cwd, mode)` / `writeInit(p, overwrite)`, [init.ts:183-201](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/init.ts#L183-L201)) gain the optional `db` options and implement every row of the 8a table. The database step itself is one pure function, `addDatabase(candidate, db)` in `src/db/add.ts`, which returns the new candidate and its notes; only `proposeInit` calls it. The "--mode ... is required" check moves from [cli.ts:169](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L169) into `proposeInit`, so every caller gets the same refusal.
- **Three callers, no second way.** CLI `wts init` (new `--db` and database flags), CLI `wts db add <type>` (calls `proposeInit` with `db.type` set; nothing else) and MCP `wts_init`. MCP `wts_init` gains the same fields (`db`, `resource`, `from`, `name`, `admin`, `docker`, `dockerPort`, `allowHosts`, `guard`, `timeoutSec`, `service`, `env`); its `mode` becomes optional in the schema, still described "Ask; do not guess", because `proposeInit` now refuses a missing mode only when it is needed (7l). write:false by default, write:true after the person confirms, as today ([mcp.ts:216-250](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/mcp.ts#L216-L250)). After a write with a database, its text says to ask the person to run `wts db setup` in a terminal. There is no `wts_db_add` and no setup tool (7j).
- **Setup:** `src/commands/db.ts` exports `planDbSetup(ctx, opts)` / `applyDbSetup(plan, superuser)`. Both functions return a structured report and print nothing. `cli.ts` maps flags to options and prints the report. The probe, the tool check and the statement builders are the dialect's functions, used by setup **and** create, so nothing is implemented twice.
- A future plugin or skill runs the CLI (`wts init --db ... --write`, then asks the person to run `wts db setup`) or calls the same exported functions. It never writes wts.json or SQL itself.

## 9. Connection strings, values, and the snapshot per type

| | postgres | mssql | mysql |
|---|---|---|---|
| **from / admin accepted** | URI `postgresql://user:pw@host:port/db?...` ([libpq](https://www.postgresql.org/docs/current/libpq-connect.html)) or `Host=...;Port=...;Database=...;Username=...;Password=...` | ADO.NET `Server=host,port;Database=...` (or `Initial Catalog`)`;User Id=...;Password=...;TrustServerCertificate=True`. `Integrated Security=True` only in host mode (`sqlcmd -E`) | URI `mysql://user:pw@host:port/db` or `Server=...;Port=...;Database=...;User ID=...;Password=...` |
| **{db.url}** | The admin string in **its own format**, with only the database replaced. A .NET app keeps key=value, a Node app keeps a URI. Computed when rendered and never stored. | (same) | (same) |
| **other keys** | `name host port user` | `name host port user server` (`host,port`) | `name host port user` |
| **source in use** | pg_dump "makes consistent exports even if the database is being used concurrently ... does not block other users" ([docs](https://www.postgresql.org/docs/current/app-pgdump.html), *verified*). It takes ACCESS SHARE locks, so wts passes `--lock-wait-timeout` to fail fast behind a running migration. Not `CREATE DATABASE ... TEMPLATE`: it "will fail if any other connection exists" ([docs](https://www.postgresql.org/docs/current/sql-createdatabase.html)), and the dev servers stay connected. | "online backup ... INSERT, UPDATE, or DELETE statements are allowed during a backup" ([docs](https://learn.microsoft.com/en-us/sql/t-sql/statements/backup-transact-sql)). `COPY_ONLY` is "independent of the sequence of conventional backups" ([docs](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/copy-only-backups-sql-server), *verified*), so the source's own backup chain is unaffected. | `--single-transaction` "dumps the consistent state of the database ... without blocking any applications", for InnoDB only. MyISAM and MEMORY tables may change during the dump, and DDL on the source during the dump must be avoided ([man page](https://github.com/mysql/mysql-server/blob/8.4/man/mysqldump.1), *verified*). |
| **copied** | Schema, data, sequences, functions, extensions (owner and grants dropped: `--no-owner --no-privileges`). Not copied: roles, database-level settings. Extensions that need a superuser fail for a non-superuser role (*inferred*), and the failure is reported. | The whole database: schema, data, users, properties. Not copied: logins and jobs (server level). App users map back by SID on the same server (*inferred*). | Tables, data, routines, triggers, events (`--routines --triggers --events`). Dumped without `--databases`, so the output has no `CREATE DATABASE`/`USE` and loads under the new name (*inferred, same as Binky [builtin_adapters.py:332-345](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L332-L345)*). |
| **restore** | Streamed: `pg_dump -Fc` stdout into `pg_restore --single-transaction` stdin. Single transaction means "either all the commands complete successfully, or no changes are applied", and stdin is fine without `-j` ([docs](https://www.postgresql.org/docs/current/app-pgrestore.html)). Very large sources can exhaust the lock table (same page). | `RESTORE FILELISTONLY` gives the logical names, then `RESTORE DATABASE [new] ... WITH MOVE` to `<data>/new.mdf`, `<log>/new_log.ldf`. Never `REPLACE`: without it, "restore normally prevents accidentally overwriting a database" ([docs](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-transact-sql)). | Streamed: `mysqldump` stdout into `mysql new`. mysql stops at the first error unless `--force` ([man page](https://github.com/mysql/mysql-server/blob/8.4/man/mysql.1)). DDL is not transactional, so a failed restore leaves a half copy, which the rollback (2f) drops. Binky buffers the whole dump in memory ([332-343](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L332-L343)); wts streams it. |
| **tool version** | pg_dump "cannot dump from PostgreSQL servers newer than its own major version" ([docs](https://www.postgresql.org/docs/current/app-pgdump.html)), so host mode checks client major >= server major. Docker mode uses the server's own tools. | Container images from 2022 CU14 / 2019 CU28 ship `/opt/mssql-tools18/bin` ([docs](https://learn.microsoft.com/en-us/sql/linux/quickstart-install-connect-docker)). wts tries that path, then `/opt/mssql-tools/bin`. Host: `sqlcmd` on PATH, Go or ODBC, with `-b` for an exit code and `-C` to trust a local self-signed certificate ([docs](https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-utility)). | An old client may fail on `caching_sha2_password`, as Binky notes ([243-260](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L243-L260)). wts probes with `SELECT VERSION()` first and names the fix. |

### 9a. mssql in a container: where the backup file lives

BACKUP and RESTORE are executed by the **server**, and their paths are the server's own paths (*inferred from the statements taking server-side disk paths*). When the server runs in a container, the file is written and read inside the container. No file crosses between host and container, whether sqlcmd runs on the host or via `docker exec`. Directories come from `SERVERPROPERTY('InstanceDefaultBackupPath')` (SQL Server 2019+) and `InstanceDefaultDataPath` / `InstanceDefaultLogPath` ([docs](https://learn.microsoft.com/en-us/sql/t-sql/functions/serverproperty-transact-sql), *verified*). Older servers: an optional `backupDir`. Since 7p the signed procedure `wts_clone_v1` chooses the file: `wts-clone-<copy>-<new GUID>.bak` in the backup directory, written `WITH COPY_ONLY, INIT, FORMAT`. It returns the path (also when RESTORE failed), and wts runs `docker exec rm -f` on it, only when the path has exactly this form. Host mode is not supported for mssql in this version. No compression: Express does not support it ([docs](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/backup-compression-sql-server)). Other methods were rejected: `DBCC CLONEDATABASE` copies no data, and BACPAC needs SqlPackage, another tool (*inferred*).

### 9b. Docker mode in short

`docker exec -i -e PGPASSWORD <c> pg_dump -h 127.0.0.1 -p 5432 -U wts_snap -Fc app` piped into `docker exec -i -e PGPASSWORD <c> pg_restore ... -d app_feat`. With `-h 127.0.0.1` and `-U`, wts always authenticates as its own role, even where the image trusts local connections. For mysql, docker mode writes the option file into the container's `/tmp` over stdin (`umask 077`) and deletes it after (*inferred*).

### 9c. MySQL facts (13g: verified in CI on mysql:8.0 = 8.0.46 and mysql:8.4 = 8.4.13 unless marked)

dev.mysql.com answered the automated fetch with 403; these come from the CI job `db-mysql` (test/ci/mysql.sh, test/db-live-mysql.test.ts), run 48248945942 and later.
- Wildcard database grants (``GRANT ... ON `app\_%`.*``) work on both versions, and `SHOW WARNINGS` after such a grant is empty on both (run 48249371267). 9.x is not tested.
- `mysqldump --routines` needs `SHOW_ROUTINE`; without it the routines are left out with no error (first CI run: the copy had 0 of 2). `--triggers` needs `TRIGGER`, `--events` needs `EVENT` (inferred from the man page; not run without them).
- With binary logging on (the image default) and `log_bin_trust_function_creators` off, a user without SUPER cannot create triggers or stored functions (ERROR 1419). The source's own user hits it first, so a source with triggers already runs with the variable on; setup warns when it is off, and a create that hits it rolls back (2f, proven).
- Views, triggers, routines and events are dumped with `DEFINER=<source user>`; creating them as another account needs SET_USER_ID / SET_ANY_DEFINER, so wts removes the DEFINER clauses from the stream and they belong to the restricted user (the same idea as `pg_restore --no-owner`). Only the clauses mysqldump writes are removed, at their fixed places, and only in a form whose removal cannot change how the client reads the rest; the restoring `mysql` runs with `--skip-commands --skip-system-command`, so text in a body (`\!`, system, source, tee) is never a client command; a client without those options is refused (review B1 of 13g; verified in CI on 8.0 and 8.4 by the live test "hostile bodies").
- `--defaults-file` first means no other option file is read; `.mylogin.cnf` is read anyway unless `MYSQL_TEST_LOGIN_FILE` points elsewhere (inferred from the option-file docs as remembered; wts points it at a missing file). Proven: a `~/.my.cnf` with host, user, password, init-command and character set, plus `MYSQL_HOST` / `MYSQL_PWD` / `MYSQL_TCP_PORT`, do not reach wts's call and do steer a plain `mysql` call.
- A value as `_utf8mb4 X'..' COLLATE utf8mb4_bin` reads back byte for byte under every combination of `NO_BACKSLASH_ESCAPES` / `ANSI_QUOTES` and the client character sets utf8mb4, gbk, big5, sjis; the usual escaped `'...'` does not under `NO_BACKSLASH_ESCAPES`. A global `sql_mode` and an `init_connect = 'SET NAMES gbk'` reach the restricted user's session (verified) and the create cycle still keeps the marker byte for byte.
- Not verified: `CREATE DATABASE` has no COMMENT option (the marker is a table either way); `MYSQL_PWD` deprecation (wts does not use it); 9.x servers; MariaDB (its client tools are refused).

## 10. Failure handling, and what `prune` retries

| failure | found at | wts does | record | prune |
|---|---|---|---|---|
| env var not set | 2a / 3b | error naming the variable, never its value | none / kept | retries when set |
| tool missing or too old | 2a | "pg_dump 16 cannot dump from server 17: install 17+ client tools or set docker" | none | - |
| host not allowed / docker not local | 2a / 3b | refuse | none / `refused` | lists only |
| source unreachable, login failed | 2a | error with the server's message, password redacted | none | - |
| admin role can drop the source | 2a | refuse, print role SQL (G1) | none | - |
| name already exists | 2a | refuse, never adopt (G2) | none | - |
| dump/restore fails or times out | 2d | guarded drop of the half copy (marker present: written at 2c for pg/mysql) | gone, or `removing` if that drop failed | retries |
| wts killed mid-create | next run | a `creating` record with no live lock holder ([withLock 360-391](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L360-L391)) counts as `removing` | kept | retries with `--yes` |
| mssql RESTORE fails (database left RESTORING, no marker possible) | 2d | cannot prove ownership, so no drop; prints the T-SQL for a person | `refused` | lists only |
| drop: database in use | 3d | pg: fails and names the sessions; `wts remove --force` adds `WITH (FORCE)` ([docs](https://www.postgresql.org/docs/current/sql-dropdatabase.html)). mssql: SINGLE_USER in the same batch. mysql: waits for locks until timeout (*inferred*) | `removing` | retries |
| drop: marker missing or different | 3c | refuse (G3) | `refused` | lists only |
| drop: database already gone | 3d | forget the record and say so (a person dropped it by hand after a refusal) | gone | - |

A `refused` record keeps blocking that worktree's start, like `removing` does today ([checkNotRemoving 67-73](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L67-L73)), until the database is gone. wts never turns a refusal into a drop.

## 11. How it fits the current code (one way of doing resources)

1. **Config**: `ResourceConfig` ([config.ts:33-46](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/config.ts#L33-L46)) becomes a union: `command` {dir, create, drop, timeoutSec} | `database` {type, from, name, admin, docker, dockerPort, allowHosts, guard, timeoutSec}. The resource loop ([115-136](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/config.ts#L115-L136)) branches on `type`. `Scope` gains the known keys of typed resources ([env.ts:44-50](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/env.ts#L44-L50)).
2. **One driver interface**, new `src/resource-driver.ts`: `create(ctx, name, cfg)` returning a record, `drop(ctx, worktree, name, rec, {force})` returning null | reason | refusal, `values(rec)` returning values with the url computed, `describe(rec)` for prune lists. The **command driver** is today's code moved, not rewritten: the create loop body ([commands/resources.ts:46-62](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L46-L62)) and the drop body ([121-140](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L121-L140)). The **database driver** is one skeleton that owns 2a-2f and 3a-3f and every guard, plus one small `Dialect` per type (tool argv, SQL, marker read/write, probe, url format). Guards are written once, not three times.
3. **Unchanged**: `ensureResources` / `dropResources` / `removeWorktree` flow, `withLock`, `liveSharer` ([resources.ts:88-118](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/resources.ts#L88-L118)), `pruneTargets` ([124-135](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/resources.ts#L124-L135), extended with `creating`/`refused`). `valuesOf` ([commands/resources.ts:36](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L36)) calls `driver.values(rec)`.
4. **Record**: `ResourceRecord` ([resources.ts:13-23](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/resources.ts#L13-L23)) gets optional `kind`, `phase`, `db` {type, host, port, docker, dockerPort, database, source, fromEnv, adminEnv}. A record without `kind` is a command record, so existing `resources.json` files keep working.
5. **Running tools**: a `runTool(argv, {env, stdin, pipeTo, timeoutSec})` without a shell, so names and values never pass through one. Command resources keep their shell ([321-357](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/resources.ts#L321-L357)) because their commands are shell lines. `killTree` is taskkill only ([platform/win.ts:144-150](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/platform/win.ts#L144-L150)) and gets a POSIX branch for the Linux CI job.
6. **Store id**: `Store` ([state.ts:26-67](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/state.ts#L26-L67)) gains `id()`, a random id created once in `.git/wts/id`.
7. **No npm dependency**: the database's own command-line tools only (owner decision). The SCRAM verifier (7i) and the hidden prompt use node:crypto and node:readline.
8. **`wts init --db` and `wts db`**: [parseArgs 64-90](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L64-L90) gains `db, resource, from, name, admin, docker, docker-port, allow-host, guard, timeout, service, env, superuser-env, print-sql, no-save-env` (`mode`, `write` and `overwrite` exist). The `init` case ([cli.ts:168-181](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/cli.ts#L168-L181)) passes the database flags to `proposeInit` and prints the setup hint after a write. One new `db` case: `add <type>` calls the same `init` code path with `--db <type>`; `setup` calls `src/commands/db.ts` (8c). The existing `wts setup` (Claude Code registration, [setup.ts:1-3](https://github.com/YitFei/worktree-switcher/blob/b116f9f/src/commands/setup.ts#L1-L3)) is unrelated and keeps its name.
9. **`env:NAME` resolver**: one function, used by create, drop and setup: the process environment first, then the saved user environment on Windows (7h).
10. **Dialect** (item 2) also owns setup's pieces for its type: tool check, statement builder for role and grants, probe. Setup and create share them.

## 12. Binky: how it drops on remove and gc (commit [a65cb54](https://github.com/andreisilva1/binky/tree/a65cb54), read from source)

| what | where | for wts |
|---|---|---|
| remove stops processes, then `_teardown_slices` drops every slice row with the name **recomputed** from project + worktree. Errors are suppressed. | [ops.py:719-749](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L719-L749), [370-379](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L370-L379) | wts drops the **recorded** name and reports every failure |
| Slice name: any character outside `[a-zA-Z0-9_]` becomes `_`, so `feat-x` and `feat_x` share one database | [adapters.py:195-197](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/adapters.py#L195-L197) | wts refuses an existing name at create (G2); `liveSharer` forgets instead of dropping |
| Postgres teardown: `DROP DATABASE IF EXISTS "..." WITH (FORCE)`, no marker, ends live sessions | [adapters.py:246-248](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/adapters.py#L246-L248) | marker check first; FORCE only on `--force` |
| Provision adopts an existing database: create only if missing (pg); `CREATE DATABASE IF NOT EXISTS` (mysql) | [adapters.py:235-241](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/adapters.py#L235-L241), [builtin_adapters.py:294-305](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L294-L305) | never adopt |
| gc sweeps `provisioning` rows older than 300 s, with no list and no confirmation; falls back to admin URLs from the environment when the worktree's config is gone | [ops.py:403-425](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L403-L425), [382-400](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L382-L400), [cli.py:514-529](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/cli.py#L514-L529) | prune lists, needs `--yes`, drops on the recorded server |
| Daemon start tears down half-provisioned worktrees by itself | [ops.py:687-692](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L687-L692) | wts drops only on an explicit command |
| Good, adopted: write-ahead row before creating anything; registry rows as ownership; identifier charset assertion; hash instead of truncation | [ops.py:173-178](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/ops.py#L173-L178), [registry.py:5-7](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/registry.py#L5-L7), [builtin_adapters.py:284-292](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L284-L292), [59-69](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L59-L69) | 2b write-ahead; charset check; wts refuses instead of hashing (simpler, no hidden name) |
| Docs say services never get the admin URL, but `resolve` returns the admin URL with only the database replaced | [SECURITY.md:44-50](https://github.com/andreisilva1/binky/blob/a65cb54/SECURITY.md?plain=1#L44-L50) vs [adapters.py:243-244](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/adapters.py#L243-L244) | wts says it plainly: `{db.url}` carries the admin role (7d) |
| A marker exists only for Mongo, and only to show the database exists; it is not checked before a drop | [builtin_adapters.py:373-409](https://github.com/andreisilva1/binky/blob/a65cb54/src/binky/builtin_adapters.py#L373-L409) | marker is the drop gate (G3) |
| No allow-list, no source check, no restricted-role check | none found in `adapters.py`, `builtin_adapters.py`, `ops.py` | G1, G4, G5 |

## 13. Slices (each about 200 lines, each with its own proof)

| # | slice | proof | after |
|---|---|---|---|
| 13a | Config union, record fields, driver interface; command resources moved into the command driver, behavior unchanged | all of `test/resources.test.ts` green unchanged; new tests for every load-time error in section 8 | - |
| 13b | Database skeleton with a fake dialect: write-ahead phases, rollback, G2-G6, store id, `redact()`, `prune --yes`, `env:NAME` resolver | one test per refusal (0f, 6b-6f) that fails if the guard is removed; prune lists without `--yes` | 13a |
| 13c | `wts init --db` = `wts db add`, one function (8a, 8c): `proposeInit`/`writeInit` gain `db`, `addDatabase`, the mode check moved in, container detection, formatter with resources, MCP `wts_init` gains the database fields, setup hint after a write | one test per row of the 8a table; `wts init --db T` and `wts db add T` give byte-identical output; CLI and MCP `wts_init` give the same proposal for the same input; `wts db add` with no wts.json and no `--mode` gives init's refusal word for word; each section-8 error comes out word for word; add, then load, gives the same config; today's init tests green unchanged | 13a |
| 13d | postgres dialect, host and docker: create, drop, marker, G1 probe | real run on a development machine: throwaway source `wts_src_<id>` and a throwaway role, create/remove/prune and every refusal, output in the PR; no existing dev database is touched | 13b |
| 13e | `wts db setup` frame (8b: prompt, tool check, report, save env, hardening) + the postgres statement builder (SCRAM verifier) | static test "no DROP/REVOKE/ALTER DATABASE/OWNER" (G8); test: no wts.json, and a wts.json with only command resources, each give the 8b1 message word for word and open no connection; real run: setup twice on a throwaway role (second run all "unchanged"), then `wts db setup --print-sql`; the saved variable is removed after the test | 13d |
| 13f | CI `db` job (ubuntu) with a postgres service; POSIX `killTree`; the role is made **by `wts db setup`** in CI | green run link: setup twice, then create/drop, then "the restricted role cannot drop the source" (G1) | 13e |
| 13g | mysql dialect + setup builder + mysql service in CI | green CI on 8.0 and 8.4: setup twice, create, restore, refusals, the G1 grant test | 13f |
| 13h | mssql dialect + setup builder + mssql service in CI (docker mode) | green CI: setup twice, BACKUP/RESTORE paths, marker batch, G1 login test, owner of the restored copy | 13f |
| 13i | Docs: README "Database snapshots" (`wts init --db ... --write`, then `wts db setup`, first; `wts db add` as the same step for a repo that has wts.json) + "Hardening" (6a, the 8b7 warnings), the trusted-source note (7m: the source's functions run as the restricted role while copying), CHANGELOG (7c) | review; README examples are the CI commands | 13g, 13h |

13a, 13b, 13d, 13e and 13f share one branch, each depending on the one before. 13c can run beside 13b once 13a is in; it touches `init.ts`, `cli.ts` and `mcp.ts`, so it stays one slice and one PR. 13g and 13h can run in parallel after 13f. 13f changes CI, which is test infrastructure, so it needs the owner's explicit OK. 13e's real run creates a role on a local server, so it uses a throwaway role and removes it after.

### 13j. CI for the three databases

Service containers need a Linux runner ("you must use an Ubuntu runner", [docs](https://docs.github.com/en/actions/tutorials/use-containerized-services/use-docker-service-containers), *verified*), and today's job runs on `windows-latest` ([ci.yml:8-10](https://github.com/YitFei/worktree-switcher/blob/b116f9f/.github/workflows/ci.yml#L8-L10)). So a second job `db` on `ubuntu-latest` runs only `dist/test/db/*.test.js`, and the Windows job is unchanged.

```yaml
db:
  runs-on: ubuntu-latest
  services:
    postgres: { image: postgres:16, env: { POSTGRES_PASSWORD: ci-only }, ports: ["5432:5432"],
                options: --health-cmd pg_isready --health-interval 5s --health-retries 20 }
    mysql:    { image: mysql:8.4, env: { MYSQL_ROOT_PASSWORD: ci-only }, ports: ["3306:3306"],
                options: --health-cmd "mysqladmin ping -h 127.0.0.1" --health-interval 5s --health-retries 30 }
    mssql:    { image: mcr.microsoft.com/mssql/server:2022-latest,
                env: { ACCEPT_EULA: "Y", MSSQL_SA_PASSWORD: "Ci-only-1" }, ports: ["1433:1433"] }
  steps: checkout, setup-node 22, npm ci, npm run build,
         seed a source database per type (plain SQL, superuser),
         in a fixture repo with one dev script (no wts.json yet):
           wts db add postgres --mode run --from env:WTS_TEST_PG --write   (the init-first path)
           wts init --db mysql --resource mydb --from env:WTS_TEST_MY --write   (adds to the file)
           wts init --db mssql --resource msdb --from env:WTS_TEST_MS --write
         wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env   (twice; the 2nd prints only "unchanged")
         node --test dist/test/db/*.test.js
         env: WTS_TEST_PG=..., WTS_TEST_PG_CONTAINER=${{ job.services.postgres.id }}, ...
```

- Docker mode uses the service container id, `job.services.<id>.id` ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts), *verified*). The image's tools always match the server.
- Host mode: the Ubuntu 24.04 image has PostgreSQL 16 and MySQL 8.0 installed (services disabled) ([image readme](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md), *verified*). That is why the service is `postgres:16`. No sqlcmd is listed, so mssql CI covers docker mode only. Host mode for mssql is proven locally if sqlcmd is installed (*unknown*).
- Passwords in the workflow are throwaway values for throwaway containers in a public repo. Tests never print connection strings.
- Linux has no Windows user environment, so CI sets the `admin` variables in the job env and runs setup with `--no-save-env`. Setup then creates the roles with those passwords. The save path (7h) is unit-tested on the Windows job against a fake writer, and proven for real in 13e on a development machine.
- Health check for mssql via `/opt/mssql-tools18/bin/sqlcmd -C -Q "SELECT 1"` (*inferred*); alternatively a wait loop in the first step.
- Open: package.json has `"os": ["win32"]`. Whether `npm ci` on Linux refuses the root package is *unknown*; 13d checks it first.

## 14. Sources

wts code: [b116f9f](https://github.com/YitFei/worktree-switcher/tree/b116f9f). Binky: [a65cb54](https://github.com/andreisilva1/binky/tree/a65cb54), read from a local clone.

- PostgreSQL: [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html), [pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html), [CREATE DATABASE](https://www.postgresql.org/docs/current/sql-createdatabase.html), [DROP DATABASE](https://www.postgresql.org/docs/current/sql-dropdatabase.html), [ALTER DATABASE](https://www.postgresql.org/docs/current/sql-alterdatabase.html), [COMMENT](https://www.postgresql.org/docs/current/sql-comment.html), [predefined roles](https://www.postgresql.org/docs/current/predefined-roles.html), [libpq env](https://www.postgresql.org/docs/current/libpq-envars.html), [connection URIs](https://www.postgresql.org/docs/current/libpq-connect.html), [identifiers](https://www.postgresql.org/docs/current/sql-syntax-lexical.html), [CREATE ROLE](https://www.postgresql.org/docs/current/sql-createrole.html), [pg_hba_file_rules](https://www.postgresql.org/docs/current/view-pg-hba-file-rules.html), roles in [13](https://www.postgresql.org/docs/13/default-roles.html) and [14](https://www.postgresql.org/docs/14/predefined-roles.html).
- SQL Server: [CREATE LOGIN](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-login-transact-sql), [GRANT server permissions](https://learn.microsoft.com/en-us/sql/t-sql/statements/grant-server-permissions-transact-sql), [BACKUP](https://learn.microsoft.com/en-us/sql/t-sql/statements/backup-transact-sql), [RESTORE](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-transact-sql), [DROP DATABASE](https://learn.microsoft.com/en-us/sql/t-sql/statements/drop-database-transact-sql), [CREATE DATABASE](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-database-transact-sql), [SERVERPROPERTY](https://learn.microsoft.com/en-us/sql/t-sql/functions/serverproperty-transact-sql), [sp_addextendedproperty](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-addextendedproperty-transact-sql), [sqlcmd](https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-utility), [containers](https://learn.microsoft.com/en-us/sql/linux/quickstart-install-connect-docker), [copy-only](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/copy-only-backups-sql-server), [compression](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/backup-compression-sql-server), [identifiers](https://learn.microsoft.com/en-us/sql/relational-databases/databases/database-identifiers).
- MySQL 8.4 man pages: [mysqldump](https://github.com/mysql/mysql-server/blob/8.4/man/mysqldump.1), [mysql](https://github.com/mysql/mysql-server/blob/8.4/man/mysql.1) (dev.mysql.com refused the fetch).
- Docker: [exec](https://docs.docker.com/reference/cli/docker/container/exec/), [run](https://docs.docker.com/reference/cli/docker/container/run/), [postgres image](https://github.com/docker-library/docs/blob/master/postgres/content.md), [mysql image](https://github.com/docker-library/docs/blob/master/mysql/content.md).
- GitHub Actions: [service containers](https://docs.github.com/en/actions/tutorials/use-containerized-services/use-docker-service-containers), [postgres service](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers), [contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts), [Ubuntu 24.04 image](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md).
- Windows user environment: [SetEnvironmentVariable](https://learn.microsoft.com/en-us/dotnet/api/system.environment.setenvironmentvariable).
