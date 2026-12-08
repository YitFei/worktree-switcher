// Per-worktree resources (a database, a folder, a queue): what wts remembers about them and the
// contract of their `create` command. wts only decides WHEN `create` and `drop` run; the project's
// own commands do the work. Pure apart from reading and writing resources.json.
//
// Contract: `create` exits 0 when the resource exists. Every line it prints to stdout of the form
// NAME=value (NAME: letters, digits, _) is a value of the resource, usable in templates as
// {<resource>.NAME}; other lines are just output. A non-zero exit means "not created".
import fs from "node:fs";
import path from "node:path";
import type { Config, DbType, ResourceKind } from "./config.js";
import { ENV_NAME, parseTemplate } from "./env.js";
import { WtsError } from "./errors.js";
import { normPath } from "./owner.js";

export interface ResourceRecord {
  /** Which driver made it (resource-driver.ts). Absent: "command", as in files written before typed resources. */
  kind?: ResourceKind;
  /**
   * Where a typed resource's create or drop stands (write-ahead: recorded before the server is
   * touched). Absent: "ready". Command records never set it.
   */
  phase?: "creating" | "ready" | "refused";
  /** The values `create` printed (NAME=value lines). Typed resources keep no secret here. */
  values: Record<string, string>;
  /** Command records: the resource's `dir` and `drop` template when it was created, used when wts.json no longer has it. */
  dir?: string;
  drop?: string;
  /** Database records: what was created, where, and from what. No password and no url. */
  db?: DatabaseRecord;
  createdAt: string;
  /** Set when `wts remove` asked for a drop and it failed: `wts prune` retries it. */
  removing?: string;
  dropError?: string;
}

/** A database copy as created: the drop takes its target from here, never from the template. */
export interface DatabaseRecord {
  type: DbType;
  host: string;
  port: number;
  docker?: string;
  dockerPort?: number;
  /** Docker mode: the engine (`docker info` ID) and container (full ID) the copy was made in; every later use must find the same (review B5/B8). */
  dockerEngineId?: string;
  dockerContainerId?: string;
  /** The copy. */
  database: string;
  /** The database it was copied from. */
  source: string;
  /** Names of the environment variables (not their values) of `from` and `admin`. */
  fromEnv: string;
  adminEnv: string;
}

/** worktree path → resource → record, in the order the resources were created. */
export type ResourceMap = Record<string, Record<string, ResourceRecord>>;

export function resourcesFile(storeDir: string): string {
  return path.join(storeDir, "resources.json");
}

/**
 * Missing file: no resources yet. A file that is not valid JSON is never read as empty: the next
 * write would forget every other worktree's resources, so wts stops and leaves the file as it is.
 */
export function readResourceMap(storeDir: string): ResourceMap {
  const file = resourcesFile(storeDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new WtsError(`cannot read ${file}: ${(e as Error).message}`);
  }
  let map: unknown;
  try {
    map = JSON.parse(text);
  } catch (e) {
    throw corrupt(file, (e as Error).message);
  }
  if (typeof map !== "object" || map === null || Array.isArray(map)) throw corrupt(file, "not a JSON object");
  return map as ResourceMap;
}

function corrupt(file: string, why: string): WtsError {
  return new WtsError(
    `${file} is damaged (${why}). wts left it as it is: it lists the resources of every worktree, and ` +
      "reading it as empty would forget them. Repair or restore it, then run the command again; " +
      "delete it only when no worktree has a resource to keep (wts will then not drop them).",
  );
}

/** Written to a temporary file and renamed over the old one, so a crash never leaves half a file. */
export function writeResourceMap(storeDir: string, map: ResourceMap): void {
  const clean = Object.fromEntries(Object.entries(map).filter(([, recs]) => Object.keys(recs).length > 0));
  const file = resourcesFile(storeDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n");
  fs.renameSync(tmp, file);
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

/**
 * The keys of `resource` that wts.json uses: `{<resource>.<key>}` in a service's env or in the
 * resource's own drop. A create that exits 0 without printing one of them did not really succeed.
 */
export function neededKeys(config: Pick<Config, "services" | "resources">, resource: string): string[] {
  const res = config.resources[resource];
  const templates = [res?.type === undefined ? (res?.drop ?? "") : "", ...Object.values(config.services).flatMap((s) => Object.values(s.env ?? {}))];
  const keys = new Set<string>();
  for (const t of templates) {
    for (const part of parseTemplate(t)) {
      if (typeof part === "string") continue;
      const dot = part.token.lastIndexOf(".");
      if (dot > 0 && part.token.slice(0, dot) === resource) keys.add(part.token.slice(dot + 1));
    }
  }
  return [...keys];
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
 * A record that waits for `wts prune` even though its worktree lives: a drop that failed
 * (`removing`), a drop a guard refused (phase `refused`: listed, never dropped), or a create that
 * never finished (phase `creating`; under the resource lock no create runs, so it is left by a wts
 * that died and counts as removing).
 */
export function pendingDrop(rec: ResourceRecord): boolean {
  return Boolean(rec.removing) || rec.phase === "refused" || rec.phase === "creating";
}

/**
 * What `wts prune` must drop: every resource of a worktree that no longer exists, and every
 * resource of a live worktree that waits for it (`pendingDrop`).
 */
export function pruneTargets(map: ResourceMap, worktrees: string[]): PruneTarget[] {
  const alive = new Set(worktrees.map(normPath));
  const out: PruneTarget[] = [];
  for (const [worktree, recs] of Object.entries(map)) {
    const vanished = !alive.has(normPath(worktree));
    const resources = Object.entries(recs)
      .filter(([, r]) => vanished || pendingDrop(r))
      .map(([name]) => name);
    if (resources.length > 0) out.push({ worktree, resources, vanished });
  }
  return out;
}
