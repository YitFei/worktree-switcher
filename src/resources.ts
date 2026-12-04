// Per-worktree resources (a database, a folder, a queue): what wts remembers about them and the
// contract of their `create` command. wts only decides WHEN `create` and `drop` run; the project's
// own commands do the work. Pure apart from reading and writing resources.json.
//
// Contract: `create` exits 0 when the resource exists. Every line it prints to stdout of the form
// NAME=value (NAME: letters, digits, _) is a value of the resource, usable in templates as
// {<resource>.NAME}; other lines are just output. A non-zero exit means "not created".
import fs from "node:fs";
import path from "node:path";
import { ENV_NAME } from "./env.js";
import { normPath } from "./owner.js";

export interface ResourceRecord {
  /** The values `create` printed (NAME=value lines). */
  values: Record<string, string>;
  /** The resource's `dir` and `drop` template when it was created: used when wts.json no longer has it. */
  dir: string;
  drop: string;
  createdAt: string;
  /** Set when `wts remove` asked for a drop and it failed: `wts prune` retries it. */
  removing?: string;
  dropError?: string;
}

/** worktree path → resource → record, in the order the resources were created. */
export type ResourceMap = Record<string, Record<string, ResourceRecord>>;

export function resourcesFile(storeDir: string): string {
  return path.join(storeDir, "resources.json");
}

export function readResourceMap(storeDir: string): ResourceMap {
  try {
    return JSON.parse(fs.readFileSync(resourcesFile(storeDir), "utf8")) as ResourceMap;
  } catch {
    return {};
  }
}

export function writeResourceMap(storeDir: string, map: ResourceMap): void {
  const clean = Object.fromEntries(Object.entries(map).filter(([, recs]) => Object.keys(recs).length > 0));
  fs.writeFileSync(resourcesFile(storeDir), JSON.stringify(clean, null, 2) + "\n");
}

/** The key under which `worktree` is stored (paths match case- and slash-insensitively). */
export function keyOf(map: ResourceMap, worktree: string): string {
  return Object.keys(map).find((k) => normPath(k) === normPath(worktree)) ?? worktree;
}

/** This worktree's records (empty when none). */
export function recordsOf(map: ResourceMap, worktree: string): Record<string, ResourceRecord> {
  return map[keyOf(map, worktree)] ?? {};
}

/** A stdout line of `create`: a value (NAME=value) or plain output. */
export function parseValueLine(line: string): { name: string; value: string } | null {
  const eq = line.indexOf("=");
  if (eq <= 0) return null;
  const name = line.slice(0, eq).trim();
  return ENV_NAME.test(name) ? { name, value: line.slice(eq + 1).trim() } : null;
}

/** All values in a command's stdout; a name printed twice keeps its last value. */
export function parseValues(stdout: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const v = parseValueLine(line);
    if (v) values[v.name] = v.value;
  }
  return values;
}

export interface PruneTarget {
  worktree: string;
  /** Resource names to drop. */
  resources: string[];
  /** The worktree no longer exists (forget it entirely), or only some drops are pending. */
  vanished: boolean;
}

/**
 * A live worktree, other than `worktree`, that uses the same resource `name`: its record has the
 * same values (when there are any) or the same drop command (`dropOf`). Records are keyed by
 * path, but a project usually names the resource after `{worktree}` (the folder name), so a
 * worktree deleted outside wts and a new one with the same folder name can end up sharing it.
 * Dropping it then would destroy the live worktree's data. Returns that worktree, or null.
 */
export function liveSharer(
  map: ResourceMap,
  worktree: string,
  name: string,
  live: string[],
  dropOf: (worktree: string, rec: ResourceRecord) => string,
): string | null {
  const rec = recordsOf(map, worktree)[name];
  if (!rec) return null;
  const sameValues = (a: Record<string, string>, b: Record<string, string>) =>
    Object.keys(a).length > 0 && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
  const mine = (() => {
    try {
      return dropOf(worktree, rec);
    } catch {
      return null;
    }
  })();
  for (const other of live) {
    if (normPath(other) === normPath(worktree)) continue;
    const theirs = recordsOf(map, other)[name];
    if (!theirs || theirs.removing) continue;
    if (sameValues(rec.values, theirs.values)) return other;
    try {
      if (mine !== null && dropOf(other, theirs) === mine) return other;
    } catch {
      // a drop that cannot be rendered is not the same command
    }
  }
  return null;
}

/**
 * What `wts prune` must drop: every resource of a worktree that no longer exists, and every
 * resource whose drop failed during `wts remove` (marked `removing`).
 */
export function pruneTargets(map: ResourceMap, worktrees: string[]): PruneTarget[] {
  const alive = new Set(worktrees.map(normPath));
  const out: PruneTarget[] = [];
  for (const [worktree, recs] of Object.entries(map)) {
    const vanished = !alive.has(normPath(worktree));
    const resources = Object.entries(recs)
      .filter(([, r]) => vanished || r.removing)
      .map(([name]) => name);
    if (resources.length > 0) out.push({ worktree, resources, vanished });
  }
  return out;
}
