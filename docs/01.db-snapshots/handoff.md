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
- Everything else is design only. The design was written against commit `b116f9f`, so check each file and line reference in the README against the current code before building.
- The database code is not verified by a real run. Every "verified" label in the README means "verified from documentation"; "inferred" and "unknown" items are settled by the CI jobs of slices 13d-13h.

## Next steps

Build in the order of the slices (README section 13), each about 200 lines with its own proof:

1. 13a: done (PR #6).
2. 13b: done (PR #8). What 13d must know:
   - A dialect is one object in `DIALECTS` (`src/db/dialect.ts`); the driver calls only its methods. Error messages may carry the connection string: the driver redacts them, but a dialect must still never put a password on argv.
   - mssql writes its marker after RESTORE (README 6c); the skeleton writes it before the snapshot. 13h needs a dialect flag or a second marker step for that.
   - G5's container check uses `docker port <c> <dockerPort>/tcp`; not yet run against a real container (13d proves it).
   - `values()` throws when the admin variable is not set (the url is computed when rendered).
   - 13b known limits from the review (not fixed): M1 with `from` not set at drop, G4 rule 1 checks only the recorded source (G3 and G1 still hold); M2 a create whose rollback was refused says "stays recorded for `wts prune`" instead of "needs a person"; M5 `Store.id()` creates a new id at drop when `.git/wts/id` is missing, so every copy is then refused (safe, needs a person); M6 `redact()` regex shows the part of a URI password after an `@`, and a `Password=` value after a space (exact resolved secrets are masked first). M7 there is no G1 probe at drop: when both wts.json `admin` and the record name the source owner's variable, the drop runs as the owner (G4 and G3 still hold); the probe at drop is planned with 13d, owner's call; M8 renaming the admin variable in wts.json (same value) makes every existing copy refused, so each needs a person (restore the old name before removing them).
3. 13c: built (see above). Container detection was tested with fake `docker ps` output only; no real container run on the build machine (Docker was not running).
4. 13d: postgres dialect (host and docker).
5. 13e: `wts db setup` frame and the postgres statement builder.
6. 13f: CI `db` job on ubuntu with a postgres service, POSIX `killTree`. Changes CI, so it needs the owner's explicit OK.
7. 13g (mysql) and 13h (mssql), in parallel after 13f.
8. 13i: README "Database snapshots" and "Hardening" sections, CHANGELOG entry for decision 7c (`prune` needs `--yes`).

13a, 13b, 13d, 13e and 13f share one branch, each depending on the one before.

## Open items

- 13c known limits from the review (not fixed): M1 `wts init` without `--mode` outside a git repo now says "not inside a git worktree" (exit 1) instead of the mode refusal; M2 container detection tested on fake `docker ps` output only (13d's real run should cover one detected container); M3 `wts db add postgres --db mysql` ignores `--db` instead of refusing it.
- Key=value with an unquoted `;` followed by `Database=` inside a password (and no real `Database` key) is read the way the format defines it (as a database), so that fragment could become the proposed name. ADO.NET reads it the same way; quoting the value avoids it.

- 13c and 13b both need a connection-string parser. 13c added a minimal `sourceOf()` in `src/db/add.ts` (host, port, database only, for the proposal). When 13d adds the dialect parser, `sourceOf` should call it instead of keeping a second one.
- 13c's `wts db add` refuses any other `wts db` subcommand; 13e adds `setup` to the same `case "db"` in `cli.ts`.

- Whether `npm ci` on Linux refuses the root package because of `"os": ["win32"]` (unknown; 13d checks first).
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
