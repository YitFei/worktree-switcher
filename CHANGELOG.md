# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.1] - 2026-12-21

### Added
- `services.<name>.oneShot` in wts.json: commands that exit on their own (an app's migrate run, e.g.
  `"oneShot": ["dotnet run --project src/Api --migrate"]`). The `wts hook` lets exactly
  `wts env <service> -- <that command>` through, per command segment, so a migrate run is no longer
  refused as a dev server. Default: none. `npm run dev`, `vite`, `dotnet run` / `dotnet watch` for the server,
  an extra argument, another service's command and a migrate run chained with a server start stay blocked.

## [0.3.0] - 2026-12-18

### Added
- `{db.dotnet}`: a database resource's value in the Key=Value form .NET reads (Npgsql, SqlClient,
  MySqlConnector), next to `{db.url}`, e.g. `"ConnectionStrings__License": "{db.dotnet}"` gives
  `Host=...;Port=...;Database=...;Username=...;Password=...` (SQL Server `Server=host,port;...;User Id=...`,
  MySQL `Uid=...;Pwd=...`). A password with `;`, quotes, `=` or spaces is quoted. Computed when used,
  never stored. A .NET service no longer needs app code to turn the `postgresql://` URI into key=value.

### Changed
- `wts env` (listing), `wts port` and the `wts_port` MCP tool mask passwords: a database password
  in a listed value or connection string is shown as `***`, so it no longer lands in a terminal, a log or an
  agent's context. `wts env <service> --dotenv` and `wts env <service> -- <command>` still give the real
  values (for a file or a process).

## [0.2.1] - 2026-12-11

### Fixed
- `wts prune --yes` / `wts remove` under `guard: "server"`: when a copy's source database no longer
  exists, the drop is no longer stuck on "source database ... not found". The G1 probe at drop still
  checks the admin role (superuser, global rights, server roles, session), and when wts.json's
  `from` now names another database (a renamed or replaced source) that one is probed too and must
  exist; then the marker check and every other guard run as before. Without a readable `from`, the
  recorded source must still exist. Create and `wts db setup` still stop on a missing source.
  PostgreSQL, MySQL and SQL Server.
- `wts db setup`: when the refused role (user, login) is the default `wts_<source>`, the advice no
  longer says to remove the admin variable (that led back to the same refusal); it says to name a
  new role in the admin variable, which setup then creates.
- `wts db setup`'s superuser prompt reads both answers in raw mode: the user name is echoed as typed,
  the password not at all; Backspace, Enter, and Ctrl+C or the end of input (cancels, exit 2, before
  any connection as the superuser) are handled the same on every terminal.

### Changed
- README "Database snapshots": people run `wts db setup` with no flag, in their own terminal and
  never through a coding agent, and type the superuser at the hidden prompt; it is never stored.
  `--superuser-env NAME` stays, for CI and scripted setups only, with the variable set for that one
  shell and removed after, never saved as a user variable. The "Try it" steps no longer put the
  superuser in `WTS_SUPERUSER`.

## [0.2.0] - 2026-12-10

### Added
- Per-worktree env: services in wts.json take an optional `env` map whose values are templates
  (`{worktree}`, `{self.port}`, `{<service>.port}`). Run mode sets it on the services wts starts;
  in proxy mode it uses the worktree's assigned ports, so several worktrees can run and be tested
  at once, each frontend talking to its own backend. Unknown tokens are an error when wts.json loads.
- `wts env [service] [--dotenv]` prints the values; `wts env <service> -- <command>` runs a command
  with them. Proxy-mode start hints use it, and `wts port` / the `wts_port` MCP tool show the env.
- Per-worktree resources: wts.json takes an optional `resources` map, each with a `create` and a
  `drop` command (templates). `create` runs once per worktree before its services first start;
  the `NAME=value` lines it prints become `{<resource>.NAME}` in the env. A failed `create` stops
  the start; a failed `drop` is kept for `wts prune`. A resource another live worktree uses too
  (same values or same drop command) is never dropped.
- `wts remove [worktree] [--delete-worktree]`: stop a worktree's services, drop its resources and
  forget its ports (and optionally delete the git worktree, refusing one with changes before
  anything is dropped).
- `wts prune [--dry-run]`: drop the resources of worktrees that no longer exist, retry failed drops,
  forget their ports.
- Database snapshots (PostgreSQL, MySQL, SQL Server): a `resources` entry with a `type` gives every
  worktree its own copy of the dev database, made from `from` before the worktree's services first
  start and dropped by `wts remove` / `wts prune --yes`. `wts init --db <type>` (or `wts db add <type>`
  on a repo that has wts.json) writes it, and `wts db setup` creates, once per machine, the restricted
  role that makes the copies. See the README, "Database snapshots". Guards:
  - the copy's role cannot drop or alter the source, checked by the server and probed at setup, create and drop (G1);
  - wts drops only a database it created and recorded itself, never one it found by name (G2);
  - an ownership marker written into each copy must match the record right before the drop (G3);
  - hard refusals for the source, system databases and names that do not fit the worktree (G4);
  - only local servers and local Docker (G5, `allowHosts` to extend);
  - `wts prune` lists and drops only with `--yes`; `wts remove` touches only its own worktree (G6);
  - the agent hook against direct drops is a proposal outside this repo (G7);
  - `wts db setup` changes only a role it created, never drops or revokes, and keeps the superuser connection in memory (G8).
- `wts db setup [--resource KEY] [--superuser-env NAME] [--print-sql] [--no-save-env]`.
- `wts prune --forget-refused`: forgets a refused database record after a person checked it.
- MCP `wts_init` takes the same database fields as `wts init --db`.

### Changed
- Proxy mode: every start hint is `wts env <service> -- <command>`: the service's `cmd` when it has
  an `env` (the env gives it the assigned port), else the framework's command with the port in it.
  `wts env` runs the command in the service's `dir`, so hints have no `cd … &&` and work pasted into
  PowerShell 7, Windows PowerShell 5.1, cmd and a POSIX shell.
- `wts prune` now needs `--yes` to drop anything, for command resources too; without it (or with
  `--dry-run`) it lists and changes nothing. Scripts that ran `wts prune` must add `--yes`.

### Fixed
- From PowerShell, `wts env <service> -- <command>` printed the env and exited 0 without running
  anything (PowerShell drops the first `--` before npm's `wts.ps1` shim passes it on). After the
  service name the `--` is now optional: the first word that is not a `wts env` option starts the
  command.
- A `resources.json` that is not valid JSON was read as empty and then overwritten, forgetting every
  other worktree's resources. wts now stops with a message naming the file and leaves it as it is,
  and writes it through a temporary file and a rename.
- Two wts starting at once could both take `resources.lock` (an empty lock, whose PID was still
  being written, was taken for one left by a dead wts). An empty lock is now busy for 10 seconds.
- A `create` that exits 0 without a value wts.json uses (`{<resource>.<key>}` in a service env or the
  resource's `drop`) was recorded, and the worktree stayed stuck until `wts remove`. It is now a
  failed create: nothing recorded, the message names the missing key, the next start runs it again.
- Demo: `web.cjs` reads its API address from `API_URL`, and both servers listen on `PORT` when set.
  A `scratch` resource (`resource.cjs`) gives each worktree its own data folder, used by the api.

### Known limits
- SQL Server works in docker mode only; PostgreSQL needs 14 or newer; MariaDB and MySQL 9.x are not
  tested; saving the admin variable works on Windows only.
- MySQL's restricted user keeps `TRIGGER` and `EVENT` on the source. See the README, "Hardening".

## [0.1.3] - 2026-10-28

### Changed
- Floating button menu: worktrees that Orca has put to sleep are left out. The worktree that runs
  (or is selected) always stays. `--no-orca` shows them all.

## [0.1.2] - 2026-10-05

### Added
- Floating button menu: **Logs ▸** (run mode), one entry per server plus All, each opening a
  terminal window that follows the output live; the server with a problem is shown in red.
  Settings grouped under **Settings ▸**; every item explains itself on hover.
- README screenshots of the floating button and its menu (not shipped in the npm package).

### Fixed
- Floating button: clicking an item in a submenu (Logs, Settings) closed the menu before the click
  took effect.

## [0.1.1] - 2026-10-05

### Added
- Floating button: **Flash on switch** setting (menu, on by default). A moving gradient flashes
  twice when another worktree takes over the ports, whatever made the switch.
- README: install with your AI agent, registering the MCP server by hand (Claude Code, Cursor /
  VS Code, Codex), a day-to-day guide per mode (proxy mode needs `wts watch` running), and how
  to update.
- `wts --version`.

### Fixed
- The build cleans `dist/` first, so stale files are never published.
- The MCP server reports the installed version instead of a fixed "0.1.0".

## [0.1.0] - 2026-10-05

The first public release. Windows only, Node 22+.

### Added
- `wts switch`, `restart`, `stop`, `status`, `logs`, `lock` / `unlock`: decide which git worktree
  serves a repo's fixed dev ports.
- **Run mode**: stops the previous worktree's process trees and starts this worktree's services
  through a detached runner that writes per-service logs. It waits until the ports listen.
- **Proxy mode**: a TCP forwarder holds the fixed ports and forwards them to the selected
  worktree's own servers. Each worktree gets a stable assigned port per service (`wts port`). A
  502 page names the server to start when one is missing.
- **Process attribution**: by recorded process tree plus creation time, by exe path or command
  line, or by current directory. Processes that cannot be attributed are reported and never
  killed. Servers left over from removed worktrees are recognised.
- `wts watch`:
  - a floating button that never takes focus, with a menu grouped by project (route lines
    coloured by health, aligned port columns), ↻ restart, and a Manual / Auto toggle;
  - Auto follows the workspace selected in Orca or set with `wts focus`;
  - "Show all projects" and Auto are remembered;
  - `--ui tray|none` for a tray icon or no UI.
- MCP server `worktree-switcher` (`wts mcp`) with `wts_status`, `wts_switch`, `wts_restart`,
  `wts_stop`, `wts_logs`, `wts_port`, `wts_init`, and instructions for each mode.
- Claude Code PreToolUse hook (`wts hook`). It blocks dev-server commands in run-mode worktrees
  and any `wts --force`.
- `wts init`: detects Vite, Next.js, Create React App, plain Node and .NET services and proposes a `wts.json`.
- `wts setup`: registers the MCP server and the hook in Claude Code (with `--uninstall`,
  `--dry-run`, `--no-mcp`, `--no-hook`) and prints the Codex snippet.
- A demo in `examples/demo`: a Node.js frontend and a Node.js backend, with no dependencies.

[Unreleased]: https://github.com/YitFei/worktree-switcher/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/YitFei/worktree-switcher/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/YitFei/worktree-switcher/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/YitFei/worktree-switcher/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/YitFei/worktree-switcher/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/YitFei/worktree-switcher/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/YitFei/worktree-switcher/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/YitFei/worktree-switcher/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/YitFei/worktree-switcher/releases/tag/v0.1.0
