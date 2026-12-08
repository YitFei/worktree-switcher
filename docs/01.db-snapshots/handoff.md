# Handoff: database snapshots

## Where it stands

- Design revision 3 is approved (owner, 2026-12-08) and recorded in [README.md](README.md).
- **No code exists yet.** The design was written against commit `b116f9f` of `main`; the repo has moved on (0.2.0 added `new env`, resources, `remove` and `prune`), so check each file and line reference in the README against the current code before building.
- Nothing is verified by a real run. Every "verified" label in the README means "verified from documentation"; "inferred" and "unknown" items are settled by the CI jobs of slices 13d-13h.

## Next steps

Build in the order of the slices (README section 13), each about 200 lines with its own proof:

1. 13a: config union, record fields, driver interface; command resources move into the command driver, behavior unchanged.
2. 13b: database skeleton with a fake dialect (write-ahead phases, rollback, guards G2-G6, store id, `redact()`, `prune --yes`, `env:NAME` resolver).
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

All in [README.md](README.md) sections 7 and 8: 7a-7e approved 2026-12-07, 7f-7l and 8a-8c approved with revision 3 on 2026-12-08.
