// Per-worktree resources: created before a worktree's services first start, dropped on `wts
// remove` and `wts prune`. This file is the flow, once for every kind (when, the lock,
// resources.json, sharing, remove and prune); the kind's driver does the work (resource-driver.ts).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WtsError } from "../errors.js";
import { isAlive, samePath } from "../owner.js";
import { killTree, snapshot } from "../platform/win.js";
import { kindOf, type ResourceKind } from "../config.js";
import type { DropOptions, DropOutcome, ResourceDriver } from "../resource-driver.js";
import { commandDriver } from "./resource-command.js";
import { databaseDriver } from "../db/driver.js";
import { discover } from "../discover.js";
import { readPortMap, writePortMap } from "../ports.js";
import {
  keyOf,
  liveSharer,
  pendingDrop,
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

/** The driver of each resource kind. A kind without one loads from wts.json but cannot be created yet. */
const DRIVERS: Partial<Record<ResourceKind, ResourceDriver>> = { command: commandDriver, database: databaseDriver };

function driverOf(kind: ResourceKind, name: string): ResourceDriver {
  const driver = DRIVERS[kind];
  if (!driver) throw new WtsError(`resources.${name}: ${kind} resources are not supported by this version of wts yet`);
  return driver;
}

/** The driver that made `rec` (records without a kind are command records). */
function driverOfRecord(rec: ResourceRecord, name: string): ResourceDriver {
  return driverOf(rec.kind ?? "command", name);
}

/**
 * The values of this worktree's resources, creating the ones that do not exist yet (in wts.json
 * order). A failed `create` throws: nothing that needs its values may start.
 */
export async function ensureResources(ctx: CtxWithConfig): Promise<Record<string, Record<string, string>>> {
  const names = Object.keys(ctx.config.resources);
  if (names.length === 0) return {};
  // Only the resources wts.json has: a template can use no other (load refuses an unknown token),
  // and a database record of a resource wts.json dropped or renamed has no admin to compute its url.
  // That record stays for `wts remove` / `wts prune`, which keep it until wts.json has it again.
  const valuesOf = (map: ResourceMap) =>
    Object.fromEntries(Object.entries(recordsOf(map, ctx.current)).filter(([n]) => names.includes(n)).map(([n, r]) => [n, driverOfRecord(r, n).values(ctx, n, r)]));
  // A record still "creating" is not there yet: another wts may be creating it (wait for the lock).
  const missing = (map: ResourceMap) => names.filter((n) => !recordsOf(map, ctx.current)[n] || recordsOf(map, ctx.current)[n].phase === "creating");

  let map = readResourceMap(ctx.store.dir);
  checkNotRemoving(ctx, map, false);
  if (missing(map).length === 0) return valuesOf(map);

  return withLock(ctx.store.dir, async () => {
    map = readResourceMap(ctx.store.dir); // another wts may have created them while we waited
    checkNotRemoving(ctx, map, true);
    for (const name of missing(map)) {
      const res = ctx.config.resources[name];
      const driver = driverOf(kindOf(res), name);
      const key = keyOf(map, ctx.current);
      // The only writer of resources.json: at once, so a later failure must not forget this one.
      const record = (rec: ResourceRecord | null) => {
        const recs = { ...(map[key] ?? {}) };
        if (rec) recs[name] = rec;
        else delete recs[name];
        map[key] = recs;
        writeResourceMap(ctx.store.dir, map);
      };
      const rec = await driver.create(ctx, name, res, record);
      record(rec);
      console.error(`created ${name} (${driver.describe(rec)})`);
    }
    return valuesOf(map);
  });
}

/**
 * This worktree may not start while one of its records waits for a person or for `wts prune`.
 * `underLock`: no create runs now, so a record still "creating" was left by a wts that died.
 */
function checkNotRemoving(ctx: CtxWithConfig, map: ResourceMap, underLock: boolean): void {
  const recs = Object.entries(recordsOf(map, ctx.current));
  const names = (pick: (r: ResourceRecord) => boolean) => recs.filter(([, r]) => pick(r)).map(([n]) => n).join(", ");
  const refused = recs.filter(([, r]) => r.phase === "refused");
  if (refused.length > 0) {
    const [name, rec] = refused[0];
    throw new WtsError(
      `${names((r) => r.phase === "refused")} of this worktree: wts refused to drop it (${rec.dropError ?? "no reason recorded"}) and never will by itself; a person must look at ${driverOfRecord(rec, name).subject(name, rec)}. Once it is gone, \`wts prune --yes\` forgets the record (when its container was recreated, \`wts prune --forget-refused\` does, once it is gone; it drops nothing).`,
    );
  }
  const removing = names((r) => Boolean(r.removing));
  if (removing) throw new WtsError(`${removing} of this worktree could not be dropped by \`wts remove\` and is waiting for \`wts prune\`; run it first`);
  const stale = underLock ? names((r) => r.phase === "creating") : "";
  if (stale) throw new WtsError(`${stale} of this worktree was left half created by a wts that stopped; run \`wts prune --yes\` to drop it, then start again`);
}

/** One line for `wts status`: this worktree's resources and what waits for `wts prune`; null when wts.json has none. */
export function resourceSummary(ctx: CtxWithConfig): string | null {
  const map = readResourceMap(ctx.store.dir);
  const names = Object.keys(ctx.config.resources);
  const pending = pruneTargets(map, ctx.worktrees).reduce((n, t) => n + t.resources.length, 0);
  if (names.length === 0 && pending === 0) return null;
  const mine = recordsOf(map, ctx.current);
  const state = (r: ResourceRecord) => (r.phase === "refused" ? "(drop refused)" : r.removing ? "(drop failed)" : r.phase === "creating" ? "(being created)" : "(created)");
  const parts = names.map((n) => `${n} ${mine[n] ? state(mine[n]) : "(created on first start)"}`);
  return `${parts.join(", ") || "none"}${pending ? `; ${pending} waiting for \`wts prune\`` : ""}`;
}

export interface DropResult {
  dropped: string[];
  failed: { name: string; reason: string }[];
  /** A guard refused: kept for a person, never retried as a drop. */
  refused: { name: string; reason: string }[];
  /** Not dropped because a live worktree uses the same resource; forgotten for this worktree. */
  skipped: { name: string; sharedWith: string }[];
}

/**
 * Drop `names` of `worktree` (reverse creation order) and forget each one that dropped. A failed
 * drop stays recorded, marked for `wts prune`; a refused one stays recorded as refused, for a
 * person. The record's driver does the drop (resource-driver.ts). A resource that another live
 * worktree uses too (same values or same drop command, see `liveSharer`) is not dropped: it is
 * forgotten for this worktree, with a warning.
 */
export async function dropResources(ctx: CtxWithConfig, worktree: string, names: string[], opts: DropOptions & { onlyPending?: boolean } = { force: false }): Promise<DropResult> {
  return withLock(ctx.store.dir, async () => {
    const map = readResourceMap(ctx.store.dir);
    const key = keyOf(map, worktree);
    const recs = map[key] ?? {};
    const result: DropResult = { dropped: [], failed: [], refused: [], skipped: [] };
    for (const name of Object.keys(recs).filter((n) => names.includes(n)).reverse()) {
      const rec = recs[name];
      // prune listed it before taking the lock: a create that was running then may have finished.
      if (opts.onlyPending && !pendingDrop(rec)) continue;
      const sharer = liveSharer(map, worktree, name, ctx.worktrees, targetOf(ctx, name));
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
      let outcome: DropOutcome;
      try {
        outcome = await driverOfRecord(rec, name).drop(ctx, worktree, name, rec, { force: opts.force, refusedBefore: rec.phase === "refused" });
      } catch (e) {
        outcome = { failed: (e as Error).message };
      }
      if (outcome === null) {
        delete recs[name];
        result.dropped.push(name);
        console.log(`dropped ${name}`);
      } else if ("refused" in outcome) {
        recs[name] = { ...rec, phase: "refused", dropError: outcome.refused };
        result.refused.push({ name, reason: outcome.refused });
        console.error(`refused to drop ${name}; it stays recorded for a person (\`wts prune\` lists it and never drops it)`);
      } else {
        recs[name] = { ...rec, removing: rec.removing ?? new Date().toISOString(), dropError: outcome.failed };
        result.failed.push({ name, reason: outcome.failed });
        console.error(`drop of ${name} failed (${outcome.failed})${outcome.what ? `: ${outcome.what}` : ""}`);
      }
      map[key] = recs;
      writeResourceMap(ctx.store.dir, map);
    }
    return result;
  });
}

/** What a drop of `name` would act on for a worktree (its driver's `target`), for liveSharer. */
function targetOf(ctx: CtxWithConfig, name: string): (worktree: string, rec: ResourceRecord) => string {
  return (worktree, rec) => driverOfRecord(rec, name).target(ctx, worktree, name, rec);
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
  const result: DropResult = names.length > 0 ? await dropResources(ctx, wt, names, { force: opts.force }) : { dropped: [], failed: [], refused: [], skipped: [] };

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

  if (result.refused.length > 0) {
    throw new WtsError(`${result.refused.map((f) => f.name).join(", ")} was refused a drop by a guard; it stays recorded for a person, and wts never drops it`);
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
  /** Drop what is listed. Without it prune only lists (decision 7c). */
  yes: boolean;
  /** `--dry-run`: list only, even with --yes. */
  dryRun: boolean;
  /**
   * `--forget-refused`: forget refused records and drop nothing (13d review M14): for a copy a
   * person has looked at, e.g. one in a recreated container, which wts would refuse forever.
   */
  forgetRefused?: boolean;
}

/**
 * `wts prune`: list the resources of worktrees that no longer exist and those that wait for it
 * (`pendingDrop`); with --yes, drop them. A refused record is listed for a person, never dropped.
 */
export async function prune(ctx: CtxWithConfig, opts: PruneOptions): Promise<void> {
  if (opts.forgetRefused) {
    if (opts.yes) throw new WtsError("--forget-refused drops nothing and does not combine with --yes; run them one after the other", 2);
    return forgetRefused(ctx, !opts.dryRun);
  }
  const apply = opts.yes && !opts.dryRun;
  const map = readResourceMap(ctx.store.dir);
  const targets = pruneTargets(map, ctx.worktrees);
  const portMap = readPortMap(ctx.store.dir);
  const stalePorts = Object.keys(portMap).filter((k) => !ctx.worktrees.some((w) => samePath(w, k)));
  if (targets.length === 0 && stalePorts.length === 0) {
    console.log("nothing to prune");
    return;
  }
  let toDrop = 0;
  for (const t of targets) {
    const recs = recordsOf(map, t.worktree);
    const why = t.vanished ? " (worktree no longer exists)" : "";
    for (const n of t.resources) {
      const rec = recs[n];
      const subject = driverOfRecord(rec, n).subject(n, rec);
      const reason = why || (rec.phase === "creating" ? " (left half created)" : " (left by wts remove)");
      if (rec.phase === "refused") console.log(`refused ${subject} of ${t.worktree}: ${rec.dropError ?? "no reason recorded"} (needs a person; once it is gone, \`wts prune --forget-refused\` forgets the record)`);
      else if (liveSharer(map, t.worktree, n, ctx.worktrees, targetOf(ctx, n))) console.log(`${apply ? "keeping" : "would keep"} ${subject} of ${t.worktree}${reason}: another live worktree uses the same; only forgotten`);
      else {
        toDrop++;
        console.log(`${apply ? "dropping" : "would drop"} ${subject} of ${t.worktree}${reason}`);
      }
    }
  }
  for (const k of stalePorts) console.log(`${apply ? "forgetting" : "would forget"} the ports of ${k}`);
  if (!apply) {
    console.log(toDrop > 0 ? `nothing was dropped; run \`wts prune --yes\` to drop the ${toDrop} listed above` : "nothing was changed; run `wts prune --yes` to apply the list above");
    return;
  }

  const failed: string[] = [];
  const refused: string[] = [];
  for (const t of targets) {
    const r = await dropResources(ctx, t.worktree, t.resources, { force: false, onlyPending: !t.vanished });
    failed.push(...r.failed.map((f) => `${f.name} of ${path.basename(t.worktree)}`));
    refused.push(...r.refused.map((f) => `${f.name} of ${path.basename(t.worktree)}`));
  }
  if (stalePorts.length > 0) {
    for (const k of stalePorts) delete portMap[k];
    writePortMap(ctx.store.dir, portMap);
  }
  const problems = [
    ...(failed.length ? [`could not drop ${failed.join(", ")}; it stays recorded for the next \`wts prune --yes\``] : []),
    ...(refused.length ? [`refused ${refused.join(", ")}: kept for a person, never dropped by wts`] : []),
  ];
  if (problems.length > 0) throw new WtsError(problems.join("; "));
  console.log("pruned");
}

/**
 * `wts prune --forget-refused`: forget refused records, under the lock, and drop nothing (13d review
 * M14). A record is forgotten only when wts cannot lose track of a copy that way: its worktree no
 * longer exists (the line names what may still stand, for a person to drop by hand), or its
 * resource is confirmed gone where it was made (the driver's read-only `confirmGone`). Any other
 * refused record is kept and the command fails saying why (13e review). `apply` false (--dry-run):
 * the same list, nothing written.
 */
async function forgetRefused(ctx: CtxWithConfig, apply: boolean): Promise<void> {
  const { forgot, kept } = await withLock(ctx.store.dir, async () => {
    const map = readResourceMap(ctx.store.dir);
    const forgot: string[] = [];
    const kept: string[] = [];
    const verb = apply ? "forgot" : "would forget";
    for (const [key, recs] of Object.entries(map)) {
      const vanished = !ctx.worktrees.some((w) => samePath(w, key));
      for (const [name, rec] of Object.entries(recs)) {
        if (rec.phase !== "refused") continue;
        const driver = driverOfRecord(rec, name);
        const subject = driver.subject(name, rec);
        if (vanished) {
          forgot.push(`${verb} refused ${subject} of ${key} (worktree no longer exists); nothing was dropped: ${subject} may still exist, for a person to drop by hand after checking it`);
        } else {
          const why = driver.confirmGone ? await driver.confirmGone(ctx, key, name, rec) : "wts cannot check whether it is gone";
          if (why !== null) {
            kept.push(`kept refused ${subject} of ${key}: ${why}; its worktree still exists, so wts forgets it only once it is gone (a person drops it by hand, then runs this again)`);
            continue;
          }
          forgot.push(`${verb} refused ${subject} of ${key}: confirmed gone where it was made; nothing was dropped`);
        }
        if (apply) delete recs[name];
      }
      if (apply && Object.keys(recs).length === 0) delete map[key];
    }
    if (apply && forgot.length > 0) writeResourceMap(ctx.store.dir, map);
    return { forgot, kept };
  });
  for (const line of [...forgot, ...kept]) console.log(line);
  const n = forgot.length;
  const s = n === 1 ? "" : "s";
  console.log(!apply ? `dry run: ${n} refused record${s} would be forgotten; nothing was changed` : n > 0 ? `forgot ${n} refused record${s}; nothing was dropped` : "no refused record forgotten; nothing was changed");
  if (kept.length > 0) throw new WtsError(`kept ${kept.length} refused record${kept.length === 1 ? "" : "s"} of a live worktree whose resource is not confirmed gone (listed above)`, 2);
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
