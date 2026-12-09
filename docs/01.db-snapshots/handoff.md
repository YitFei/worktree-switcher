# Handoff: database snapshots

## Where it stands

- Design revision 3 is approved (owner, 2026-12-08) and recorded in [README.md](README.md).
- **13a is built** ([PR #6](https://github.com/YitFei/worktree-switcher/pull/6), review [review-2026-12-08-13a.md](review-2026-12-08-13a.md)):
  - `ResourceConfig` is a union. A resource without `type` is a command resource, as before. A resource with `type` is a database resource, validated when wts.json loads, with every section 8 error tested word for word in `test/db-config.test.ts`.
  - `ResourceRecord` gains optional `kind`, `phase` and `db`. A record without `kind` is a command record, so old `resources.json` files keep working.
  - The `ResourceDriver` interface lives in `src/resource-driver.ts`. The command driver is in `src/commands/resource-command.ts`, moved from the old code with no change in behavior.
  - The flow in `src/commands/resources.ts` picks the driver through the `DRIVERS` table.
  - A typed resource loads, but its first create refuses with "database resources are not supported by this version of wts yet" and records nothing.
- **13b is built** ([PR #8](https://github.com/YitFei/worktree-switcher/pull/8)):
  - `src/db/driver.ts`: the database driver, registered as `database` in `DRIVERS`. Create: 2a checks (env vars, parse, name length, G4, G5, tools, G1 probe when `guard: "server"`, G2), 2b write-ahead `creating` record, 2c create + marker, 2d snapshot, 2e marker read back, 2f guarded rollback (dropped: record forgotten; drop failed: `removing`; refused: `refused`). Drop: G4, G5, then exists (gone: forget), refused-before (never drop), G3 marker, drop.
  - `src/db/guards.ts` (G3-G5, name folding), `src/db/dialect.ts` (the `Dialect` interface, `DIALECTS` registry, `docker port` lookup), `src/db/env-ref.ts` (`env:NAME`: process env, then HKCU\Environment), `src/db/redact.ts`.
  - `Store.id()`: `.git/wts/id`, 16 hex characters, created once.
  - Review M1: `ResourceDriver.create` takes a `record(rec | null)` hook; the flow is still the only writer of `resources.json`.
  - Review M2: `pendingDrop` (`removing`, `refused`, `creating`) feeds `pruneTargets`; `checkNotRemoving` blocks on `refused` always and on `creating` under the lock; a refused record is dropped never, only forgotten once gone (`DropOptions.refusedBefore`).
  - `wts prune` lists only; `--yes` drops (decision 7c, command resources too); `--dry-run` stays as an alias of no `--yes`.
  - No dialect is registered: a typed resource's first create stops with "postgres databases are not supported by this version of wts yet". The fake dialect lives in `test/db-driver.test.ts` only.
- **13c is built** (branch `YitFei/task-827d8de1ac49-worker-setup`, draft PR into main; built beside 13b from main at `dc9e6d5`):
  - `wts init --db T` and `wts db add T` are one path: the CLI maps both to `dbOptions()` (`src/db/add.ts`) and `proposeInit(cwd, { mode, db, overwrite })`, and prints with one `printInit`. MCP `wts_init` calls the same two functions with the same fields.
  - `proposeInit` implements every row of the 8a table and now owns the "--mode run or --mode proxy is required" refusal (moved from `cli.ts`). It still accepts the old `proposeInit(cwd, mode)` form.
  - `addDatabase(candidate, db, facts, ctx)` is pure; `proposeInit` reads the `--from` variable and runs `docker ps` only when that variable is set and `--docker` is not given. The result goes through `parseConfig`, so section 8 errors come out as at load time.
  - `formatConfig` prints `resources` like `services` (one line per entry) and keeps the key order; today's init output is byte-identical to main (checked against a build of `dc9e6d5`).
  - `writeInit(p, { overwrite })`: a database proposal on an existing wts.json writes without `--overwrite`; after it the CLI prints `next, once per machine: wts db setup`, MCP tells the agent to ask the user to run it in a terminal.
  - Tests: `test/db-add.test.ts`.
  - Review B1 fixed ([review-2026-12-08-13c.md](review-2026-12-08-13c.md)): `sourceOf()` takes host, port and database only from an unambiguous parse (URI: the whole string and the part after its last `@` must agree; key=value: quoted values, no repeated key, no stray segment) and each field must pass a strict pattern. Anything else is "unreadable": no name default, no container lookup, and a note that names only the variable. Not a redactor: the secret is never read into a field, so 13b's `redact()` is not duplicated.
- **13d is built** ([PR #9](https://github.com/YitFei/worktree-switcher/pull/9), draft):
  - `src/db/postgres.ts`: the postgres dialect, registered in `DIALECTS`. Statement builders in `sql` (exists, create, `COMMENT ON DATABASE` marker, marker read with `shobj_description`, drop with optional `WITH (FORCE)`, the G1 probe), `ident`/`literal` quoting, `probeVerdict` (superuser; owner or member of the owner's role; CREATEROLE before 16). Every statement goes to `psql -X -f -` on stdin; the password only in `PGPASSWORD`. Snapshot: `pg_dump -Fc --no-owner --no-privileges --lock-wait-timeout=30000` piped into `pg_restore --no-owner --no-privileges --single-transaction --exit-on-error`. `checkTools`: psql, pg_dump, pg_restore present, pg_dump major >= server major.
  - Docker mode: the same tools inside the container (`docker -H <checked local endpoint> exec -i -e PGPASSWORD ... <c> [env -u <container PG* names>] ...`, `-h 127.0.0.1 -p dockerPort`), so nothing is installed on the host. `src/db/docker.ts` owns every docker call (review B5).
  - `src/db/run-tool.ts`: `tools.run` / `tools.pipe`, spawn without a shell, timeout with `killTree`; replaced by tests.
  - `src/db/conn-string.ts`: the one connection-string parser (`parseConnString`, `replaceDatabase` for `{db.url}`). 13c's `sourceOf` now calls it (handoff open item closed); its strict-parse rules are unchanged, and a repeated user or password key now also makes the string unreadable.
  - 13b review M7 done: with `guard: "server"`, the G1 probe also runs before every drop (after the gone / refused-before checks, before the marker). A role that can drop the source makes the drop `failed` (record kept, `wts prune --yes` retries), not `refused` (see Decisions made).
  - Real run on 2026-12-08 against the local `insighthub-postgres-1` (postgres 16.13), docker mode only, throwaway `wts_src_<id>` and `wts_t13d_*_<id>` roles: create, remove, prune, every refusal, checksum unchanged, cleanup to zero. Output in PR #9.
- **13e is built** ([PR #10](https://github.com/YitFei/worktree-switcher/pull/10), draft):
  - `wts db setup [--resource KEY] [--superuser-env NAME] [--print-sql] [--no-save-env]` in `src/commands/db.ts`: `planDbSetup` (8b1: config and env only, no connection; no wts.json or no typed resource gives `NO_DATABASE`, the 8b1 text word for word) and `applyDbSetup` (G5 on the source's server, 8b2 tools, 8b3 superuser, 8b4 steps, 8b5 save, 8b6 G1 probe as the role, 8b7 warnings). Both return lines and print nothing; `cli.ts` prints. `superuserFrom`: `--superuser-env` reads only the process environment, else a hidden prompt on a terminal, else "pass --superuser-env NAME, set only for this command".
  - The dialect gains an optional `setup` (`DialectSetup` in `dialect.ts`): `toolVersions`, `inspect` (read-only as the superuser), `plan` (pure builder), `execute`, `warnings`, `printSql`. Postgres: `setupSql`, `pgSetupState`, `pgSetupPlan`, `pgSetupWarnings`, `pgPrintSql` in `postgres.ts`; the probe at 8b6 is the same `canDropSource` create runs. The superuser session gets the same `PGOPTIONS` pin (search_path, role=none) and UTF8 as every pg tool, and runs through the same `tools.run` / docker target.
  - `src/db/scram.ts`: the SCRAM-SHA-256 verifier (7i), checked against the RFC 7677 example; `scramMatches` lets a second run say "unchanged" for the password. `replaceCredentials` in `conn-string.ts` builds the role's connection from `from`; `envSources.saveUserEnv` (`env-ref.ts`) writes it to HKCU through PowerShell, value on stdin.
  - 13d review M14, as fixed after the 13e review: `wts prune --forget-refused` drops nothing and forgets a refused record only when its worktree no longer exists (the line names what may still stand) or when the driver's read-only `confirmGone` finds the copy absent on the recorded server and engine (the container may have been recreated, so only the engine ID is compared; one catalog read by name). Any other refused record is kept, and the command exits 2 saying why. `--dry-run` lists and changes nothing (review M16). M15: `isLocalDockerEndpoint` accepts only `unix:///<path>` not starting with `/` and without `\`.
  - Real run on 2026-12-08 against `insighthub-postgres-1` (docker mode), throwaway `wts_src_<id>`, role `wts_wts_src_<id>`, variable `WTS13E_ADMIN_<id>`: setup twice (second all "unchanged"), `--print-sql`, a password-checked login over the container's network address (right password reads the source, wrong one refused), G1 as the role, create and remove a copy, cleanup to the same role and database lists as before and the variable gone. Output in PR #10.
- **13f is built** ([PR #11](https://github.com/YitFei/worktree-switcher/pull/11), draft): the CI `db` job (`.github/workflows/ci.yml`) on ubuntu-24.04 with a `postgres:16` service that checks every password (scram-sha-256 for local and host, no trust line). The Windows `test` job is unchanged.
  - `test/ci/postgres.sh` runs wts as a person would: a fixture repo with no wts.json, `wts db add postgres --mode run --from env:DEV_DB_URL` (proposal, then `--write`, docker mode) plus a second resource in host mode; the 13e B9 attack; `wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env` twice (second run only "unchanged"); a copy in docker mode and one in host mode for a worktree whose path carries the 13d B3 payload (both have the source's 1000 rows, owned by `wts_app`); G1 as `wts_app` (DROP, RENAME, SET, OWNER, COMMENT refused, on the host and inside the container); prune lists, `--yes` drops both; a wrong admin password refused by the server; the source checksum unchanged.
  - `test/db-live-postgres.test.ts` (runs only with `WTS_TEST_PG_LIVE=1`): the `test/fixtures/pg-payloads.ts` payloads through `literal()` and the marker against the real server, with `standard_conforming_strings` on and off and each client encoding with `backslash_quote = on`, plus two tests that show it can say no; the 13d B3/B4/B7 create cycle in host and docker mode on a database with shadows, a stored role, GBK and `standard_conforming_strings` off; the G1 probe; password delivery in host and docker mode (right one works, wrong or missing one refused and not printed).
  - `src/platform/posix.ts`: `killTreePosix` (SIGSTOP the tree, re-read `ps`, SIGKILL, SIGCONT), used by `tools.run` on Linux and macOS; tested in `test/kill-tree.test.ts` (pure tree walk everywhere, real kills on POSIX).
  - Credentials: `DEV_DB_URL` and `WTS_DB_URL` are throwaway literals in the job env (GitHub masks URL credentials, shown `***`). The service's `POSTGRES_PASSWORD` is printed by GitHub's own `docker create` line, so it is only a bootstrap: the first step makes a random superuser password, masks it, sets it over stdin, checks the bootstrap one is refused, and exports `WTS_CI_SUPERUSER` through `GITHUB_ENV`.
- Everything else is design only. The design was written against commit `b116f9f`, so check each file and line reference in the README against the current code before building.
- The database code is not verified by a real run. Every "verified" label in the README means "verified from documentation"; "inferred" and "unknown" items are settled by the CI jobs of slices 13d-13h.

## Next steps

Build in the order of the slices (README section 13), each about 200 lines with its own proof:

1. 13a: done (PR #6).
2. 13b: done (PR #8). What 13d must know:
   - A dialect is one object in `DIALECTS` (`src/db/dialect.ts`); the driver calls only its methods. Error messages may carry the connection string: the driver redacts them, but a dialect must still never put a password on argv.
   - mssql writes its marker after RESTORE (README 6c); the skeleton writes it before the snapshot. 13h needs a dialect flag or a second marker step for that.
   - G5's container check uses `docker port <c> <dockerPort>/tcp`; proven against a real container in 13d's run (a port it does not publish is refused).
   - `values()` throws when the admin variable is not set (the url is computed when rendered).
   - 13b known limits from the review (not fixed): M1 with `from` not set at drop, G4 rule 1 checks only the recorded source (G3 and G1 still hold); M2 a create whose rollback was refused says "stays recorded for `wts prune`" instead of "needs a person"; M5 `Store.id()` creates a new id at drop when `.git/wts/id` is missing, so every copy is then refused (safe, needs a person); M6 `redact()` regex shows the part of a URI password after an `@`, and a `Password=` value after a space (exact resolved secrets are masked first). M7 (done in 13d: the G1 probe runs at drop too); M8 renaming the admin variable in wts.json (same value) makes every existing copy refused, so each needs a person (restore the old name before removing them).
3. 13c: built (see above). Container detection was tested with fake `docker ps` output only; no real container run on the build machine (Docker was not running).
4. 13d: built (see above). Host mode is unit-tested only: this machine has no postgres client tools on PATH. 13f's CI job runs host mode on ubuntu.
5. 13e: built (see above). What 13f-13h must know:
   - CI runs `wts db setup --superuser-env WTS_CI_SUPERUSER --no-save-env` with the admin variable set in the job env; setup then sets the role's password from that variable.
   - mysql and mssql add a `setup` object to their dialect; the flow, the report, the G8 static test pattern (`test/db-setup.test.ts`) and the 8b1 refusals are shared.
   - The verifier and `docker exec -e PGPASSWORD` with a password the server checks are proven (the run logged in over the container's network address, where `pg_hba.conf` asks for scram-sha-256). wts's own calls still connect to 127.0.0.1, which the image trusts, so a password-checked run of wts itself is 13f's (its CI postgres service is reached over the network).
6. 13f: built (see above). What 13g/13h must know:
   - Add a service and a `test/ci/<engine>.sh` next to `postgres.sh` in the same `db` job (README 13j); `npm ci --force` is needed on Linux because `package.json` says `"os": ["win32"]` (EBADPLATFORM without it, first 13f run).
   - GitHub prints a service's `env` values in its `docker create` line; a root password there must be a bootstrap that the first step replaces with a random masked one, as for postgres.
7. 13g (mysql) and 13h (mssql), in parallel after 13f.
8. 13i: README "Database snapshots" and "Hardening" sections, CHANGELOG entry for decision 7c (`prune` needs `--yes`). Note for 13i (decision 7m): say that the source is treated as trusted development data and its functions run as the restricted role while copying, and that `guard: "wts"` no longer allows a superuser admin at create.

13a, 13b, 13d, 13e and 13f share one branch, each depending on the one before.

## Open items

- 13e known limits (not fixed):
  - The superuser prompt (hidden password, raw mode) is not unit-tested and was not used in the real run (`--superuser-env` was); try it once by hand in a terminal.
  - `--print-sql` needs no superuser and so cannot know the role's current state: it prints every statement with the condition it runs under, not the exact list a run would execute.
  - Setup checks tools are present (8b2) but not `pg_dump` major >= server major; create still checks that (host mode only matters).
  - Saving to the user environment is Windows only; elsewhere setup refuses and says to set the variable and pass `--no-save-env`.
  - In the real run the pg_dump client was found in the container, so 8b2's host-mode install hint ran only in unit tests.
  - The `GRANT CONNECT` step runs only when the role may not connect to the source (checked with `has_database_privilege`, and for a new role whether PUBLIC has CONNECT through `aclcontains`); the PUBLIC branch was not exercised on a server with CONNECT revoked.

- 13d known limits (not fixed):
  - A refused record retried by `wts prune --yes` nests its reason each time ("refused before (refused before (...))"): 13b's `refusedBefore` message wraps the stored `dropError`. Cosmetic; seen in 13d's real run.
  - G5.3's message lists a port twice when docker publishes it on IPv4 and IPv6 ("published on 5432, 5432"). Cosmetic.
  - `tools.pipe` timeout kills the local `docker exec`; the pg_dump inside the container may run on until it notices the closed pipe (inferred).
  - Host mode and the client/server version check ran only against stubbed tools (no host client tools on this machine). For B3 this means the host-mode `dropEnv` path (inherited `PGOPTIONS` / `PGCLIENTENCODING` removed) is unit-tested (`toolEnv`) but not run against a server; docker mode was proven on a real server.
  - The G1 probe flags CREATEROLE only before postgres 16 (inferred: postgres 16 changed CREATEROLE so it no longer grants membership in any role; recalled, not checked against the docs or a 15 server here). The 13d review checked the 16 case of a CREATEROLE role that created the owner role: the probe catches it.
  - Review M12: under `guard: "server"`, when the recorded source no longer exists, the G1 probe at drop throws ("source database ... not found"), the drop is `failed`, and every `wts prune --yes` retry fails the same way, so copies of a removed source cannot be dropped by wts. Fail-safe (nothing is dropped wrongly). A possible fix: a missing source cannot be dropped, so the drop may go on to the marker check.
  - B4/B5/M13 real run (2026-12-08, `insighthub-postgres-1`): docker mode only. Host mode's `PGOPTIONS` pin is unit-tested (`toolEnv`), not run against a server (no host client tools). B5 was shown with a fake remote context in a temporary `DOCKER_CONFIG`, not a real remote engine.
  - G5.4 binds a copy to its container ID, so a container that is recreated (for example `docker compose down` and `up`, the same volume) makes every existing copy in it refused: each then needs a person (`wts prune` lists it, never drops it). Safe, and a cost of binding to the container; a person can drop such a copy by hand after checking it, then `wts prune --forget-refused` forgets the record (13e, review M14).
  - B5/B8/B7/B6 real run (2026-12-08, `insighthub-postgres-1`): only one Docker engine on this machine, so "another engine" was shown with a record carrying another engine ID, not a second daemon; the remote pipe was refused before docker dialed it. The B6 restore ran as a restricted throwaway role (CREATEDB, `pg_read_all_data`); that the CHECK function runs as that role is shown by an insert into the copy, not by capturing its NOTICE during the restore.
  - `PGPASSWORD` delivery in docker mode: proven in 13f's CI job (the service checks passwords on 127.0.0.1 inside the container too).
  - Host mode (and its `dropEnv` / `PGOPTIONS` pins): run against a real server in 13f's CI job.
- 13c known limits from the review (not fixed): M1 `wts init` without `--mode` outside a git repo now says "not inside a git worktree" (exit 1) instead of the mode refusal; M2 container detection tested on fake `docker ps` output only (13d: `listContainers` + `findContainer` on this machine's real `docker ps` found `insighthub-postgres-1` for localhost:5432 and `bnp_mysql` for localhost:7500 with inner port 3306; read-only, output in PR #9); M3 `wts db add postgres --db mysql` ignores `--db` instead of refusing it.
- Key=value with an unquoted `;` followed by `Database=` inside a password (and no real `Database` key) is read the way the format defines it (as a database), so that fragment could become the proposed name. ADO.NET reads it the same way; quoting the value avoids it.

- 13c's `wts db add` refuses any other `wts db` subcommand; 13e adds `setup` to the same `case "db"` in `cli.ts`.

- `npm ci` on Linux refuses the root package because of `"os": ["win32"]` (EBADPLATFORM, 13f's first CI run); the `db` job uses `npm ci --force`. Whether `npm install -g` of the published package works on Linux or macOS is not checked.
- 13f known limits: the CI job is postgres 16 only (the G1 probe's pre-16 CREATEROLE branch is not run against a 15 server); the superuser prompt is still untested (CI uses `--superuser-env`).
- MySQL facts not verified (README 9c).
- Whether the layer-3 agent hook is built is outside this repo (decision 7e).

## Decisions made

13b (reversible; details in the 13b PR "Decisions made"):
- A record refused once is never dropped by wts again, even when every guard passes later; prune and remove only check whether it is gone, then forget it (`refusedBefore`).
- G4 rule 4 at drop uses the current wts.json template only while wts.json still has the resource as a database resource; G4 rule 5 at drop compares the admin connection with the recorded server.
- Review B2 (2026-12-08): `ensureResources` computes values only for resources in the current wts.json. A record of a resource wts.json dropped or renamed does not block the start; `wts remove` / `wts prune --yes` keep it (`failed`, no server call) until wts.json has the resource again.
- Review B1 (2026-12-08): the admin connection (the role that drops, and `{db.url}`) comes only from the current wts.json `admin`. A record whose `db.adminEnv` differs is refused; a wts.json without the resource makes the drop `failed` (retried by prune), never read from the record.
- `DropResult` gained `refused`; `wts remove` fails (exit 1) with a refusal message when a guard refused.
- `wts prune` prints one line per resource (not one per worktree), with the driver's new `subject()`.
- In `ensureResources`, a `creating` record counts as missing outside the lock (wait for a live create), and as removing under it.

13e (reversible; details in PR #10 "Decisions made"):
- M14: an explicit `wts prune --forget-refused`, never with `--yes`. After the 13e review (Codex, blocking) it forgets only what cannot make wts lose a live copy: records of worktrees that no longer exist, and records whose copy is confirmed gone on the recorded engine. That check reads the catalog of the current container by name (engine ID compared, container ID not), and is never a drop.
- B9 (owner decision 7n, README): setup changes only a role it created. `CREATE ROLE` and `COMMENT ON ROLE ... 'wts-role:v1:{"role":...,"by":"wts db setup"}'` run in one transaction; an existing role whose comment is not exactly that marker is refused by name (exit 2) before any statement. The marker check comes before the G8.4 checks. Real run 2026-12-08 (`insighthub-postgres-1`, id `cf3e6f`): the review's attack refused and the role unchanged; a pre-existing `wts_<source>` refused; a new role created with the marker, second run unchanged; cleanup to the same role and database lists.
- `--print-sql` runs nothing and needs no superuser: it prints every statement with its condition, so a person can read the SQL before giving a superuser password.
- `--superuser-env NAME` reads only the process environment, never the saved user environment, so a superuser string saved by accident is not picked up.
- The superuser string must point at the `from` server (host and port); its database is ignored and setup connects to the source (row security is read there).
- An existing role is refused (G8 rule 4) when it is a superuser, owns the source or is a member of its owner's role, has CREATEROLE before 16 (as the G1 probe), or is a member of `pg_read_all_data` without inheriting it; setup never revokes.
- A generated password is 32 random bytes in base64url, so it needs no quoting in a URI or a Key=Value string.
- CHANGELOG lines for `wts db setup` and `--forget-refused` are left to 13i with the rest of the feature, as in 13a-13d.

13d (reversible; details in PR #9 "Decisions made"):
- G1 at drop (M7) gives `failed`, not `refused`: the copy's ownership is not in question, only the role; once the admin role is fixed, `wts prune --yes` drops it. A refused record would need a person forever.
- One connection-string parser for every type (`conn-string.ts`), used by 13c's `sourceOf` and the dialect, so there is no second parser.
- Review M11 (fixed, treated as blocking by Eren): `literal()` writes `E'...'` with `\` and `'` doubled, which means the same whatever `standard_conforming_strings` is, and refuses control characters; `ident()` accepts only database-name characters (`a-z 0-9 _ $ . -`); G4 rule 0 (`guard:G4.0`) refuses a record whose database or source is not such a name, before any server call. mysql (13g) has the same backslash rule and must reuse the name check.
- Review B3 (fixed): client encodings whose second byte can be `\` (GBK, BIG5, SJIS) with `backslash_quote = on`. Two fixes, each enough alone: (1) every pg tool runs with `PGCLIENTENCODING=UTF8` and `PGOPTIONS` empty (`pgEnv`, passed into the container with `-e`), and in host mode every inherited `PG*` variable is dropped (`ToolCall.dropEnv`), so neither the caller's environment nor `ALTER ROLE ... SET client_encoding` sets the session's encoding; (2) `literal()` accepts only printable ASCII, and `formatMarker` writes non-ASCII as JSON `\uXXXX`, so every statement is plain ASCII. Dropping inherited `PG*` also drops a user's `PGSSLMODE` or service file for these local connections (accepted: G5 allows only local servers).
- Review B4 (fixed): a database owner could `ALTER DATABASE ... SET search_path = public, pg_catalog` and shadow `current_setting`, which wts then ran as the admin role. Every pg tool now starts with `PGOPTIONS=-c search_path=pg_catalog` (`PG_OPTIONS` in `pgEnv`; a startup option beats database and role settings), and every function, type (`::pg_catalog.text`) and catalog in the statements is written `pg_catalog.x`. Operators (`||`, `=`) are not written `OPERATOR(pg_catalog.x)`: the pinned search_path covers them, and `test/db-isolation.test.ts` checks both. `pg_dump` and `pg_restore` get the same option; the real run restored a snapshot with it.
- Review B5 (fixed): docker's endpoint comes from `DOCKER_HOST`, `DOCKER_CONTEXT` and the current context in `DOCKER_CONFIG`; G5.2 checked `DOCKER_HOST` only. wts now asks docker itself (`docker context inspect --format {{.Endpoints.docker.Host}}` with the caller's environment), refuses anything but `npipe://` or `unix://` (and refuses when docker cannot tell, e.g. an unknown context), then passes that endpoint with `-H` on every docker call (`port`, `inspect`, `exec`, `ps` in `wts init`) and removes `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_TLS*` and `DOCKER_CERT_PATH` from the docker client's environment, so a later command cannot reach another engine. The endpoint is resolved again for the tools (`dockerTarget`, set on `Conn` by the driver after G5); a tool call in docker mode without it does not start.
- Review M13 (fixed): `docker exec` gives the tool the container's own environment. The driver reads the container's variable names (`docker inspect`, names only, never values) and every tool runs as `env -u NAME ... <tool>` for each `PG*` name wts does not pass with `-e` (on `insighthub-postgres-1`: `PG_MAJOR`, `PG_VERSION`, `PGDATA`; harmless to clear). Variables a `docker exec` adds that are not in the image config (none known) would not be listed.
- Review B5, second round, and B8 (fixed): an address does not name an engine (a second local engine behind another context; `npipe:////<host>/pipe/...` opened over SMB). `isLocalDockerEndpoint` accepts only `npipe:////./pipe/<name>` and `unix:///<path>`, and the record binds a docker copy to the daemon: `dockerEngineId` (`docker info` ID) and `dockerContainerId` (full container ID) are written at create, and every later use (drop, prune, G1 at drop) refuses before any `docker exec` when either differs or is missing (`DockerMismatch`, a refusal, not a retryable failure; guard:G5.4). Docker Desktop's two pipes reach the same engine (same ID), so switching between them is accepted.
- Review B7 (fixed): `role` stored on a database or role made the session act as another role. `PG_OPTIONS` is now `-c search_path=pg_catalog -c role=none`; the probe also returns `session_user` and `current_user`, and `probeVerdict` returns a reason (refuse) when either is not the admin role or the answer has another shape, so only a full answer can pass.
- Review B6 (fixed, owner's decision 7m): the G1 probe runs at every create, `guard: "wts"` included; a superuser admin or one that can drop or alter the source is refused before the write-ahead record. The G1 create test no longer expects `guard: "wts"` to skip the probe (stricter).
- Setting-dependent quoting came up twice (M11, B3), so `test/db-quoting.test.ts` replays the reviewers' payloads through `literal()` and the marker and reads each statement's bytes as the server's lexer would in UTF8, GBK, BIG5 and SJIS; it runs in every CI build without a server. 13f should run the same payloads against its real postgres (with `standard_conforming_strings` on/off and each encoding with `backslash_quote = on`), and 13g the same for mysql.
- Statements go to psql on stdin, never `-c`, so no SQL quoting passes through Windows argv rules.
- The maintenance database for statements is the admin string's own database, or `postgres` when that is the target.
- `pg_dump --lock-wait-timeout` is 30 s (the design says "fail fast"; no value was given).
- The G1 probe also flags CREATEROLE on servers before 16 (a CREATEROLE role could join the owner's role there).

13c (reversible; details in the 13c PR "Decisions made"):
- No `--name` and no `--from` value to propose one: the step leaves `name` out, so the section 8 error "resources.db.name must contain {worktree}" is the refusal (no extra message).
- New messages of the step, not in section 8: "--from env:NAME is required ...", "--env needs --service", "--service needs --env VAR ...", "wts db add needs a type ...", and "<flag> needs --db" for every database flag (the design names only `--from`).
- Container detection: several matching containers means host mode with a note naming them; a non-local `--from` host skips detection.
- The written resource has only `type`, `from`, `name`, `admin`, a detected or given `docker`, and the other fields only when given.

All in [README.md](README.md) sections 7 and 8: 7a-7e approved 2026-12-07, 7f-7l and 8a-8c approved with revision 3 on 2026-12-08.

13a (reversible; details in PR #6 "Decisions made"):
- `target` was added to the driver interface so that `liveSharer` stays generic.
- `describe` also feeds the "created" line.
- One extra load-time message: `resources.<name>.docker must be a container name`.
- The `name` checks run in this order: unknown token, then missing `{worktree}`, then the character set.
