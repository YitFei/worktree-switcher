# worktree-switcher (`wts`)

**Run many git worktrees of the same app on one machine, all wanting the same fixed dev ports, and
choose which worktree the browser sees.** Built for parallel, agent-driven development (Orca,
Claude Code, Codex) on Windows.

```
                             ┌─▶ worktree feat/login   (agent A)
http://localhost:5173  ──────┼─▶ worktree fix/upload   (agent B)   ← you pick which one; wts does the rest
                             └─▶ worktree main
```

- **`wts switch`** makes *this* worktree the one serving the app's fixed ports.
- **Two modes.** In *run* mode wts stops the old worktree's servers and starts this one's. In
  *proxy* mode every worktree runs its own servers (hot reload stays on) and wts forwards the fixed
  ports to the selected one, so switching is instant.
- **A floating button** always shows which worktree you are looking at. Its menu lets you switch,
  restart and lock. An optional *Auto* mode follows the workspace you select in Orca.
- **Built for agents.** An MCP server (`worktree-switcher`) gives coding agents tools to run,
  preview and restart the app the right way. A Claude Code hook stops them from starting dev
  servers behind your back.
- **Safe by default.** wts only stops processes it can prove belong to a worktree of the repo.
  Anything else on a port is reported, never killed.

<p><img src="https://raw.githubusercontent.com/YitFei/worktree-switcher/main/docs/images/menu.png" alt="The wts menu: which worktree serves the fixed ports" width="400"></p>

> Why this exists, in detail: [docs/why.md](docs/why.md). How it works inside:
> [docs/how-it-works.md](docs/how-it-works.md).

---

## Contents
- [Requirements](#requirements) · [Install](#install) · [Quick start](#quick-start) · [Using it in your project](#using-it-in-your-project)
- [Run mode vs proxy mode](#run-mode-vs-proxy-mode) · [wts.json](#wtsjson) · [Database snapshots](#database-snapshots)
- [Commands](#commands) · [The floating button (`wts watch`)](#the-floating-button-wts-watch)
- [Coding agents (MCP + hook)](#coding-agents-mcp--hook) · [Orca](#orca)
- [Safety rules](#safety-rules) · [Limitations](#limitations) · [Troubleshooting](#troubleshooting)
- [Contributing](#contributing) · [License](#license)

## Requirements

- **Windows 10 / 11.** Process and port handling use Windows APIs; macOS and Linux are not supported yet.
- **Node.js 22+**
- **git**, with worktrees
- **Windows PowerShell 5.1** (built into Windows), used for port/process queries and the floating button

## Install

From npm:

```sh
npm install -g worktree-switcher
wts setup        # register the MCP server and the agent hook in Claude Code
```

Then start a **new** agent session; MCP tools are loaded when a session starts.

### Install with your AI agent

You can also just tell your agent: *"Install this MCP server: https://github.com/YitFei/worktree-switcher"*.

> **Agents installing this for a user:** run `npm install -g worktree-switcher`, then `wts setup`.
> `wts setup` registers the MCP server **and** installs the hook; do not run `claude mcp add`
> yourself instead. Then tell the user to start a new session so the `wts_*` tools load, and to
> ask you to "set up wts" in their project (`wts_init`, after asking run or proxy mode).

From source:

```sh
git clone https://github.com/YitFei/worktree-switcher.git
cd worktree-switcher
npm install && npm run build && npm link
wts setup
```

`wts setup` does two things:

- registers the MCP server `worktree-switcher` in Claude Code (user scope);
- adds the PreToolUse hook to `~/.claude/settings.json`. It backs the file up first and changes
  nothing else in it.

It also prints the config snippet for Codex.

Re-run `wts setup` after upgrading or moving the install. `wts setup --uninstall` removes both.
Options: `--dry-run`, `--no-mcp`, `--no-hook`.

### Updating

```sh
npm install -g worktree-switcher@latest
wts --version
```

The MCP server is not a service that updates itself: each agent session starts `wts mcp` when the
session starts and keeps that process. After an update:

- start a new agent session, or reconnect in a running one (`/mcp` in Claude Code);
- restart `wts watch` (menu → Exit, then `wts watch`).

`wts setup` does not need to run again unless the install moved (for example from `npm link` to a
global install). Release notes: [CHANGELOG.md](CHANGELOG.md).

### Registering the MCP server by hand

`wts setup` is the recommended way. If you prefer to register the server yourself, install the
package globally first, then:

```sh
# Claude Code
claude mcp add --scope user worktree-switcher -- wts mcp
```

```jsonc
// Cursor, VS Code and other MCP clients (mcpServers / servers section of their config)
{ "worktree-switcher": { "command": "wts", "args": ["mcp"] } }
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.worktree-switcher]
command = "wts"
args = ["mcp"]
```

If a client cannot start `wts` on Windows (it is a `.cmd` file), use `cmd` with
`["/c", "wts", "mcp"]` as the arguments. Registering by hand installs **no hook**: agents get the
tools and the rules, but nothing blocks them from running `npm run dev` themselves. Add the hook
with `wts setup --no-mcp`.

## Quick start

This repository is its own demo ([examples/demo](examples/demo/README.md)). It has two tiny Node.js
servers with no dependencies:

- a **frontend** (`web.cjs`, port 4173): a page with one button, coloured and labelled by worktree;
- a **backend** (`api.cjs`, port 4241): JSON saying which worktree it runs from.

The page asks the backend and shows both answers, so you can see that the frontend and the
backend come from the same worktree:

```
        ┌──────────────────────┐
        │       [ wts-b ]      │   ← button colour and label come from the worktree's folder name
        └──────────────────────┘
   web from C:\src\wts-b
   api from C:\src\wts-b
```

The repo's own `wts.json` runs them (run mode):

```json
{
  "readyTimeoutSec": 30,
  "services": {
    "api": { "dir": "examples/demo", "port": 4241, "cmd": "node api.cjs", "env": { "PORT": "{self.port}" } },
    "web": {
      "dir": "examples/demo",
      "port": 4173,
      "cmd": "node web.cjs",
      "env": { "PORT": "{self.port}", "API_URL": "http://localhost:{api.port}/" }
    }
  }
}
```

`env` gives each server values for its worktree: here its port and the address of its own API (see
[Per-worktree env](#per-worktree-env)).

Try it (in a clone of this repository):

```sh
git clone https://github.com/YitFei/worktree-switcher.git && cd worktree-switcher
git worktree add ../wts-a
git worktree add ../wts-b

cd ../wts-a && wts switch      # http://localhost:4173 shows a button labelled "wts-a"
cd ../wts-b && wts switch      # refresh: "wts-b" (wts-a's servers were stopped first)
wts status
wts watch                      # the floating button
```

To simulate real work, set `const COLOR = "red";` in one worktree's `examples/demo/web.cjs` and
run `wts restart` there; the other worktree keeps its own code. The demo README also shows the
same demo in proxy mode.

## Using it in your project

**1. Create `wts.json`.** Either ask your agent to **"set up wts"** (it asks you which mode, then
calls `wts_init`), or run it yourself:

```sh
wts init --mode run            # detects your dev servers and prints a proposed wts.json
wts init --mode run --write    # writes it (use --mode proxy for proxy mode)
```

**2. Commit `wts.json` to your main branch**, so every worktree (and every new one Orca creates)
has it. A worktree without it is not managed by wts and does not appear in the menu.

**3. Day to day.** It depends on the mode ([which one?](#run-mode-vs-proxy-mode)):

*Run mode* (the default): wts starts and stops the servers.

```sh
cd <worktree you want to see> && wts switch    # starts its servers on the fixed ports
cd <another worktree>         && wts switch    # stops the first one's servers, starts these
wts restart                                    # restart after a change that needs it
wts watch                                      # optional: the floating button, switch with a click
```

Agents use `wts_switch` / `wts_restart` instead of `npm run dev`; the hook blocks the latter. A one-shot command a service lists under `oneShot` in wts.json (an app's migrate run) is let through `wts env <service> -- <command>`.

*Proxy mode*: you run the servers, wts forwards the fixed ports.

```sh
wts watch                         # FIRST, and keep it running: it holds the fixed ports (the proxy)
cd <worktree> && wts port         # this worktree's assigned port(s) and the start command
npm run dev -- --port 5175        # start the servers yourself, on the assigned ports
wts switch                        # (or the button menu) forward the fixed ports to this worktree
```

Without a running `wts watch` (or `wts proxy`) nothing listens on the fixed ports in proxy mode.
Agents ask `wts_port` for their ports and start their own servers there.

## Run mode vs proxy mode

| | **run** (default) | **proxy** |
|---|---|---|
| Who starts the servers | wts, using `cmd` from wts.json | you (or your agent), e.g. `npm run dev` |
| Worktrees running at once | one | all of them, each on its own port |
| What a switch does | stops the old worktree's process tree, starts this one's, waits until the ports listen | changes where the fixed ports forward to; instant, nothing stops |
| Hot reload | yes, for the running worktree | yes, in every worktree |
| Memory | low | one set of servers per worktree |
| What your backend must do | nothing | accept a different port (e.g. `--port`, or read it from `PORT`) |

```
run:    browser ──:5173──▶ [ worktree B's Vite ]          (A's servers were stopped)

proxy:  browser ──:5173──▶ [ wts proxy ] ──▶ :5175  worktree B's Vite
                                         ╲─  :5174  worktree A's Vite  (still running)
```

Which one to pick, and why local development needs fixed ports at all (OAuth redirects, webhooks,
CORS, other services): see [the detailed comparison](docs/why.md#two-modes-because-both-habits-are-valid).

In proxy mode, the frontend's own API proxy keeps pointing at the fixed API port (for example
Vite's `/api → localhost:3000`). The wts proxy forwards that port to the *same* worktree, so
frontend and backend always stay paired. No app code changes.

To **test several worktrees at the same time** (each frontend talking to its own backend, not to the
selected one), give the frontend its backend's address through [`env`](#per-worktree-env), e.g.
`"API_URL": "http://localhost:{api.port}"`: each worktree then gets its own assigned API port.

## wts.json

`wts.json` goes at the root of the repository. Commit it, so every worktree has it.

**Run mode**

```json
{
  "readyTimeoutSec": 180,
  "services": {
    "api": { "dir": "backend",  "port": 3000, "cmd": "npm run dev" },
    "web": { "dir": "frontend", "port": 5173, "cmd": "npm run dev -- --strictPort" }
  }
}
```

**Proxy mode**

```json
{
  "mode": "proxy",
  "services": {
    "api": { "dir": "backend",  "port": 3000, "targets": "3001-3099" },
    "web": { "dir": "frontend", "port": 5173, "targets": "5174-5199" }
  }
}
```

| key | meaning | required |
|---|---|---|
| `mode` | `"run"` (default) or `"proxy"` | no |
| `readyTimeoutSec` | run mode: how long to wait for the ports to listen (default 120) | no |
| `services.<name>.dir` | folder to run in, relative to the worktree root (default `.`) | no |
| `services.<name>.port` | the fixed port the browser or app uses | yes |
| `services.<name>.cmd` | run mode: the start command, run as-is in `dir`. Proxy mode: optional; with an `env` (which gives it `{self.port}`) the start hint runs it | run mode |
| `services.<name>.targets` | proxy mode: the port range where each worktree runs this service | proxy mode |
| `services.<name>.oneShot` | run mode: commands that exit on their own, e.g. `["dotnet run --project src/Api --migrate"]`. An agent may run exactly `wts env <name> -- <command>` for these; the hook blocks every other dev-server start. Default: none | no |
| `services.<name>.env` | environment variables for the service, `{ "NAME": "template" }` ([Per-worktree env](#per-worktree-env)) | no |
| `resources.<name>.create` / `.drop` | commands that create and remove something each worktree needs of its own ([Per-worktree resources](#per-worktree-resources)) | no |
| `resources.<name>.dir` | folder both commands run in, relative to the worktree root (default `.`) | no |
| `resources.<name>.timeoutSec` | how long `create` or `drop` may run (default 300) | no |

Tips:

- With Vite in run mode, use `--strictPort`. A busy port then fails instead of silently moving
  Vite to the next one.
- For .NET hot reload in run mode, use `dotnet watch run` and set
  `DOTNET_WATCH_RESTART_ON_RUDE_EDIT=true` so it never waits for a keypress.

In proxy mode each worktree gets a stable **assigned port** per service, inside `targets`.
`wts port` shows that port and the command to start the service on it.

### Per-worktree env

Each service can have an `env` map. Its values are templates that wts fills in for the worktree:

| token | value |
|---|---|
| `{worktree}` | the worktree's folder name, e.g. `MyApp-feature` |
| `{self.port}` | this service's port in this worktree |
| `{<service>.port}` | another service's port in this worktree, e.g. `{api.port}` |
| `{<resource>.<key>}` | a value printed by a resource's `create`, e.g. `{db.url}` ([Per-worktree resources](#per-worktree-resources)) |

Ports are the fixed ports in run mode and the worktree's **assigned** ports in proxy mode, so in
proxy mode two worktrees get different values and can run (and be tested) at the same time:

```json
"web": {
  "dir": "frontend", "port": 5173, "targets": "5174-5199",
  "env": { "API_URL": "http://localhost:{api.port}", "PORT": "{self.port}" }
}
```

- **Run mode:** wts sets the env when it starts the service. The log shows the variable names, not
  the values.
- **Proxy mode:** start the server through `wts env <service> -- <command>`, which runs the command
  in the service's `dir` with the env added. The start hint from `wts port` / `wts switch` already
  does this (`wts env web -- npm run dev -- --port 5175 --strictPort`), from anywhere in the
  worktree, and works as it is in PowerShell, cmd and a POSIX shell. `wts env` prints the values;
  `wts env web --dotenv > .env.local` writes them for tools that read a file.
- A token that does not exist (`{api.url}`, a resource that is not in wts.json, a typo) is an error when wts.json is
  loaded, not silently left in the value. `{{` and `}}` are literal braces.
- The service names `self` and `worktree` are reserved.

### Per-worktree resources

Some things cannot be shared by two worktrees that run at the same time: a database the tests
reset, a folder of uploads, a queue. A `resources` entry gives each worktree its own. wts only
decides **when** your commands run and hands their output to the env; your own scripts do the work.

```json
"resources": {
  "db": {
    "dir": "scripts",
    "create": "node make-db.js \"{worktree}\"",
    "drop": "node drop-db.js \"{db.name}\""
  }
},
"services": {
  "api": { "dir": "backend", "port": 5000, "targets": "5001-5099",
           "env": { "DATABASE_URL": "{db.url}", "PORT": "{self.port}" } }
}
```

- **`create`** runs once per worktree, before its services first start: on `wts switch` /
  `wts restart` in run mode, on `wts env` / `wts port` (and so on the start hint) in proxy mode,
  and from the MCP tools. There is no separate setup step: the first of these calls creates them.
  It may use `{worktree}`; values go into a shell command as they are, so quote them (`"{worktree}"`).
- **What `create` returns:** it exits 0, and every line it prints to stdout of the form
  `NAME=value` (letters, digits and `_` before the `=`) is a value, usable as
  `{<resource>.NAME}` in any service's env and in this resource's `drop`. Other lines are just
  output. A name printed twice keeps its last value. The values are kept per worktree in the repo's
  git folder (`.git/wts/resources.json`), **in plain text**: a connection string with a password
  is stored there as printed. They are not shown in logs, only their names.
- **A failed `create`** (non-zero exit, longer than `timeoutSec`, or exit 0 without a value that
  a service env or the `drop` uses, e.g. it printed `URL=` where wts.json says `{db.url}`) stops the
  start: nothing is started and nothing is recorded, so the next start runs `create` again. Write
  `create` so that a second run copes with what a failed one made.
- **A damaged `resources.json`** (not valid JSON) stops every command that needs it, with the file's
  path, and wts leaves it as it is: reading it as empty would forget every other worktree's
  resources. Repair or restore it; wts writes it through a temporary file, so a crash mid-write
  does not damage it.
- **`drop`** runs on `wts remove` and `wts prune`, with `{worktree}` and this resource's own
  values. A failed `drop` is reported and kept: the worktree cannot start on a half-removed
  resource, and `wts prune` tries again.
- Resources are created in wts.json order and dropped in reverse.
- Changing a resource's `create` in wts.json does not re-create existing ones: `wts remove`
  the worktree first.
- Records are kept per worktree **path**, but `{worktree}` is only the folder name. A worktree
  deleted outside wts and a new one with the same folder name elsewhere would get the same
  resource from a `create` that reuses what exists. `wts remove` and `wts prune` never drop a
  resource that another live worktree has with the same values (or the same `drop` command):
  they warn and only forget it for the old path. If two worktrees with the same folder name must
  not share, put more than `{worktree}` into the name (e.g. a value from the path).

## Database snapshots

<p><img src="https://raw.githubusercontent.com/YitFei/worktree-switcher/main/docs/images/db-snapshots.svg" alt="How database snapshots work: wts db setup creates a restricted role once per machine; the role copies the source dev database, which is never dropped or changed, into one copy per worktree (app_wt_a, app_wt_b) on its first wts switch or wts port; wts remove or wts prune --yes drops only that worktree's own recorded copy" width="900"></p>

Give every worktree its own copy of your dev database. The first time a worktree starts, wts copies
the source database (the one you develop against) into a new database named for the worktree, and
hands its connection string to your services. When you remove the worktree, wts drops the copy.
PostgreSQL, MySQL and SQL Server are supported; wts runs only the database's own command-line tools
(no npm dependency).

wts only drops a database it created itself and recorded, and it never drops the source: the copies
are made and dropped by a restricted role that has no right to drop or alter the source (see
[Hardening](#hardening)).

### Setup: once per repo, once per machine

**1. Once per repo: add the database to wts.json.**

```
wts init --mode run --db postgres --from env:DEV_DB_URL --service api --env DATABASE_URL --write
wts db add postgres --from env:DEV_DB_URL --service api --env DATABASE_URL --write   # wts.json exists
```

`wts db add <type>` is the same as `wts init --db <type>`; on a repo without wts.json it needs
`--mode run|proxy` as init does. Without `--write` both print the proposal and write nothing.
`--from env:NAME` names an environment variable that holds the source's connection string; wts.json
never holds one. With a running local container that publishes the source's port, wts picks docker
mode by itself and says so (`--docker none` forces host mode). The file it writes:

```json
"resources": {
  "db": { "type": "postgres", "from": "env:DEV_DB_URL", "name": "app_{worktree}",
          "admin": "env:WTS_DB_URL", "docker": "dev-postgres" }
},
"services": {
  "api": { "dir": "backend", "port": 5000, "cmd": "dotnet run", "env": { "DATABASE_URL": "{db.url}" } }
}
```

| field | meaning | default |
|---|---|---|
| `type` | `postgres`, `mysql` or `mssql` | no `type` = a command resource (above) |
| `from` | `env:NAME` of the source connection string | required |
| `name` | name of the copy; must contain `{worktree}` (lower-cased, anything outside `a-z 0-9 _` becomes `_`); too long a name is an error, never cut | required in a hand-written wts.json; the proposal from `wts init --db` fills in `<source>_{worktree}` |
| `admin` | `env:NAME` of the restricted role's connection string, created by `wts db setup`; the copy's `{db.url}` carries it | the proposal writes `env:WTS_<RESOURCE>_URL` (`WTS_DB_URL` for `db`); a hand-written entry without `admin` uses `from`, and create then refuses it until `wts db setup` made a restricted role |
| `docker` | container name: the tools run inside it, nothing is installed on your machine | none (host mode) |
| `dockerPort` | the server's port inside the container | 5432 / 3306 / 1433 |
| `allowHosts` | extra local server names (for example a compose service) | `[]` |
| `guard` | `server` or `wts`; see [Hardening](#hardening) | `server` |
| `timeoutSec` | one snapshot | 900 |

Env templates may use `{db.name}`, `{db.host}`, `{db.port}`, `{db.user}`, `{db.url}` and `{db.dotnet}`
(the same six for every type). `{db.url}` is the admin string in its own format with only the database
replaced. `{db.dotnet}` is the same database as the Key=Value string .NET reads, because Npgsql,
SqlClient and MySqlConnector do not read a `postgresql://` URI (they fail with "Format of the
initialization string does not conform to specification"): PostgreSQL
`Host=h;Port=p;Database=d;Username=u;Password=pw`, SQL Server `Server=h,p;Database=d;User Id=u;Password=pw`,
MySQL `Server=h;Port=p;Database=d;Uid=u;Pwd=pw`. A value with `;`, a quote, `=` or a space is wrapped in
`"` (a `"` inside is doubled), so any password works. Use it for a .NET service, for example
`"env": { "ConnectionStrings__License": "{db.dotnet}" }`; for SQL Server add `TrustServerCertificate=true`
in the template (`"{db.dotnet};TrustServerCertificate=true"`) when the server's certificate is self-signed.
Both are computed when used and never stored, and both carry the password: `wts env`, `wts port` and
the `wts_port` tool print them with the password shown as `***`; `wts env <service> --dotenv` and
`wts env <service> -- <command>` give the real value (for a file or a process), so do not paste those. More flags: `--resource KEY` (default `db`),
`--name`, `--admin`, `--docker-port`, `--allow-host`, `--guard`, `--timeout`, `--overwrite`
(replaces only that resource and env entry); `wts --help` lists them.

**2. Once per machine: `wts db setup`, in your own terminal.** It reads wts.json, asks for a
superuser with a hidden prompt (the user name is shown, the password is not echoed; Ctrl+C stops
before anything runs), keeps that connection in memory for this run only, and creates the
restricted role (named `wts_<source>`, for example `wts_app`, unless the admin variable already
names a new user), gives it its rights, saves its connection string to the admin variable, and
checks, as that role, that it cannot drop or alter the source. Running it again changes nothing and
prints `unchanged`.

```
wts db setup                 # every database in wts.json (--resource KEY: one); asks for the superuser
wts db setup --print-sql     # show every statement (passwords as placeholders), change nothing
```

Run it yourself, never through a coding agent: the superuser password is typed into the prompt and
is never stored, so no agent or saved variable ever holds it.

`--superuser-env NAME` is for CI and scripted setups only: setup then reads the superuser's
connection string from `NAME` in its own process environment (never the saved user environment).
Set `NAME` only in the shell that runs setup and remove it right after; never save it as a user
variable:

```
export WTS_SUPERUSER="$SUPERUSER_URL_FROM_YOUR_CI_SECRETS"   # this shell only
wts db setup --superuser-env WTS_SUPERUSER --no-save-env
unset WTS_SUPERUSER
```

The superuser (prompted or from `--superuser-env`) must be on the same server as `from`. On Windows
the admin variable is saved to your user environment (the value is never shown); on other systems saving is refused: set the
variable yourself and pass `--no-save-env`. Setup changes only a role it created: an existing user
or login without wts's marker is refused by name before anything runs; the message says how to go
on (name a new role in the admin variable, which setup then creates). Setup never drops or revokes anything.

### How a worktree gets and loses its copy

- **Gets:** the first `wts switch` / `wts restart` (run mode), `wts env` / `wts port` (proxy mode) or
  agent tool call in a worktree creates the copy before its services start. wts checks first (the
  variables are set, the server is local, the tools exist, the restricted role cannot drop the
  source, the name is free), then records it, creates the database, writes an ownership marker into
  it, copies the data and reads the marker back. Any failure after that rolls the half copy back.
  An existing database is never taken over: if the name is taken, create refuses.
- **Loses:** `wts remove` drops the copy of that worktree; `wts prune` lists the copies of worktrees
  that no longer exist and drops nothing, `wts prune --yes` drops them. The name always comes from
  wts's own record, and the marker must match right before the drop. A copy that fails a check is
  listed as refused, never dropped by wts; a person checks it and drops it by hand if it is right, then
  `wts prune --forget-refused` forgets the record (only when the worktree is gone or the copy is
  confirmed gone). `wts remove --force` also ends sessions still
  connected to the copy (PostgreSQL, SQL Server).
- How each engine copies: PostgreSQL `pg_dump -Fc` into `pg_restore --single-transaction`; MySQL
  `mysqldump --single-transaction` (routines, triggers, events) into `mysql`; SQL Server a
  `COPY_ONLY` backup restored under the new name. The source stays online while it is copied.

### Try it

You need Docker, a git repo with one dev server for wts to detect, and wts built or installed. Use a
throwaway server and a throwaway source `app`, never a database you care about.

1. **Start a throwaway server** (pick a password, keep it out of the repo):
   `docker run -d --name wts-try -e POSTGRES_PASSWORD=<pw> -p 5432:5432 postgres:16`, or
   `docker run -d --name wts-try -e MYSQL_ROOT_PASSWORD=<pw> -p 3306:3306 mysql:8.4`, or
   `docker run -d --name wts-try -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=<pw> -p 1433:1433 mcr.microsoft.com/mssql/server:2022-latest`.
   PostgreSQL must be 14 or newer, MySQL 8.0.21 or newer, SQL Server 2019 or newer, and for SQL
   Server wts uses docker mode only.
2. **Make the source**, as the server's superuser (`psql`, `mysql` or `sqlcmd` inside the container),
   a user `app` that owns a database `app` with a table and a few rows. PostgreSQL:
   `CREATE ROLE app LOGIN PASSWORD '<app-pw>'; CREATE DATABASE app OWNER app;` (one statement per `-c`, or in an interactive `psql`: two statements in one `-c` run as one transaction and `CREATE DATABASE` fails). MySQL:
   `CREATE USER 'app'@'%' IDENTIFIED BY '<app-pw>'; CREATE DATABASE app; GRANT ALL ON app.* TO 'app'@'%';`.
   SQL Server: `CREATE LOGIN app WITH PASSWORD = '<app-pw>'; CREATE DATABASE app; ALTER AUTHORIZATION ON DATABASE::app TO app;`.
3. **Point `DEV_DB_URL` at it** (`mysql://app:<app-pw>@localhost:3306/app`,
   `postgresql://app:<app-pw>@localhost:5432/app`, or
   `Server=localhost,1433;Database=app;User Id=app;Password=<app-pw>;TrustServerCertificate=True`).
   The superuser is not put in any variable: step 6 asks for it. Passwords made of letters and digits are safe everywhere; a MySQL password must be printable
   ASCII without `'`, `"` and `\`.
4. **Propose.** `wts db add postgres --mode run --from env:DEV_DB_URL --service api --env DATABASE_URL`
   (or `mysql`, `mssql`; use the service name that the detection prints, `api` here). You will see the detected services, a `found container ... docker mode`
   note, the wts.json it would write and `(not written; add --write)`. Run it again with `--write`:
   you will see `wrote ...wts.json` and `next, once per machine: wts db setup`.
5. **Read the plan.** `wts db setup --print-sql` prints the statements for your engine and creates
   nothing.
6. **Set up, in your own terminal (not through an agent).** On Windows: `wts db setup`; at
   `superuser for this run only, not stored. user [postgres]:` (`[root]` for MySQL, `[sa]` for SQL
   Server) press Enter for that user or type another, then type the superuser's password at `password:` (nothing is echoed). Setup saves `WTS_DB_URL` for
   you. Elsewhere first set `WTS_DB_URL` yourself (the `from` format, user `wts_app`, a password you
   pick) and add `--no-save-env`. You will see the role created and granted and
   `check as wts_app: cannot drop or alter app: ok`. Run it again: every change line says `unchanged`.
7. **Create a copy.** `wts switch` in a worktree. You will see `created db (...)`, and in the server a new database
   `app_<worktree>` with the source's rows; a second worktree gets its own.
8. **Change the copy.** Insert a row through `{db.url}` (`wts env api` shows it): the source and the
   other worktree's copy do not change.
9. **Remove it.** `wts remove` in the first worktree: `dropped db`, and the copy is gone. For a
   worktree you deleted by hand, `wts prune` lists its copy and drops nothing; `wts prune --yes`
   drops it. Then clean up with `docker rm -f wts-try`.

### Hardening

wts's guarantee is that **the role that makes and drops copies cannot drop or alter the source**.
That is enforced by the database server, not by wts alone, and it holds even if wts's own files are
edited. It does not hold against anything that has other credentials. Read this section before
pointing wts at a database that matters.

- **The restricted role.** `wts db setup` creates it; nobody types its SQL.
  - *PostgreSQL:* `LOGIN CREATEDB` and `pg_read_all_data` (so 14 or newer), not a superuser, not the
    source's owner, not a member of its owner's role. It owns its copies and can drop them, but only
    the owner can drop or alter the source. If a source table uses row-level security the role also
    gets `BYPASSRLS`.
  - *MySQL:* an account `'<role>'@'%'` with `SELECT, SHOW VIEW, TRIGGER, EVENT` on the source, the
    global `SHOW_ROUTINE` (read-only; without it mysqldump leaves routines out), and every database
    right but GRANT OPTION on the copy-name pattern. It cannot drop or alter the source, its tables
    or routines, write its rows, or grant. The probe is deny by default.
  - *SQL Server (docker mode only):* a login with only `CONNECT SQL`, no user in the source, and
    `EXECUTE` on two certificate-signed procedures in master, `wts_clone_v1` and `wts_drop_v1`, that
    make and drop its copies. It cannot create, restore, attach or back up a database itself. In its
    copy it is a user (read, write, DDL), not `dbo`. Copies are owned by a disabled login,
    `wts_clone_v1_owner`, shared by all copies, so no ownership chain runs from a copy into the source.
- **The source is trusted development data.** Copying runs the source's own code (functions, CHECK
  expressions, defaults, triggers) as the restricted role, with only that role's rights. Point wts
  only at a source you would run on your own machine. Create refuses an admin role that is a
  superuser or can drop or alter the source, under both `guard` settings. `guard: "wts"` only skips
  the same check before each drop; with it a forged record plus a matching marker, written with the
  source owner's credentials, can make wts drop the source.
- **MySQL limit.** The restricted user keeps `TRIGGER` and `EVENT` on the source (mysqldump needs
  them to copy triggers and events), so it **can create and drop triggers and events there**. It
  cannot change tables, rows or routines. A source with triggers or stored functions needs
  `log_bin_trust_function_creators = ON` when binary logging is on (the source's own user needs it
  already); setup warns, and a create that hits it rolls back.
- **Copy name prefix (MySQL).** Copies are granted by the fixed start of `name`: `app_{worktree}`
  grants ``app\_%``. That pattern covers every database with that prefix, so keep the prefix for
  wts copies only; setup warns about databases the pattern already covers. Setup refuses an empty
  prefix or one that matches the source.
- **SQL Server.** `cross db ownership chaining` must be off, on the server and on the source
  (`DB_CHAINING`); setup, create and the probe refuse while it is on. A copy is made by a backup
  file named `wts-clone-<copy>-<guid>.bak` in the server's backup directory; wts deletes it, but a
  clone call made by hand leaves the file. Host mode is not supported yet: set `docker`.
- **What wts cannot close.** The `from` user normally owns the source, and the container's root or
  `sa` password sits in its environment (`docker inspect`), so anyone or any agent that holds
  `DEV_DB_URL` or has Docker access can drop the source outside wts. setup warns about that.
  Keep owner credentials and Docker away from agents, and keep a backup of the source.
- **Other guards.** The server must be local (`localhost`, a socket or pipe, a published local
  container; others only through `allowHosts`, which shows in the diff of wts.json). Superuser
  credentials are never stored. A container that is recreated makes its existing copies refused
  (each needs a person). `wts prune` needs `--yes` for every resource, command resources included.
- **Not supported yet:** SQL Server host mode; PostgreSQL below 14; MariaDB and MySQL 9.x (not
  tested); saving the admin variable on other systems than Windows.

### Removing a worktree

- `wts remove [worktree]` — done with a worktree (the current one, or another by folder name or
  path): stops its services, runs `drop` for its resources, and forgets its assigned ports and
  selection. The git worktree itself stays; `--delete-worktree` also runs `git worktree remove`,
  and first checks that git can: a worktree with changed or untracked files is refused before
  anything is stopped or dropped (unless `--force`).
- `wts prune [--yes]` — for worktrees deleted without `wts remove` (e.g. from your editor or
  with `git worktree remove`): lists their resources, drops that failed before and ports of
  worktrees that are gone, and changes nothing. With `--yes` it runs their `drop` from the current
  worktree's copy of the scripts, retries the failed drops and forgets the ports.

## Commands

| command | what it does |
|---|---|
| `wts status` | Who serves each port (worktree, pid, whether wts started it) and the lock. In proxy mode it also shows the selected worktree, every worktree's ports, and what holds each fixed port. |
| `wts switch [--force]` | Run mode: stops the current owner, starts this worktree's services and waits until they are ready. Proxy mode: forwards the fixed ports here. |
| `wts restart [--force]` | Run mode: restarts this worktree's services. |
| `wts stop [--force]` | Run mode: stops the repo's services. Proxy mode: clears the selection; your servers keep running. |
| `wts logs [service] [-n 50] [-f]` | Run mode: shows service logs (`-f` to follow). |
| `wts lock [--note "..."]` / `wts unlock` | Blocks other worktrees (and agents) from switching or stopping. |
| `wts port [service]` | Proxy mode: this worktree's assigned port(s), start command and env. With a service name it prints just the number. |
| `wts env [service] [--dotenv]` | The env wts.json gives each service in this worktree; with `--dotenv`, only the `NAME=value` lines of one service. |
| `wts env <service> -- <command>` | Runs a command (through the shell, in the service's `dir`) with that service's env added and exits with its exit code. Each argument reaches the program unchanged (`wts env api -- node -e "console.log(1)"`); a single quoted argument is run as a whole command line. The `--` may be left out (PowerShell drops the first `--` before wts sees it): after the service name, the first word that is not a `wts env` option starts the command. |
| `wts remove [worktree] [--delete-worktree] [--force]` | Stops a worktree's services, drops its resources, forgets its ports. `--delete-worktree` also deletes the git worktree. |
| `wts prune [--yes]` | Lists the resources of worktrees that no longer exist and failed drops; `--yes` drops them and forgets their ports. |
| `wts watch [--auto\|--manual] [--delay 3] [--no-orca] [--ui float\|tray\|none]` | Shows the floating button, runs the proxy, and optionally auto-switches. |
| `wts proxy` | Proxy mode: runs only the forwarder, without the button. |
| `wts focus [path]` | Tells a running `wts watch` which worktree you are on (for editor integrations). |
| `wts init --mode run\|proxy [--write] [--overwrite]` | Detects the dev servers and proposes (or writes) a wts.json. |
| `wts init --db <type> ...` / `wts db add <type> ...` | Adds a database per worktree to wts.json; see [Database snapshots](#database-snapshots). |
| `wts db setup [--resource KEY] [--superuser-env NAME] [--print-sql] [--no-save-env]` | Once per machine: creates the restricted database role and checks it cannot drop the source. |
| `wts setup [--uninstall] [--dry-run] [--no-mcp] [--no-hook]` | Registers the MCP server and the hook in Claude Code. |
| `wts --version` | The installed version. |
| `wts mcp` / `wts hook` | The MCP server (stdio) and the Claude Code PreToolUse hook. Your agent starts these, not you. |

`--force` overrides another worktree's lock; with `wts remove --delete-worktree` it also deletes a
worktree that has changes. Exit codes: `0` ok, `1` failure, `2` refused.

## The floating button (`wts watch`)

<img src="https://raw.githubusercontent.com/YitFei/worktree-switcher/main/docs/images/button.png" alt="The floating button: project › worktree, restart, Manual/Auto" width="420">

<img src="https://raw.githubusercontent.com/YitFei/worktree-switcher/main/docs/images/menu.png" alt="The menu: routes from the fixed ports to the selected worktree, each worktree's ports, settings" width="440">

- **Dot colour:**
  - green: serving;
  - yellow: switching;
  - red: a server is missing, or something else holds a fixed port;
  - gray: stopped, or nothing selected.
- **Name.** Click it (or right-click anywhere on the button) to open the menu:
  - The project's worktrees; click one to switch to it. Worktrees asleep in Orca are left out
    (the running one always stays); wake one in Orca to see it again.
  - The routes, for example `:5173 ──→ :5175  web`: green when the route works, red when it does not.
  - Each worktree's ports. `:5176?` means the port is assigned but nothing is running on it.
  - ↻ Restart, and **Logs ▸** (run mode): one entry per server, plus All. Each opens a terminal
    window that follows that server's output live (`wts logs <service> -f`), since wts runs the
    servers in the background. A server that failed (not running while the others are, or its
    port held by another program) is shown in red, both in Logs and in its route line.
  - Lock / Unlock, Stop.
  - **Settings ▸** Auto-switch (follow Orca), Show all projects, Flash on switch.
  - Exit.
  - Hover any item for what it does.
- **↻**
  - Run mode: restarts the running worktree's servers.
  - Proxy mode: re-detects the servers and resets connections. To restart your own server, use its terminal.
- **Manual / Auto**
  - *Manual* (the default): wts switches only when you ask (from the menu, `wts switch`, or an agent).
  - *Auto*: wts follows the worktree you select in Orca (or via `wts focus`) once you stay on it
    for `--delay` seconds. Auto only reacts when the selection *changes*, so it never undoes a
    manual switch.

More about the button:

- **Flash on switch** (on by default): when another worktree takes over the ports, the button
  flashes a moving gradient twice. This happens however the switch was made: the menu,
  `wts switch`, an agent, or Auto. Turn it off in the menu.
- Drag it anywhere; it remembers its position.
- It never takes keyboard focus.
- Your choices (Auto, Show all projects, Flash on switch) are saved in `~/.wts/watch.json`.
- `--ui tray` shows a tray icon with the same menu instead; `--ui none` shows nothing.
- One `wts watch` serves every project.

## Coding agents (MCP + hook)

After `wts setup`, every new Claude Code session has the `worktree-switcher` MCP server:

| tool | what it does |
|---|---|
| `wts_status` | Who serves the ports, whether that is the agent's worktree, and the lock. In proxy mode also: assigned ports, start hints, what holds each fixed port, and warnings. |
| `wts_switch` | Runs or selects the agent's worktree. Refused when another worktree holds the lock. |
| `wts_restart` | Run mode: restarts the agent's servers, instead of the agent killing and restarting them by hand. |
| `wts_stop` | Run mode: stops the servers. Proxy mode: clears the selection. |
| `wts_logs` | The last lines of the service logs. |
| `wts_port` | Proxy mode: the agent's assigned ports, start commands and env. Run mode: the env wts gives each service. |
| `wts_init` | Detects the dev servers and proposes or writes a wts.json. The agent must ask you run or proxy first. |

The server's instructions tell agents to:

- never start dev servers or kill processes on their ports themselves (run mode);
- use `wts_restart` to restart;
- in proxy mode, start their own servers on the assigned port, and never point the app's own
  proxy settings at an assigned port;
- never override a lock;
- report refusals to you instead of working around them.

**The hook** (`wts hook`, a Claude Code PreToolUse hook) enforces the run-mode rule. In a run-mode
worktree it blocks these commands and points the agent at `wts_switch`:

- `npm`, `pnpm`, `yarn` or `bun` with `dev`, `start` or `serve`;
- `vite`, `next dev`, `dotnet run` and `dotnet watch`;
- any `wts … --force`.

Limits of the hook:

- It ignores quoted text and heredocs, so a commit message that mentions `npm run dev` is fine.
- For the same reason it does not catch `bash -c "npm run dev"`.
- It never blocks anything outside wts-managed worktrees, and it allows everything if it hits an
  internal error.

For Codex, `wts setup` prints the `~/.codex/config.toml` snippet. For other MCP clients, run
`node <install>/dist/src/cli.js mcp` over stdio.

## Orca

[Orca](https://www.onorca.dev) creates one git worktree per task or agent, but it does not manage
dev servers or ports for local worktrees. wts fills that gap:

- For Auto mode, `wts watch` reads which workspace is selected in Orca from Orca's local state
  database; no plugin is needed. That database is Orca's internal format, not a public API. If an
  Orca update changes it, Auto stops following Orca, and everything else keeps working.
- Commit `wts.json` to the branch Orca creates workspaces from, so new workspaces have it.
- Orca's `worktree.sharedDirectories` setting (in orca.yaml) can share `node_modules` between worktrees.

## Safety rules

- wts only stops a process on a port if it belongs to a worktree of this repo. That means one of:
  - wts started it. wts records the process tree and the creation time, so a reused PID is never
    mistaken for it.
  - Its executable or command line contains a worktree path.

  Anything else is reported and left running.
- The proxy never takes a port that another program already serves; it waits until the port is
  free. It only accepts connections from this machine.
- Locks (`wts lock`) stop other worktrees and agents from switching away from what you are testing.
- Docker is never started, stopped or changed, and other shared infrastructure is never touched.
  The one use: with a database resource that sets `docker` (docker mode), wts runs the database's
  own tools (`pg_dump`, `mysqldump`, `sqlcmd`, ...) with `docker exec` inside that named container,
  and reads `docker ps`, `docker port` and `docker inspect` to find and check it.
- State lives in two places:
  - `<git-common-dir>/wts/`, shared by all worktrees of a repo: state, lock, assigned ports, logs.
  - `~/.wts/`: button preferences and position, remembered projects.

## Limitations

- Windows only for now (the database copies also run in CI on Linux; saving the admin variable is Windows-only).
- Auto mode depends on Orca's internal state database.
- Proxy mode needs every backend to accept a port other than its fixed one.
- The hook matches command text, so commands hidden inside quotes (`bash -c "…"`) are not caught.
- So far it has been tested on only a few machines. Please report issues.

## Troubleshooting

| symptom | what to do |
|---|---|
| `wts switch` is refused: the port is held by a process that is not a worktree of this repo | `wts status` names the process. Stop it yourself; wts never kills unknown processes. |
| The button is red and says ":5173 held" | Something started on the fixed port outside the proxy, often a server left over from a removed worktree. The tooltip and `wts status` name it. |
| The page says "wts: … has no 'web' server running" | Proxy mode: the selected worktree has no server. Start it on the port `wts port` shows, or select another worktree. |
| A worktree is missing from the menu | It has no wts.json yet. Merge the branch that contains it. |
| The agent cannot see the tools | Start a new agent session (or reconnect via `/mcp`), and check `claude mcp list`. |
| The button does not appear | Run `wts watch` in a terminal and read its output. |

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the project
layout, how to test safely, and the release steps.

## License

[MIT](LICENSE) © 2026 Yif
