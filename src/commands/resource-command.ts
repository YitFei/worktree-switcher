// The command driver: a resource without `type`, made and dropped by the project's own commands.
// wts runs them through the shell (they are shell lines), keeps the values `create` printed
// (resources.json) and hands them to templates.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CommandResourceConfig, ResourceConfig } from "../config.js";
import type { CtxWithConfig } from "../context.js";
import { render } from "../env.js";
import { WtsError } from "../errors.js";
import { killTree } from "../platform/win.js";
import type { ResourceDriver } from "../resource-driver.js";
import { neededKeys, parseValueLine, type ResourceRecord } from "../resources.js";

/** Used when neither wts.json nor the record says (records written before timeoutSec existed). */
const DEFAULT_TIMEOUT_SEC = 300;

export const commandDriver: ResourceDriver = {
  kind: "command",

  async create(ctx, name, cfg) {
    const res = asCommand(name, cfg);
    const cmd = render(res.create, { worktree: ctx.current, ports: {} });
    const cwd = path.join(ctx.current, res.dir);
    if (!fs.existsSync(cwd)) throw new WtsError(`resources.${name}.dir does not exist: ${cwd}`);
    console.error(`creating ${name} for ${path.basename(ctx.current)}: ${cmd}`);
    const r = await runCommand(name, cmd, cwd, res.timeoutSec);
    if (r.error) {
      throw new WtsError(`resources.${name}.create failed (${r.error}): ${cmd}\nNothing was started. Fix the command or what it needs, then try again.`);
    }
    const absent = neededKeys(ctx.config, name).filter((k) => !(k in r.values));
    if (absent.length > 0) {
      const printed = Object.keys(r.values);
      throw new WtsError(
        `resources.${name}.create exited 0 but printed no ${absent.map((k) => `${k}=`).join(", ")} line ` +
          `(wts.json uses {${name}.${absent[0]}}; it printed ${printed.length ? printed.join(", ") : "no NAME=value lines"}; names are case-sensitive): ${cmd}\n` +
          `Nothing was recorded or started. Fix the command or wts.json, then try again; the command runs again, so it must cope with what this run made.`,
      );
    }
    return { values: r.values, dir: res.dir, drop: res.drop, createdAt: new Date().toISOString() };
  },

  /**
   * The current wts.json's `drop` when it still has the resource as a command resource, else the
   * one recorded at create time. Runs in the resource's `dir` of that worktree, or of the current
   * one when the worktree is gone.
   */
  async drop(ctx, worktree, name, rec) {
    const res = current(ctx, name);
    const dir = res?.dir ?? rec.dir ?? ".";
    const cwd = [path.join(worktree, dir), path.join(ctx.current, dir)].find((d) => fs.existsSync(d)) ?? ctx.current;
    let cmd: string;
    try {
      cmd = render(res?.drop ?? rec.drop ?? "", { worktree, ports: {}, resources: { [name]: rec.values } });
    } catch (e) {
      return { failed: (e as Error).message };
    }
    console.log(`dropping ${name} of ${path.basename(worktree)}: ${cmd}`);
    const error = (await runCommand(name, cmd, cwd, res?.timeoutSec ?? DEFAULT_TIMEOUT_SEC)).error;
    return error === null ? null : { failed: error, what: cmd };
  },

  values: (_ctx, _name, rec) => rec.values,

  subject: (name) => name,

  describe(rec) {
    const keys = Object.keys(rec.values);
    return keys.length ? `values: ${keys.join(", ")}` : "it printed no NAME=value lines";
  },

  target(ctx, worktree, name, rec) {
    return render(current(ctx, name)?.drop ?? rec.drop ?? "", { worktree, ports: {}, resources: { [name]: rec.values } });
  },
};

function asCommand(name: string, cfg: ResourceConfig): CommandResourceConfig {
  if (cfg.type !== undefined) throw new Error(`resources.${name} has type "${cfg.type}"; it is not a command resource`);
  return cfg;
}

/** wts.json's entry for `name` while it is still a command resource. */
function current(ctx: CtxWithConfig, name: string): CommandResourceConfig | undefined {
  const cfg = ctx.config.resources[name];
  return cfg && cfg.type === undefined ? cfg : undefined;
}

export interface CommandResult {
  /** null on success; else why it failed (exit code, timeout, could not start). */
  error: string | null;
  values: Record<string, string>;
}

/**
 * Run a resource command through the shell. Output is shown as it comes, prefixed with the
 * resource name; NAME=value lines are kept as values and shown by name only (they may be secrets).
 * Progress goes to stderr (as does `ensureResources`'), so the first `wts env <service> --dotenv >
 * .env` or `wts port <service>` of a worktree, which runs `create`, still prints only its answer.
 */
export function runCommand(name: string, cmd: string, cwd: string, timeoutSec: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    const values: Record<string, string> = {};
    const child = spawn(cmd, { shell: true, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeoutSec * 1000);
    const lines = (stream: NodeJS.ReadableStream, onLine: (l: string) => void) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buf += chunk;
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() ?? "";
        parts.forEach(onLine);
      });
      stream.on("end", () => buf && onLine(buf));
    };
    lines(child.stdout!, (l) => {
      const v = parseValueLine(l);
      if (v) values[v.name] = v.value;
      else if (l.trim()) console.error(`  ${name}| ${l}`);
    });
    lines(child.stderr!, (l) => l.trim() && console.error(`  ${name}| ${l}`));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ error: `could not start: ${e.message}`, values });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) resolve({ error: `stopped after ${timeoutSec}s (resources.${name}.timeoutSec)`, values });
      else resolve({ error: code === 0 ? null : `exit code ${code}`, values });
    });
  });
}
