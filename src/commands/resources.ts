// Per-worktree resources: `create` before a worktree's services first start, `drop` on
// `wts remove` and `wts prune`. The commands are the project's; wts runs them, keeps the values
// `create` printed (resources.json) and hands them to templates.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WtsError } from "../errors.js";
import { render } from "../env.js";
import { isAlive, samePath } from "../owner.js";
import { killTree, snapshot } from "../platform/win.js";
import { discover } from "../discover.js";
import { readPortMap, writePortMap } from "../ports.js";
import {
  keyOf,
  liveSharer,
  neededKeys,
  parseValueLine,
  pruneTargets,
  readResourceMap,
  recordsOf,
  writeResourceMap,
  type ResourceMap,
  type ResourceRecord,
} from "../resources.js";
import { inspect, label, ports, sleep, type CtxWithConfig } from "../context.js";
import { stopOwned } from "./stop.js";

const LOCK_WAIT_MS = 15 * 60_000;
/** A lock file with no pid yet is being written by a starting wts; only older than this is it stale. */
const LOCK_GRACE_MS = 10_000;

/**
 * The values of this worktree's resources, creating the ones that do not exist yet (in wts.json
 * order). A failed `create` throws: nothing that needs its values may start.
 */
export async function ensureResources(ctx: CtxWithConfig): Promise<Record<string, Record<string, string>>> {
  const names = Object.keys(ctx.config.resources);
  if (names.length === 0) return {};
  const valuesOf = (map: ResourceMap) => Object.fromEntries(Object.entries(recordsOf(map, ctx.current)).map(([n, r]) => [n, r.values]));
  const missing = (map: ResourceMap) => names.filter((n) => !recordsOf(map, ctx.current)[n]);

  let map = readResourceMap(ctx.store.dir);
  checkNotRemoving(ctx, map);
  if (missing(map).length === 0) return valuesOf(map);

  return withLock(ctx.store.dir, async () => {
    map = readResourceMap(ctx.store.dir); // another wts may have created them while we waited
    checkNotRemoving(ctx, map);
    for (const name of missing(map)) {
      const res = ctx.config.resources[name];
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
      const record: ResourceRecord = { values: r.values, dir: res.dir, drop: res.drop, createdAt: new Date().toISOString() };
      const key = keyOf(map, ctx.current);
      map[key] = { ...(map[key] ?? {}), [name]: record };
      writeResourceMap(ctx.store.dir, map); // at once: a later failure must not forget this one
      const keys = Object.keys(r.values);
      console.error(`created ${name}${keys.length ? ` (values: ${keys.join(", ")})` : " (it printed no NAME=value lines)"}`);
    }
    return valuesOf(map);
  });
}

function checkNotRemoving(ctx: CtxWithConfig, map: ResourceMap): void {
  const pending = Object.entries(recordsOf(map, ctx.current)).filter(([, r]) => r.removing);
  if (pending.length > 0) {
    const names = pending.map(([n]) => n).join(", ");
    throw new WtsError(`${names} of this worktree could not be dropped by \`wts remove\` and is waiting for \`wts prune\`; run it first`);
  }
}

/** One line for `wts status`: this worktree's resources and what waits for `wts prune`; null when wts.json has none. */
export function resourceSummary(ctx: CtxWithConfig): string | null {
  const map = readResourceMap(ctx.store.dir);
  const names = Object.keys(ctx.config.resources);
  const pending = pruneTargets(map, ctx.worktrees).reduce((n, t) => n + t.resources.length, 0);
  if (names.length === 0 && pending === 0) return null;
  const mine = recordsOf(map, ctx.current);
  const parts = names.map((n) => `${n} ${mine[n] ? (mine[n].removing ? "(drop failed)" : "(created)") : "(created on first start)"}`);
  return `${parts.join(", ") || "none"}${pending ? `; ${pending} waiting for \`wts prune\`` : ""}`;
}

export interface DropResult {
  dropped: string[];
  failed: { name: string; reason: string }[];
  /** Not dropped because a live worktree uses the same resource; forgotten for this worktree. */
  skipped: { name: string; sharedWith: string }[];
}

/**
 * Drop `names` of `worktree` (reverse creation order) and forget each one that dropped. A failed
 * drop stays recorded, marked for `wts prune`. The current wts.json's `drop` is used when it still
 * has the resource, else the one recorded at create time. Runs in the resource's `dir` of that
 * worktree, or of the current one when the worktree is gone. A resource that another live
 * worktree uses too (same values or same drop command, see `liveSharer`) is not dropped: it is
 * forgotten for this worktree, with a warning.
 */
export async function dropResources(ctx: CtxWithConfig, worktree: string, names: string[]): Promise<DropResult> {
  return withLock(ctx.store.dir, async () => {
    const map = readResourceMap(ctx.store.dir);
    const key = keyOf(map, worktree);
    const recs = map[key] ?? {};
    const result: DropResult = { dropped: [], failed: [], skipped: [] };
    for (const name of Object.keys(recs).filter((n) => names.includes(n)).reverse()) {
      const rec = recs[name];
      const res = ctx.config.resources[name];
      const sharer = liveSharer(map, worktree, name, ctx.worktrees, dropCommandOf(ctx, name));
      if (sharer) {
        delete recs[name];
        map[key] = recs;
        writeResourceMap(ctx.store.dir, map);
        result.skipped.push({ name, sharedWith: sharer });
        console.error(
          `warning: not dropping ${name} of ${path.basename(worktree)}: the live worktree ${sharer} uses the same ${name} (same values or the same drop command). Forgot it for ${worktree}. Give each worktree its own name, e.g. more than {worktree}, if they should not share it.`,
        );
        continue;
      }
      const dir = res?.dir ?? rec.dir;
      const cwd = [path.join(worktree, dir), path.join(ctx.current, dir)].find((d) => fs.existsSync(d)) ?? ctx.current;
      let reason: string | null;
      let cmd = "";
      try {
        cmd = render(res?.drop ?? rec.drop, { worktree, ports: {}, resources: { [name]: rec.values } });
        console.log(`dropping ${name} of ${path.basename(worktree)}: ${cmd}`);
        reason = (await runCommand(name, cmd, cwd, res?.timeoutSec ?? 300)).error;
      } catch (e) {
        reason = (e as Error).message;
      }
      if (reason === null) {
        delete recs[name];
        result.dropped.push(name);
        console.log(`dropped ${name}`);
      } else {
        recs[name] = { ...rec, removing: rec.removing ?? new Date().toISOString(), dropError: reason };
        result.failed.push({ name, reason });
        console.error(`drop of ${name} failed (${reason})${cmd ? `: ${cmd}` : ""}`);
      }
      map[key] = recs;
      writeResourceMap(ctx.store.dir, map);
    }
    return result;
  });
}

/** How `name` would be dropped for a worktree: the current wts.json's `drop`, else the recorded one, rendered. */
function dropCommandOf(ctx: CtxWithConfig, name: string): (worktree: string, rec: ResourceRecord) => string {
  return (worktree, rec) => render(ctx.config.resources[name]?.drop ?? rec.drop, { worktree, ports: {}, resources: { [name]: rec.values } });
}

export interface RemoveOptions {
  force: boolean;
  /** Also delete the git worktree (`git worktree remove`). */
  deleteWorktree: boolean;
}

/**
 * `wts remove [worktree]`: stop the worktree's services, drop its resources, forget its ports and
 * selection. The git worktree itself stays unless `deleteWorktree`.
 */
export async function removeWorktree(ctx: CtxWithConfig, target: string | undefined, opts: RemoveOptions): Promise<void> {
  const wt = resolveWorktree(ctx, target);
  const isMain = ctx.worktrees.length > 0 && samePath(ctx.worktrees[0], wt);
  if (opts.deleteWorktree) {
    if (isMain) throw new WtsError("the main checkout cannot be deleted; run wts remove without --delete-worktree to only drop its resources", 2);
    if (samePath(wt, ctx.current)) throw new WtsError("run `wts remove <worktree> --delete-worktree` from another worktree: a folder cannot be deleted from inside", 2);
  }
  const lock = ctx.store.readLock();
  if (lock && samePath(lock.worktree, wt)) {
    if (!opts.force && !samePath(wt, ctx.current)) throw new WtsError(`${path.basename(wt)} holds the lock since ${lock.time}; use --force to remove it anyway`, 2);
    ctx.store.clearLock();
  }
  // git refuses to delete a worktree with changes; find out before stopping or dropping anything,
  // so a refusal does not leave a worktree whose data is already gone.
  if (opts.deleteWorktree && !opts.force) {
    const changes = worktreeChanges(wt);
    if (changes.length > 0) {
      const shown = changes.slice(0, 5).map((l) => `  ${l}`).join("\n");
      throw new WtsError(
        `${path.basename(wt)} has ${changes.length} changed or untracked file(s); git would not delete it, so nothing was stopped or dropped:\n${shown}${changes.length > 5 ? "\n  ..." : ""}\nCommit or discard them, or use --force to delete the worktree with its changes.`,
        2,
      );
    }
  }
  console.log(`removing ${label(wt, ctx.current)}`);

  await stopServices(ctx, wt);

  const names = Object.keys(recordsOf(readResourceMap(ctx.store.dir), wt));
  const result: DropResult = names.length > 0 ? await dropResources(ctx, wt, names) : { dropped: [], failed: [], skipped: [] };

  const portMap = readPortMap(ctx.store.dir);
  const portKey = Object.keys(portMap).find((k) => samePath(k, wt));
  if (portKey) {
    delete portMap[portKey];
    writePortMap(ctx.store.dir, portMap);
    console.log("forgot its assigned ports");
  }

  if (opts.deleteWorktree) {
    try {
      execFileSync("git", ["worktree", "remove", ...(opts.force ? ["--force"] : []), wt], { cwd: ctx.current, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      console.log(`deleted the git worktree ${wt}`);
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? (e as Error).message).trim();
      throw new WtsError(`git worktree remove failed: ${msg}${opts.force ? "" : " (--force deletes it with its changes)"}`);
    }
  }

  if (result.failed.length > 0) {
    throw new WtsError(`${result.failed.map((f) => f.name).join(", ")} could not be dropped; it stays recorded and \`wts prune\` tries again`);
  }
  const notes = [
    ...(result.dropped.length ? [`dropped ${result.dropped.join(", ")}`] : []),
    ...(result.skipped.length ? [`kept ${result.skipped.map((s) => s.name).join(", ")}: used by another worktree`] : []),
  ];
  console.log(`removed ${path.basename(wt)}${notes.length ? ` (${notes.join("; ")})` : ""}`);
}

/** Stop what runs from `wt`: in run mode the servers wts started; in proxy mode the servers found there. */
async function stopServices(ctx: CtxWithConfig, wt: string): Promise<void> {
  const state = ctx.store.readState();
  const owner = state && samePath(state.owner, wt) ? state : null;
  if (ctx.config.mode === "proxy") {
    for (const f of await discover(ctx.config.services, ctx.worktrees, readPortMap(ctx.store.dir))) {
      if (!samePath(f.worktree, wt)) continue;
      console.log(`stopping ${f.service} :${f.port} (pid ${f.pid})`);
      killTree(f.pid);
    }
    if (owner) {
      ctx.store.clearState();
      console.log("cleared the selection: the proxy answers 502 until the next `wts switch`");
    }
    return;
  }
  const snap = snapshot(ports(ctx));
  const statuses = inspect(ctx, snap.listeners, snap.procs, state).filter((s) => s.worktree && samePath(s.worktree, wt));
  const running = owner && Object.values(owner.services).some((svc) => isAlive(svc, snap.procs));
  if (statuses.length === 0 && !running) {
    if (owner) ctx.store.clearState();
    return;
  }
  for (const s of statuses) console.log(`stopping ${s.service} :${s.port} (pid ${s.pid})`);
  await stopOwned(ctx, statuses, snap.procs, owner);
  console.log("stopped");
}

/** `git status --porcelain` lines of `wt`: what keeps `git worktree remove` (without --force) from deleting it. */
function worktreeChanges(wt: string): string[] {
  try {
    const out = execFileSync("git", ["-C", wt, "status", "--porcelain"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    return out.split(/\r?\n/).filter((l) => l.trim() !== "");
  } catch (e) {
    const msg = String((e as { stderr?: string }).stderr ?? (e as Error).message).trim();
    throw new WtsError(`cannot check ${wt} for changes (git status failed: ${msg}); nothing was stopped or dropped`);
  }
}

/** A worktree of this repo by path or folder name; the current one when not given. */
function resolveWorktree(ctx: CtxWithConfig, target: string | undefined): string {
  if (!target) return ctx.current;
  const byPath = ctx.worktrees.find((w) => samePath(w, path.resolve(target)));
  const byName = ctx.worktrees.filter((w) => path.basename(w).toLowerCase() === target.toLowerCase());
  if (byPath) return byPath;
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new WtsError(`"${target}" matches several worktrees; give its path`, 2);
  throw new WtsError(`"${target}" is not a worktree of this repo${Object.keys(readResourceMap(ctx.store.dir)).length ? " (for a worktree already deleted, use `wts prune`)" : ""}`, 2);
}

export interface PruneOptions {
  dryRun: boolean;
}

/** `wts prune`: drop the resources of worktrees that no longer exist, and drops that failed before. */
export async function prune(ctx: CtxWithConfig, opts: PruneOptions): Promise<void> {
  const map = readResourceMap(ctx.store.dir);
  const targets = pruneTargets(map, ctx.worktrees);
  const portMap = readPortMap(ctx.store.dir);
  const stalePorts = Object.keys(portMap).filter((k) => !ctx.worktrees.some((w) => samePath(w, k)));
  if (targets.length === 0 && stalePorts.length === 0) {
    console.log("nothing to prune");
    return;
  }
  for (const t of targets) {
    const why = t.vanished ? " (worktree no longer exists)" : " (left by wts remove)";
    const shared = t.resources.filter((n) => liveSharer(map, t.worktree, n, ctx.worktrees, dropCommandOf(ctx, n)));
    const drop = t.resources.filter((n) => !shared.includes(n));
    if (drop.length) console.log(`${opts.dryRun ? "would drop" : "dropping"} ${drop.join(", ")} of ${t.worktree}${why}`);
    if (shared.length) console.log(`${opts.dryRun ? "would keep" : "keeping"} ${shared.join(", ")} of ${t.worktree}${why}: another live worktree uses the same; only forgotten`);
  }
  for (const k of stalePorts) console.log(`${opts.dryRun ? "would forget" : "forgetting"} the ports of ${k}`);
  if (opts.dryRun) return;

  const failed: string[] = [];
  for (const t of targets) {
    const r = await dropResources(ctx, t.worktree, t.resources);
    failed.push(...r.failed.map((f) => `${f.name} of ${path.basename(t.worktree)}`));
  }
  if (stalePorts.length > 0) {
    for (const k of stalePorts) delete portMap[k];
    writePortMap(ctx.store.dir, portMap);
  }
  if (failed.length > 0) throw new WtsError(`could not drop ${failed.join(", ")}; it stays recorded for the next \`wts prune\``);
  console.log("pruned");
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

/** One resource operation at a time per repo (several `wts env` may start at once). */
async function withLock<T>(storeDir: string, fn: () => Promise<T>): Promise<T> {
  const file = path.join(storeDir, "resources.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  let told = false;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder = 0;
      let ageMs = 0;
      try {
        holder = Number(fs.readFileSync(file, "utf8").trim()) || 0;
        ageMs = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // released between the calls
      }
      // The file is created before its pid is written: no pid yet means "being taken", not "dead".
      const stale = holder ? !pidAlive(holder) : ageMs > LOCK_GRACE_MS;
      if (stale) {
        fs.rmSync(file, { force: true }); // left by a wts that died
        continue;
      }
      const who = holder ? `another wts (pid ${holder})` : "another wts";
      if (Date.now() > deadline) throw new WtsError(`${who} is still creating or dropping resources; try again later`);
      if (!told) console.error(`waiting for ${who} that is creating or dropping resources`);
      told = true;
      await sleep(300);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function pidAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
