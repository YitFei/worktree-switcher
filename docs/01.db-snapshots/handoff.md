# Handoff: database snapshots

## Where it stands

- Design revision 3 is approved (owner, 2026-12-08) and recorded in [README.md](README.md).
- **13a is built** ([PR #6](https://github.com/YitFei/worktree-switcher/pull/6), review [review-2026-12-08-13a.md](review-2026-12-08-13a.md)):
  - `ResourceConfig` is a union. A resource without `type` is a command resource, as before. A resource with `type` is a database resource, validated when wts.json loads, with every section 8 error tested word for word in `test/db-config.test.ts`.
  - `ResourceRecord` gains optional `kind`, `phase` and `db`. A record without `kind` is a command record, so old `resources.json` files keep working.
  - The `ResourceDriver` interface lives in `src/resource-driver.ts`. The command driver is in `src/commands/resource-command.ts`, moved from the old code with no change in behavior.
  - The flow in `src/commands/resources.ts` picks the driver through the `DRIVERS` table.
  - A typed resource loads, but its first create refuses with "database resources are not supported by this version of wts yet" and records nothing.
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
2. 13b, which must also do the following:
   - Register `database: <driver>` in `DRIVERS` in `src/commands/resources.ts`.
   - Add a create-time record hook to `ResourceDriver.create`, for example a `record(rec)` callback that the flow writes under the lock, for the write-ahead `creating` phase. The flow must stay the only writer of `resources.json`: no second writer in the driver (review M1).
   - Make `checkNotRemoving` and `pruneTargets` read `phase`. A `refused` record must block the start and be listed by prune (never dropped), and a `creating` record with no live lock holder counts as removing (README section 10). `dropResources` already records `phase: "refused"`, but nothing reads it yet (review M2). The "waiting for wts prune" message must change for a refusal.
   - Check the length limit of the database name (63 / 64 / 128) at create time, since it depends on the worktree.
   - Then 13b's own scope: database skeleton with a fake dialect (write-ahead phases, rollback, guards G2-G6, store id, `redact()`, `prune --yes`, `env:NAME` resolver).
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
