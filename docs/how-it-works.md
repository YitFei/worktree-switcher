# How worktree-switcher works

This page is for people who maintain wts or want to port it. For the reasons behind the design,
see [why.md](why.md).

## Map of the source

```
src/
  cli.ts            argument parsing, one case per command
  config.ts         wts.json: parse and validate (mode, services, port ranges, env templates, resources)
  env.ts            templates ({worktree}, {self.port}, {<service>.port}, {<resource>.<key>}): parse, check, render
  resources.ts      per-worktree resources: resources.json, the NAME=value contract of `create`, prune targets
  resource-driver.ts  the one interface every resource kind implements (create, drop, values, describe, subject, target)
  db/               database resources: driver (the skeleton: steps, write-ahead, rollback), guards (G2-G6,
                    marker), dialect (the per-type interface, DIALECTS), postgres (the postgres dialect),
                    conn-string (the one connection-string parser), run-tool (database tools without a
                    shell, host or docker exec), env-ref (env:NAME), redact
  context.ts        loadContext: current worktree, the repo's worktrees, the Store; remembers the repo
  git.ts            git rev-parse / worktree list
  state.ts          Store (<git-common-dir>/wts/): state.json, lock.json, logs, id; checkLock
  owner.ts          which worktree a process belongs to; describe what holds a port
  runner.ts         the detached process that runs one service command and writes its log
  discover.ts       proxy mode: find each worktree's servers inside the `targets` ranges
  ports.ts          proxy mode: stable assigned port per worktree and service (ports.json)
  proxy.ts          proxy mode: the TCP forwarder
  repos.ts          ~/.wts/repos.json: projects this machine has used (for the menu)
  init.ts           wts init / wts_init: detect frameworks and ports, propose wts.json
  hook.ts           Claude Code PreToolUse guard
  mcp.ts            MCP server: tools and instructions for agents
  commands/         status, switch (+restart), stop, logs, lock, focus, select (proxy), env, resources
                    (the flow for every kind: create/drop, remove, prune), resource-command (the command
                    driver), watch, setup
  focus/            focus sources for Auto mode: Orca's state DB, ~/.wts/focus.json
  platform/win.ts   Windows: listeners, process snapshot (exe, command line, cwd), kill tree
  platform/widget.ts  the floating button / tray icon (PowerShell + WinForms) and its IPC
```

Everything platform-specific lives in `src/platform/`. Everything else is plain Node and has
unit tests in `test/`.

## Context and state

Every command starts with `loadContext(cwd)`:

1. `git rev-parse --show-toplevel` gives the current worktree, and `--git-common-dir` gives the
   shared `.git` folder.
2. `git worktree list --porcelain` gives every worktree of the repo. Worktrees that Orca is still
   preparing (`.orca-preparing`) are skipped.
3. `wts.json` is read from the current worktree's root.

State is shared by every worktree of a repo through the common git dir, so no daemon is needed:

| file | content |
|---|---|
| `<git-common-dir>/wts/state.json` | run mode: the owner worktree and, per service, the root PID, its creation time and the port. Proxy mode: the selected worktree (`owner`). |
| `<git-common-dir>/wts/lock.json` | the worktree that holds the lock, plus a note and the time |
| `<git-common-dir>/wts/ports.json` | proxy mode: worktree → service → assigned port |
| `<git-common-dir>/wts/resources.json` | worktree → resource → the values its `create` printed, the `dir` and `drop` it was created with, and a pending failed drop |
| `<git-common-dir>/wts/resources.lock` | held (with the PID) while a `create` or `drop` runs, so two `wts env` started at once create a resource only once; an empty one is busy for 10 s (its PID is still being written) |
| `<git-common-dir>/wts/logs/<service>.log` | run mode: output of the service command |
| `~/.wts/repos.json` | projects with a wts.json that this machine has used |
| `~/.wts/watch.json` | `{auto, showAll, flash}`: the button's remembered choices |
| `~/.wts/focus.json` | written by `wts focus <path>` |
| `~/.wts/float-pos.json` | the button's position |
| `~/.wts/widget-<pid>.ps1`, `-state.json`, `-cmd.json` | the button's script and IPC files (removed on exit; stale ones are cleaned up) |

## Who owns a process (`owner.ts`)

`platform/win.ts` takes a snapshot of the listening TCP ports (`Get-NetTCPConnection`) and of
the processes (`Win32_Process`: PID, parent PID, exe path, command line, creation time). A
process belongs to a worktree when, in this order:

1. **wts started it.** state.json records the root PID and its creation time. A process is ours
   when it is that root, or a descendant of it, and the root's creation time still matches.
   The time check stops a reused PID from being mistaken for ours.
2. **Its exe path or command line contains a worktree path.** This covers `…\wts-a\node_modules\.bin\vite`
   and `…\wts-a\bin\Debug\MyApp.exe`. The longest match wins, so a worktree nested inside another
   (`main\.claude\worktrees\x`) is not attributed to its parent.
3. **Its current directory is inside a worktree** (proxy-mode discovery only). This covers
   `node server.js` started from a terminal in that worktree. Windows does not expose another
   process's current directory, so a small C# helper reads it from the process's PEB. The helper
   is compiled once with `Add-Type` into `~/.wts/wts-cwd-v1.dll`.

Anything that does not match is never stopped. `describeHolder` turns such a process into
a message for the user:

- a wts-started process;
- a server of worktree X;
- a **leftover**: a server whose folder sits next to the repo's linked worktrees but is no longer
  a worktree, usually because the worktree was removed while its server kept running;
- or simply "name, pid".

## Run mode: `wts switch`

```
check the lock ─▶ snapshot ports + processes ─▶ attribute each port's listener
   │
   ├─ any listener not attributable? ──▶ refuse (exit 2), name it, kill nothing
   ├─ already served by this worktree? ─▶ done (unless restart)
   └─ stop the previous owner's process trees (taskkill /T), wait until the ports are free
        ─▶ start each service via the runner ─▶ write state.json ─▶ wait until every port listens
```

**Starting a service.** wts spawns `node runner.js <log> <cmd>` *detached*, in the service's
`dir`. The runner then spawns the shell for the command, *not* detached, with stdout and stderr
going to the log file. Two Windows details force this shape:

- A detached `cmd.exe` has no console, and output from the programs it starts is lost.
- Node puts non-detached children into a kill-on-close job object. If wts itself started the
  shell non-detached, the servers would die when `wts switch` exits. The runner is detached, so
  it survives; its own children stay in *its* job, so the whole tree dies if the runner is killed.

**Env.** Before stopping anything, `switch` renders every service's `env` with the fixed ports
(`commands/env.ts` → `env.ts`), so a value that cannot be rendered leaves the old servers running.
The runner is spawned with that env added to wts's own; the log header lists the names only.

`wts restart` is `switch` with `restart: true`: it stops this worktree's servers and starts them
again even though they already serve the ports.

`wts stop` stops only attributable process trees. `readyTimeoutSec` bounds the readiness wait;
when it runs out, the last lines of the log are shown.

## Proxy mode

### Discovery and assigned ports

Each service has a `targets` range. `discover()` lists the listeners in all ranges
(`rangeListeners`, which includes the current directory) and attributes them to worktrees as
above. When a worktree has several candidates, the one on its assigned port wins.

`assignPorts()` is a pure function, so it is easy to test. It keeps ports.json up to date:

- it drops entries for worktrees that no longer exist;
- a worktree already running a service inside the range keeps (or adopts) that port;
- otherwise it gives the lowest port in the range that no worktree holds and nothing listens on.

`startHint()` turns an assigned port into a start command, always `wts env <service> -- <command>`:
the service's own `cmd` when it has an `env` (the env gives it the port), else one for the detected
framework with the port in it, e.g. `wts env web -- npm run dev -- --port 5175 --strictPort`.
`wts env` runs the command in the service's `dir`, so the hint has no `cd … &&` (Windows
PowerShell 5.1 has no `&&`, cmd has no `;`) and works pasted into any of them.
`wts port`, `wts status` and `wts_status` show it.

PowerShell drops the first `--` of a command line before npm's `wts.ps1` shim passes it on, so
`splitArgv()` (`args.ts`) does not need it: after `env <service>`, the first word that is not a
`wts env` option (`--dotenv`, `--help`) starts the command; a `--` there is removed. Other
commands are parsed as they are.

### Env templates (`env.ts`)

Templates are parsed (`parseTemplate`: text and `{token}` parts, `{{`/`}}` literal) and checked
against the service names when wts.json loads (`checkTemplate`), so an unknown token fails every
command with the key that holds it. They are rendered later (`renderEnv`) from a `Vars` object:
the worktree path and its ports, fixed ones in run mode, assigned ones (`planPorts().mine`) in
proxy mode. `wts env <service> -- <cmd>` runs the command through the shell with the env merged
in (`mergeEnv`: on Windows a name replaces any other casing of it), ignores Ctrl+C itself so the
child can exit first, and exits with the child's code.

### Per-worktree resources (`resources.ts`, `commands/resources.ts`)

wts runs the project's own `create` and `drop` commands; it never knows what a resource is.

`commands/resources.ts` is the flow, once for every kind of resource: when to create, the lock,
`resources.json`, sharing, remove and prune. The work is the driver's (`resource-driver.ts`), picked
by the wts.json entry when creating (`kindOf`: no `type` = `command`) and by the record's `kind` when
dropping (no `kind` = `command`, so older `resources.json` files keep working). The command driver
(`commands/resource-command.ts`) runs the project's commands as described below. wts.json already
accepts typed resources (`"type": "postgres" | "mssql" | "mysql"`, validated at load time). The
database driver (`db/driver.ts`) is one skeleton for every type: the steps in order, every guard
(`db/guards.ts`), the write-ahead record and the rollback. Each type plugs in a `Dialect`
(`db/dialect.ts`). postgres is registered (`db/postgres.ts`: psql, pg_dump and pg_restore on the
host, or inside the container in docker mode, run without a shell by `db/run-tool.ts`, the password
only in `PGPASSWORD`); mysql and mssql are not yet, so their first create stops with "mysql
databases are not supported by this version of wts yet". Every connection string is read by one
parser (`db/conn-string.ts`), also used by `wts init --db`. With `guard: "server"` the G1 probe (the
admin role cannot drop or alter the source) runs before a create and again before every drop. Connection strings come only from
`env:NAME` (`db/env-ref.ts`: the process environment, then the saved user environment on Windows),
are never stored, and every message about a database passes through `redact()` (`db/redact.ts`).
The driver records through the flow's create-time hook (`record`), so the flow stays the only
writer of `resources.json`.

- **Create.** `worktreeVars` (used by `wts switch`/`restart` in run mode, `wts env`, `wts port`
  and the MCP tools) calls `ensureResources`: for each resource in wts.json without a record for
  this worktree, it takes `resources.lock` (waiting up to 15 minutes for another wts; a lock left by
  a dead PID is removed; an empty one is being written by a starting wts and is removed only when
  it is older than 10 s), re-reads `resources.json`, renders `create` with `{worktree}` and runs
  it through the shell in `dir`. Stdout lines `NAME=value` become the values (shown by name only,
  since they may be secrets); other output is echoed with the resource name as prefix. Exit 0 with
  every key that wts.json uses (`neededKeys`: `{<resource>.<key>}` in a service env or the
  resource's `drop`): the record is written at once. Anything else (a missing key, a non-zero exit,
  `timeoutSec`): a `WtsError`, nothing recorded, nothing starts.
- **resources.json.** A missing file is "no resources"; a file that does not parse is a
  `WtsError` naming it, and is never overwritten (it holds every worktree's records). Writes go to
  `resources.json.<pid>.tmp`, then a rename.
- **Templates.** `create` may use only `{worktree}`; `drop` also its own resource's values;
  service envs may use every resource's values. Checked when wts.json loads, like every template.
- **Drop.** `dropResources` runs in reverse creation order with the `drop` from the current
  wts.json (or the one recorded at create time, when wts.json no longer has the resource), in the
  resource's `dir` of that worktree, or of the current worktree when the folder is gone. Success
  forgets the record; failure keeps it, marked `removing` with the reason. A guard's refusal keeps
  it as phase `refused`: it is listed by prune and never dropped, and once the resource is gone
  `wts prune --yes` forgets it. A worktree with a `removing` or `refused` record, or a `creating`
  record left by a wts that died (seen under the resource lock), refuses to start.
- **`wts remove`** stops the worktree's services (run mode: the owned process trees; proxy mode:
  the servers discovered for it, and its selection), drops its resources, deletes its `ports.json`
  entry, and with `--delete-worktree` runs `git worktree remove` (refused for the main checkout
  and for the worktree you are in). Without `--force` it first runs `git status --porcelain` in
  the worktree and refuses (exit 2) when there are changes, before stopping or dropping anything.
- **Shared resources.** Before each drop, `liveSharer` (pure) looks for another live worktree
  whose record of the same resource has the same values or renders the same `drop` command. If
  one does, the drop is skipped with a warning and the record is only forgotten for this path,
  since records are keyed by path while names usually come from `{worktree}`, the folder name.
- **`wts prune`** (`pruneTargets`, pure) lists every record of a worktree that `git worktree
  list` no longer shows and every `pendingDrop` record (`removing`, `refused`, `creating`), and the
  `ports.json` entries of worktrees that are gone. It changes nothing without `--yes`
  (`--dry-run` is an alias of leaving it out). With `--yes` it drops them (refused ones only when
  they are gone, then it forgets them) and forgets the ports. Under the lock it skips a live
  worktree's record that no longer waits (a create that finished meanwhile).

### The forwarder (`proxy.ts`)

`Forwarder` listens on every service's fixed port and pipes each TCP connection to that service's
port in the selected worktree. It works at the TCP level, so HTTP, WebSockets (Vite HMR, SignalR)
and the `Host` header pass through unchanged.

- **Binding.** It first checks that nobody serves the port. On Windows a specific-address bind and
  a wildcard bind of the same port can coexist across programs, so a busy port might not fail the
  bind. If the port is free, it binds `127.0.0.1`, `::1`, `0.0.0.0` and `::`. Holding all four
  keeps another program from taking part of the traffic. Connections from other machines are
  closed. If a port is busy, it reports the holder (`describeBlocker`) and retries every 5 s; it
  never takes the port over.
- **Routing.** The selection (state.json `owner`) is re-read every 500 ms. On a change, open
  connections are closed so the browser reconnects to the new worktree.
- **Missing server.** A connection first dials the last known port. If that fails, the forwarder
  rediscovers and dials again. If there is still no server, it answers with a small HTTP 502 page
  that names the worktree and the port to start the service on.
- Discovery also runs every 10 s in the background, and immediately on ↻.

`wts watch` runs one forwarder per proxy-mode repo it knows about. `wts proxy` runs just one,
without the button.

## `wts watch`

`watch.ts` runs a 500 ms loop:

1. **Focus sources.** Orca's state DB (`focus/orca.ts`) and `~/.wts/focus.json` (`wts focus`).
   - The Orca reader opens `%APPDATA%\orca\profiles\local-default\profile-state.db` read-only,
     reads the `workspaceSession` row, and parses `activeWorktreeId`. This is Orca's internal
     format; any error just returns null.
   - In Auto mode a `Debouncer` waits until the focused worktree has been stable for `--delay`
     seconds and differs from the last focus it acted on. Then it calls `switchTo` (run mode) or
     selects the worktree (proxy mode). Because it acts only on a *change* of focus, a manual
     switch is never undone.
2. **Proxies.** It starts or stops a `Forwarder` for each known proxy-mode repo.
3. **Widget state.** It builds the label, the colour, a tooltip and the menu: projects (the
   current one, or all of them with *Show all projects*), worktrees (without the ones asleep in
   Orca: listed in Orca's `worktreeMeta` but not in `activeWorktreeIdsOnShutdown`; the active
   worktree always stays), routes with their colour
   (working / broken / idle) and each worktree's ports. Route rows are padded into columns
   (`alignRoutes`) and drawn in a monospace font.

### The floating button (`platform/widget.ts`)

The UI is a PowerShell script (`COMMON_PS` + `FLOAT_PS` or `TRAY_PS`). It is written to
`~/.wts/widget-<pid>.ps1` (UTF-8 with BOM, so Windows PowerShell 5.1 reads the Unicode
correctly) and started with `powershell -ExecutionPolicy Bypass -File`. Passing it inline
(`-EncodedCommand`) exceeds the Windows command-line limit.

- The button is a C# `Form` subclass (`WtsPill`) compiled with `Add-Type`. It is borderless,
  topmost, DPI-aware, and never activates (`WS_EX_NOACTIVATE`), so clicking it does not steal
  focus from the editor. It has three segments: name, ↻, and Manual/Auto.
- **IPC uses two JSON files**:
  - node writes `widget-<pid>-state.json` (atomic rename) and the script polls it;
  - the script writes `widget-<pid>-cmd.json` (`switch <path>`, `restart`, `auto`, `manual`,
    `lock`, `stop`, `exit`, …) and node polls and deletes it.
- The menu is a `ContextMenuStrip`. Because the form never activates, the menu does not close by
  itself on an outside click, so the script polls the mouse while the menu is open.
- **Flash on switch.** After each refresh, watch compares the worktree that serves the ports with
  the last one it saw (`ownerChanged`; a stop or a restart of the same worktree does not count).
  On a change it bumps `flash` in the state; the script calls `WtsPill.Flash()`, which animates a
  sliding gradient for 1.4 s on a 16 ms timer. The setting is `flash` in `~/.wts/watch.json`.
- If the script cannot start, `wts watch` keeps running without a button.

## Agents

### MCP server (`mcp.ts`)

`wts mcp` is a stdio MCP server built on `@modelcontextprotocol/sdk`. Each tool resolves the
agent's worktree from the server's working directory, or from an optional `cwd` argument, and
calls the same functions the CLI uses:

- `wts_status`: in proxy mode it adds `fixedPortHolders` and `warnings`.
- `wts_switch`, `wts_restart`, `wts_stop`, `wts_logs`, `wts_port`.
- `wts_init`: `proposeInit` / `writeInit`.

Refusals come back as tool errors with the reason, so the agent can report them.

The server's `instructions` text is the main way to steer agents:

- **run mode**: use wts_switch and wts_restart; never start, kill or restart servers by hand;
- **proxy mode**: start your own server on the assigned port; never point the app's own proxy
  settings at an assigned port; report what holds a fixed port;
- **wts_init**: ask the user run or proxy first;
- **locks**: never override one; tell the user.

When the agent's worktree has no wts.json, the server lists other worktrees that do
(`configuredElsewhere`). The usual cause is a wts.json that has not been merged yet.

### Hook (`hook.ts`)

Claude Code runs `wts hook` before every Bash or PowerShell tool call and passes the event on
stdin. `decide()` works like this:

1. Find the directory the command runs in: the event's `cwd`, or a leading `cd <dir> &&`.
2. Find that directory's worktree and its wts.json mode. If it is not a wts worktree, allow.
3. Strip quoted strings and heredoc bodies (`executableText`), so text that only *mentions* a
   command is not matched.
4. Always block `wts … --force`. In run mode, also block dev-server commands
   (`npm|pnpm|yarn|bun (run) dev|start|serve`, `vite`, `next dev`, `dotnet run`,
   `dotnet watch`). Exception: a command segment that is exactly `wts env <service> -- <command>`
   with `<command>` listed in that service's `oneShot` array in wts.json (an app's migrate run) is
   allowed; the default is none, and a chained or extended command is still blocked.
5. To block, exit with code 2 and a message on stderr that points to the MCP tools. Claude Code
   shows that message to the agent.

On any internal error the hook allows the command: a broken guard must not stop work.

### `wts setup` (`commands/setup.ts`)

- Runs `claude mcp remove` (for the current and old names), then
  `claude mcp add --scope user worktree-switcher -- node <this install's cli.js> mcp`.
- Merges one PreToolUse entry (`matcher: "Bash|PowerShell"`, `node <cli.js> hook`) into
  `~/.claude/settings.json`:
  - it backs the file up to `settings.json.wts-backup` first;
  - it replaces an existing wts entry wherever it points;
  - it keeps every other setting and hook.
- `--uninstall` reverses both.

## Porting to macOS / Linux

What would need replacing:

- `platform/win.ts`:
  - listeners: `lsof -iTCP -sTCP:LISTEN` or `ss -ltnp`;
  - process snapshot: `ps -o pid,ppid,lstart,command`;
  - current directory: `/proc/<pid>/cwd` or `lsof -d cwd`;
  - kill tree: process groups and `kill -TERM -<pgid>`.
- `runner.ts`: the job-object reasoning is Windows-specific; use `setsid` / process groups.
- `platform/widget.ts`: a different UI (a menu-bar app, or the tray only), speaking the same
  state and command files.
- `focus/orca.ts`: the DB path differs per OS.

The forwarder, port assignment, config, state, MCP server and hook logic are platform-neutral.
