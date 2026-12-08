# Handoff: database snapshots

## Where it stands

- Design revision 3 is approved (owner, 2026-12-08) and recorded in [README.md](README.md).
- **13a is built** ([PR #6](https://github.com/YitFei/worktree-switcher/pull/6), review [review-2026-12-08-13a.md](review-2026-12-08-13a.md)):
  - `ResourceConfig` is a union. A resource without `type` is a command resource, as before. A resource with `type` is a database resource, validated when wts.json loads, with every section 8 error tested word for word in `test/db-config.test.ts`.
  - `ResourceRecord` gains optional `kind`, `phase` and `db`. A record without `kind` is a command record, so old `resources.json` files keep working.
  - The `ResourceDriver` interface lives in `src/resource-driver.ts`. The command driver is in `src/commands/resource-command.ts`, moved from the old code with no change in behavior.
  - The flow in `src/commands/resources.ts` picks the driver through the `DRIVERS` table.
  - A typed resource loads, but its first create refuses with "database resources are not supported by this version of wts yet" and records nothing.
- **13b is built** (PR link in the next section once opened; branch `YitFei/bobtail`):
  - `src/db/driver.ts`: the database driver, registered as `database` in `DRIVERS`. Create: 2a checks (env vars, parse, name length, G4, G5, tools, G1 probe when `guard: "server"`, G2), 2b write-ahead `creating` record, 2c create + marker, 2d snapshot, 2e marker read back, 2f guarded rollback (dropped: record forgotten; drop failed: `removing`; refused: `refused`). Drop: G4, G5, then exists (gone: forget), refused-before (never drop), G3 marker, drop.
  - `src/db/guards.ts` (G3-G5, name folding), `src/db/dialect.ts` (the `Dialect` interface, `DIALECTS` registry, `docker port` lookup), `src/db/env-ref.ts` (`env:NAME`: process env, then HKCU\Environment), `src/db/redact.ts`.
  - `Store.id()`: `.git/wts/id`, 16 hex characters, created once.
  - Review M1: `ResourceDriver.create` takes a `record(rec | null)` hook; the flow is still the only writer of `resources.json`.
  - Review M2: `pendingDrop` (`removing`, `refused`, `creating`) feeds `pruneTargets`; `checkNotRemoving` blocks on `refused` always and on `creating` under the lock; a refused record is dropped never, only forgotten once gone (`DropOptions.refusedBefore`).
  - `wts prune` lists only; `--yes` drops (decision 7c, command resources too); `--dry-run` stays as an alias of no `--yes`.
  - No dialect is registered: a typed resource's first create stops with "postgres databases are not supported by this version of wts yet". The fake dialect lives in `test/db-driver.test.ts` only.
- Everything else is design only. The design was written against commit `b116f9f`, so check each file and line reference in the README against the current code before building.
- The database code is not verified by a real run. Every "verified" label in the README means "verified from documentation"; "inferred" and "unknown" items are settled by the CI jobs of slices 13d-13h.

## Next steps

Build in the order of the slices (README section 13), each about 200 lines with its own proof:

1. 13a: done (PR #6).
2. 13b: done (see above). What 13d must know:
   - A dialect is one object in `DIALECTS` (`src/db/dialect.ts`); the driver calls only its methods. Error messages may carry the connection string: the driver redacts them, but a dialect must still never put a password on argv.
   - mssql writes its marker after RESTORE (README 6c); the skeleton writes it before the snapshot. 13h needs a dialect flag or a second marker step for that.
   - G5's container check uses `docker port <c> <dockerPort>/tcp`; not yet run against a real container (13d proves it).
   - `values()` throws when the admin variable is not set (the url is computed when rendered).
3. 13c: `wts init --db` = `wts db add` (one function), MCP `wts_init` fields. Can run beside 13b once 13a is in.
4. 13d: postgres dialect (host and docker).
5. 13e: `wts db setup` frame and the postgres statement builder.
6. 13f: CI `db` job on ubuntu with a postgres service, POSIX `killTree`. Changes CI, so it needs the owner's explicit OK.
7. 13g (mysql) and 13h (mssql), in parallel after 13f.
8. 13i: README "Database snapshots" and "Hardening" sections, CHANGELOG entry for decision 7c (`prune` needs `--yes`).

13a, 13b, 13d, 13e and 13f share one branch, each depending on the one before.

## Open items

- Whether `npm ci` on Linux refuses the root package because of `"os": ["win32"]` (unknown; 13d checks first).
- MySQL facts not verified (README 9c).
- Whether the layer-3 agent hook is built is outside this repo (decision 7e).

## Decisions made

13b (reversible; details in the 13b PR "Decisions made"):
- A record refused once is never dropped by wts again, even when every guard passes later; prune and remove only check whether it is gone, then forget it (`refusedBefore`).
- G4 rule 4 at drop uses the current wts.json template only while wts.json still has the resource as a database resource; G4 rule 5 at drop compares the current admin connection with the recorded server.
- `DropResult` gained `refused`; `wts remove` fails (exit 1) with a refusal message when a guard refused.
- `wts prune` prints one line per resource (not one per worktree), with the driver's new `subject()`.
- In `ensureResources`, a `creating` record counts as missing outside the lock (wait for a live create), and as removing under it.


All in [README.md](README.md) sections 7 and 8: 7a-7e approved 2026-12-07, 7f-7l and 8a-8c approved with revision 3 on 2026-12-08.

13a (reversible; details in PR #6 "Decisions made"):
- `target` was added to the driver interface so that `liveSharer` stays generic.
- `describe` also feeds the "created" line.
- One extra load-time message: `resources.<name>.docker must be a container name`.
- The `name` checks run in this order: unknown token, then missing `{worktree}`, then the character set.
