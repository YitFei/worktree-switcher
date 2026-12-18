#!/usr/bin/env node
import { parseArgs } from "node:util";
import { WtsError } from "./errors.js";
import { loadContext, loadContextWithConfig } from "./context.js";
import { status } from "./commands/status.js";
import { switchTo } from "./commands/switch.js";
import { stop } from "./commands/stop.js";
import { logs } from "./commands/logs.js";
import { lock, unlock } from "./commands/lock.js";
import { watch } from "./commands/watch.js";
import { focus } from "./commands/focus.js";
import { serveMcp } from "./mcp.js";
import { runHook } from "./hook.js";
import { assignedWithHints, runProxy } from "./commands/select.js";
import { planPorts } from "./discover.js";
import { proposeInit, SETUP_HINT, writeInit, type InitProposal } from "./init.js";
import { dbOptions } from "./db/add.js";
import { applyDbSetup, planDbSetup, setupSqlText, superuserFrom } from "./commands/db.js";
import { setup } from "./commands/setup.js";
import { envCommand, serviceEnv, worktreeVars } from "./commands/env.js";
import { maskedEnv, toDotenv } from "./env.js";
import { prune, removeWorktree } from "./commands/resources.js";
import { VERSION } from "./version.js";
import { splitArgv } from "./args.js";

const USAGE = `wts — switch which git worktree owns the repo's dev-server ports

Usage (run inside any worktree that has a wts.json):
  wts status                     who owns each configured port
  wts switch [--force]           run mode: stop the current owner, start this worktree's services
                                 proxy mode: forward the fixed ports to this worktree
  wts proxy                      proxy mode: run the forwarder (wts watch also runs it)
  wts port [service]             proxy mode: the port this worktree runs a service on (and how to start it)
  wts env [service] [--dotenv]   the env wts.json gives each service in this worktree
  wts env <service> -- <cmd>     run a command with that service's env (proxy mode: start your server)
  wts stop [--force]             stop services owned by worktrees of this repo
  wts remove [worktree] [--delete-worktree] [--force]
                                 done with a worktree: stop its services, run its resources' drop,
                                 forget its ports; --delete-worktree also runs git worktree remove
  wts prune [--yes]              list the resources of worktrees that no longer exist (and drops
                                 that failed before); --yes drops them and forgets their ports
  wts prune --forget-refused     forget the records wts refused to drop, after a person checked
                                 them; drops nothing (what they name stays on the server)
  wts logs [service] [-n 50] [-f]
  wts lock [--note "..."] [--force]
  wts unlock [--force]
  wts watch [--auto|--manual] [--delay 3] [--no-orca] [--ui float|tray|none]
                                 floating button (status, menu, restart, Auto/Manual) and the
                                 proxy for proxy-mode repos; Auto follows the worktree you select
                                 in Orca, Manual (default, remembered) switches only on request
  wts restart [--force]          run mode: restart this worktree's servers
  wts focus [path]               tell a running \`wts watch\` which worktree you are on
  wts init --mode run|proxy [--db postgres|mssql|mysql DATABASE FLAGS] [--write] [--overwrite]
                                 detect the dev servers and propose (or write) a wts.json;
                                 with --db also a database per worktree (a snapshot of --from)
  wts db add <postgres|mssql|mysql> DATABASE FLAGS [--mode run|proxy] [--write] [--overwrite]
                                 the same as wts init --db: add the database to wts.json (or, with
                                 no wts.json yet, run init first); --overwrite replaces only it
      DATABASE FLAGS: --from env:NAME [--resource db] [--name app_{worktree}] [--admin env:NAME]
                      [--docker CONTAINER|none] [--docker-port N] [--allow-host HOST ...]
                      [--guard server|wts] [--timeout SEC] [--service SVC --env VAR[=key] ...]
  wts db setup [--resource KEY] [--superuser-env NAME] [--print-sql] [--no-save-env]
                                 once per machine: create or align the restricted role the
                                 database resources use, save its connection to the admin
                                 variable, check it cannot drop the source. The superuser comes
                                 from NAME or a prompt, for this run only; --print-sql shows every
                                 statement and changes nothing
  wts setup [--uninstall] [--dry-run] [--no-mcp] [--no-hook]
                                 register the MCP server and the agent hook in Claude Code
  wts mcp                        MCP server (stdio) for coding agents
  wts hook                       Claude Code PreToolUse guard (reads the event on stdin)
  wts --version                  the installed version

--force overrides a lock held by another worktree. Processes that cannot be attributed
to a worktree of this repo are never killed.`;

async function main(all: string[]): Promise<void> {
  // `wts env <service> [--] <cmd ...>`: the command, untouched (see splitArgv for why `--` is optional).
  const { argv, run: rest } = splitArgv(all);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      force: { type: "boolean", default: false },
      note: { type: "string" },
      n: { type: "string", short: "n", default: "50" },
      follow: { type: "boolean", short: "f", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
      orca: { type: "boolean" },
      "no-orca": { type: "boolean", default: false },
      auto: { type: "boolean", default: false },
      manual: { type: "boolean", default: false },
      "orca-db": { type: "string" },
      delay: { type: "string", default: "3" },
      ui: { type: "string", default: "float" },
      "no-tray": { type: "boolean", default: false },
      mode: { type: "string" },
      write: { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      uninstall: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      "no-mcp": { type: "boolean", default: false },
      "no-hook": { type: "boolean", default: false },
      dotenv: { type: "boolean", default: false },
      "delete-worktree": { type: "boolean", default: false },
      db: { type: "string" },
      resource: { type: "string" },
      from: { type: "string" },
      name: { type: "string" },
      admin: { type: "string" },
      docker: { type: "string" },
      "docker-port": { type: "string" },
      "allow-host": { type: "string", multiple: true },
      guard: { type: "string" },
      timeout: { type: "string" },
      service: { type: "string" },
      env: { type: "string", multiple: true },
      "superuser-env": { type: "string" },
      "print-sql": { type: "boolean", default: false },
      "no-save-env": { type: "boolean", default: false },
      "forget-refused": { type: "boolean", default: false },
    },
  });
  const [command, arg, arg2] = positionals;
  const cwd = process.cwd();

  if (values.version) {
    console.log(VERSION);
    return;
  }
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case "status":
      return status(loadContextWithConfig(cwd));
    case "switch":
    case "up":
      await switchTo(loadContextWithConfig(cwd), values.force);
      return;
    case "stop":
      return stop(loadContextWithConfig(cwd), values.force);
    case "logs": {
      const n = Number(values.n);
      if (!Number.isInteger(n) || n < 0) throw new WtsError("-n must be a non-negative integer", 2);
      return logs(loadContextWithConfig(cwd), arg, n, values.follow);
    }
    case "lock":
      return lock(loadContext(cwd), values.note, values.force);
    case "unlock":
      return unlock(loadContext(cwd), values.force);
    case "watch": {
      const delaySec = Number(values.delay);
      if (!Number.isFinite(delaySec) || delaySec < 0) throw new WtsError("--delay must be a non-negative number", 2);
      const ui = values["no-tray"] ? "none" : values.ui;
      if (ui !== "float" && ui !== "tray" && ui !== "none") throw new WtsError("--ui must be float, tray or none", 2);
      if (values.auto && values.manual) throw new WtsError("--auto and --manual are exclusive", 2);
      const orca = values["no-orca"] ? false : values.orca ? true : undefined;
      const auto = values.auto ? true : values.manual ? false : undefined;
      return watch({ orca, auto, orcaDb: values["orca-db"], delaySec, ui });
    }
    case "focus":
      return focus(arg ?? cwd);
    case "proxy":
      return runProxy(loadContextWithConfig(cwd));
    case "restart": {
      const ctx = loadContextWithConfig(cwd);
      if (ctx.config.mode === "proxy") {
        console.log("proxy mode: wts does not run your servers. Restart the server in its own terminal; the proxy picks it up by itself.");
        return;
      }
      await switchTo(ctx, values.force, { restart: true });
      return;
    }
    case "port": {
      const ctx = loadContextWithConfig(cwd);
      if (ctx.config.mode !== "proxy") throw new WtsError("`wts port` is for proxy mode; in run mode wts starts the servers on the fixed ports", 2);
      const assigned = assignedWithHints(ctx, (await planPorts(ctx)).mine);
      if (arg) {
        if (!assigned[arg]) throw new WtsError(`unknown service "${arg}" (or no free port left in its range)`, 2);
        console.log(String(assigned[arg].port)); // bare number, for scripts
      } else {
        const vars = await worktreeVars(ctx);
        for (const [s, a] of Object.entries(assigned)) {
          console.log(`${s}: ${a.port}  ->  ${a.startHint}`);
          const env = toDotenv(maskedEnv(serviceEnv(ctx, s, vars)));
          for (const line of env ? env.split("\n") : []) console.log(`    ${line}`);
        }
      }
      return;
    }
    case "remove":
      return removeWorktree(loadContextWithConfig(cwd), arg, { force: values.force, deleteWorktree: values["delete-worktree"] });
    case "prune":
      return prune(loadContextWithConfig(cwd), { yes: values.yes, dryRun: values["dry-run"], forgetRefused: values["forget-refused"] });
    case "env":
      return envCommand(loadContextWithConfig(cwd), arg, { dotenv: values.dotenv, run: rest });
    case "init":
    case "db": {
      if (command === "db" && arg === "setup") return dbSetup(cwd, values);
      // `wts db add <type>` is `wts init --db <type>`: the same function, the same output (8a).
      if (command === "db" && arg !== "add") throw new WtsError(`unknown command "db ${arg ?? ""}"; use wts db add <postgres|mssql|mysql> or wts db setup (see wts --help)`, 2);
      if (command === "db" && !arg2) throw new WtsError("wts db add needs a type: postgres, mssql or mysql", 2);
      const db = dbOptions({
        db: command === "db" ? arg2 : values.db,
        resource: values.resource,
        from: values.from,
        name: values.name,
        admin: values.admin,
        docker: values.docker,
        dockerPort: values["docker-port"],
        allowHosts: values["allow-host"],
        guard: values.guard,
        timeoutSec: values.timeout,
        service: values.service,
        env: values.env,
      });
      const p = proposeInit(cwd, { mode: values.mode, db, overwrite: values.overwrite });
      return printInit(p, values.write, values.overwrite);
    }
    case "setup":
      return setup({ mcp: !values["no-mcp"], hook: !values["no-hook"], uninstall: values.uninstall, dryRun: values["dry-run"] });
    case "mcp":
      return serveMcp();
    case "hook":
      process.exitCode = await runHook();
      return;
    default:
      throw new WtsError(`unknown command "${command}"\n\n${USAGE}`, 2);
  }
}

/** `wts db setup` (8b): plan every typed resource, then print the SQL or apply and print each line. */
async function dbSetup(cwd: string, values: { resource?: string; "superuser-env"?: string; "print-sql": boolean; "no-save-env": boolean }): Promise<void> {
  const plans = planDbSetup(cwd, { resource: values.resource, saveEnv: !values["no-save-env"] });
  if (values["print-sql"]) {
    for (const p of plans) for (const l of setupSqlText(p)) console.log(l);
    console.log("-- (printed only; nothing was run)");
    return;
  }
  const superuser = superuserFrom(values["superuser-env"]);
  for (const p of plans) {
    console.log(p.header);
    await applyDbSetup(p, superuser, (l) => console.log(`  ${l.status === "warning" ? "warning: " : ""}${l.text}`));
  }
  console.log("done");
}

function printInit(p: InitProposal, write: boolean, overwrite: boolean): void {
  for (const s of p.services) console.log(`${s.name}: ${s.framework} in ${s.dir}, port ${s.port ?? "?"} (from ${s.source})`);
  console.log("");
  if (p.json) console.log(p.json);
  for (const n of p.notes) console.log(`note: ${n}`);
  if (write) {
    writeInit(p, { overwrite });
    console.log(`wrote ${p.file}`);
    if (p.database) console.log(SETUP_HINT);
  } else if (p.json) {
    console.log(p.exists && !p.database ? `(${p.file} exists; --write --overwrite to replace it)` : "(not written; add --write)");
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  if (e instanceof WtsError) {
    console.error(`wts: ${e.message}`);
    process.exit(e.exitCode);
  }
  if (e instanceof Error && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS")) {
    console.error(`wts: ${e.message}`);
    process.exit(2);
  }
  throw e;
});
