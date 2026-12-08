// `wts init` / MCP `wts_init`: detect a repo's dev servers and propose a wts.json for the mode
// the user chose. Only git-tracked files are read, so untracked copies and node_modules are ignored.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, parseConfig, type Mode } from "./config.js";
import { addDatabase, listContainers, type DbFacts, type DbOptions } from "./db/add.js";
import { WtsError } from "./errors.js";
import { commonDir, worktreeRoot } from "./git.js";
import { rememberRepo } from "./repos.js";

export interface Detected {
  name: string;
  framework: "vite" | "next" | "cra" | "node" | "dotnet";
  /** Folder relative to the worktree root ("." for the root). */
  dir: string;
  /** The app's usual port, null when it could not be found. */
  port: number | null;
  /** Start command for run mode. */
  runCmd: string;
  /** How to start it yourself in proxy mode. */
  proxyHint: string;
  /** File the port came from. */
  source: string;
}

export interface InitProposal {
  mode: Mode;
  root: string;
  file: string;
  exists: boolean;
  services: Detected[];
  config: Record<string, unknown> | null;
  json: string;
  notes: string[];
  /** The resource key the database step added; absent when there was no database step. */
  database?: string;
}

export interface InitOptions {
  /** run or proxy; required unless the database step adds to an existing wts.json (7l). */
  mode?: string;
  /** The database step (8a); see dbOptions in db/add.ts. */
  db?: DbOptions;
  /** With db: replace that resource and env entry (never the whole file). */
  overwrite?: boolean;
  /** For tests: what the database step would otherwise read from this machine. */
  facts?: DbFacts;
}

export const MODE_REQUIRED = "--mode run or --mode proxy is required (your choice: see README)";
export const SETUP_HINT = "next, once per machine: wts db setup";

function trackedFiles(root: string): string[] {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  } catch {
    throw new WtsError(`not a git worktree: ${root}`);
  }
}

function readText(root: string, rel: string): string | null {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
}

const dirOf = (rel: string) => path.posix.dirname(rel.replace(/\\/g, "/"));

export function detect(root: string, files = trackedFiles(root)): { services: Detected[]; notes: string[] } {
  const found: Omit<Detected, "name">[] = [];
  const notes: string[] = [];

  for (const rel of files.filter((f) => path.posix.basename(f) === "package.json" && !f.includes("node_modules/"))) {
    let scripts: Record<string, string>;
    try {
      scripts = (JSON.parse(readText(root, rel) ?? "") as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      continue;
    }
    const script = scripts.dev ? "dev" : scripts.start ? "start" : null;
    if (!script) continue;
    const dir = dirOf(rel);
    const body = scripts[script];
    const flagPort = /(?:--port|-p)[\s=]+(\d+)/.exec(body)?.[1];
    if (/\bvite\b/.test(body)) {
      const cfg = files.find((f) => dirOf(f) === dir && /^vite\.config\.(ts|js|mjs|mts|cjs)$/.test(path.posix.basename(f)));
      const text = cfg ? readText(root, cfg) ?? "" : "";
      const cfgPort = /server\s*:\s*\{[\s\S]*?\bport\s*:\s*(\d+)/.exec(text)?.[1];
      const apiPort = /target\s*:\s*['"`]https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(text)?.[1];
      if (apiPort) notes.push(`${cfg} proxies the API to localhost:${apiPort}; keep that the API's fixed port.`);
      found.push({
        framework: "vite",
        dir,
        port: Number(flagPort ?? cfgPort ?? 5173),
        runCmd: `npm run ${script} -- --strictPort`,
        proxyHint: `npm run ${script} (no --strictPort: Vite moves to the next free port, inside the range)`,
        source: flagPort ? rel : cfgPort ? cfg! : `${rel} (Vite default)`,
      });
    } else if (/\bnext\s+dev\b/.test(body) || /react-scripts\s+start/.test(body)) {
      const next = /\bnext\s+dev\b/.test(body);
      found.push({
        framework: next ? "next" : "cra",
        dir,
        port: Number(flagPort ?? 3000),
        runCmd: `npm run ${script}`,
        proxyHint: next ? `npm run ${script} -- -p <a port in the range>` : `set PORT=<a port in the range>&& npm run ${script}`,
        source: flagPort ? rel : `${rel} (${next ? "Next.js" : "Create React App"} default)`,
      });
    } else {
      found.push({
        framework: "node",
        dir,
        port: flagPort ? Number(flagPort) : null,
        runCmd: `npm run ${script}`,
        proxyHint: `npm run ${script} on a port in the range`,
        source: rel,
      });
    }
  }

  for (const rel of files.filter((f) => /(^|\/)Properties\/launchSettings\.json$/.test(f))) {
    let profiles: Record<string, { commandName?: string; applicationUrl?: string }>;
    try {
      profiles = (JSON.parse(readText(root, rel) ?? "") as { profiles?: typeof profiles }).profiles ?? {};
    } catch {
      notes.push(`could not parse ${rel}`);
      continue;
    }
    const hit = Object.entries(profiles).find(([, p]) => p.commandName === "Project" && /http:\/\/(localhost|127\.0\.0\.1):\d+/.test(p.applicationUrl ?? ""));
    if (!hit) continue;
    const [profile, p] = hit;
    found.push({
      framework: "dotnet",
      dir: dirOf(dirOf(rel)),
      port: Number(/http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(p.applicationUrl!)![1]),
      runCmd: `dotnet run --launch-profile ${profile}`,
      proxyHint: `dotnet run --urls http://localhost:<a port in the range>`,
      source: `${rel} (profile "${profile}")`,
    });
  }

  // Names: the top folder (frontend, backend, …), else web / api; made unique with the project folder.
  const services: Detected[] = [];
  for (const f of found) {
    const top = f.dir === "." ? (f.framework === "dotnet" ? "api" : "web") : f.dir.split("/")[0].toLowerCase();
    let name = top;
    if (services.some((s) => s.name === name)) name = `${top}-${path.posix.basename(f.dir).toLowerCase()}`;
    services.push({ name, ...f });
  }
  for (const s of services.filter((x) => x.port === null)) notes.push(`no port found for ${s.name} (${s.dir}); add it by hand.`);
  return { services, notes };
}

/** The framework of the service that lives in `dir` (for start hints), if it can be detected. */
export function frameworkFor(root: string, dir: string): Detected["framework"] | undefined {
  try {
    const norm = dir.split(path.sep).join("/").replace(/\/$/, "") || ".";
    return detect(root).services.find((s) => s.dir === norm)?.framework;
  } catch {
    return undefined;
  }
}

export function buildConfig(mode: Mode, services: Detected[]): Record<string, unknown> | null {
  const usable = services.filter((s) => s.port !== null);
  if (usable.length === 0) return null;
  const out: Record<string, Record<string, unknown>> = {};
  const ranges: [number, number][] = [];
  const fixed = usable.map((s) => s.port!);
  for (const s of usable) {
    if (mode === "run") {
      out[s.name] = { dir: s.dir, port: s.port, cmd: s.runCmd };
      continue;
    }
    let from = s.port! + 1;
    const clash = (a: number) => ranges.some(([f, t]) => a <= t && f <= a + 25) || fixed.some((p) => p >= a && p <= a + 25);
    while (clash(from)) from += 100;
    ranges.push([from, from + 25]);
    out[s.name] = { dir: s.dir, port: s.port, targets: `${from}-${from + 25}` };
  }
  const config: Record<string, unknown> = mode === "proxy" ? { mode: "proxy", services: out } : { readyTimeoutSec: usable.some((s) => s.framework === "dotnet") ? 180 : 60, services: out };
  parseConfig(JSON.stringify(config), CONFIG_FILE); // throws if we built something invalid
  return config;
}

/** Keys whose entries get one line each, like the hand-written examples. */
const BLOCKS = new Set(["resources", "services"]);

/** JSON with one line per service and per resource, like the hand-written examples. Key order is kept. */
export function formatConfig(config: Record<string, unknown>): string {
  const inline = (x: unknown): string =>
    typeof x === "object" && x !== null && !Array.isArray(x)
      ? `{ ${Object.entries(x).map(([k, v]) => `${JSON.stringify(k)}: ${inline(v)}`).join(", ")} }`
      : JSON.stringify(x);
  const entries = Object.entries(config);
  const lines = entries.flatMap(([k, v], i) => {
    const comma = i < entries.length - 1 ? "," : "";
    if (!BLOCKS.has(k) || typeof v !== "object" || v === null) return [`  ${JSON.stringify(k)}: ${JSON.stringify(v)}${comma}`];
    const inner = Object.entries(v as Record<string, unknown>).map(([n, x], j, all) => `    ${JSON.stringify(n)}: ${inline(x)}${j < all.length - 1 ? "," : ""}`);
    return [`  ${JSON.stringify(k)}: {`, ...inner, `  }${comma}`];
  });
  return ["{", ...lines, "}", ""].join("\n");
}

/**
 * `wts init` and `wts db add` (one function, design 8a/8c). Without db: today's init, detect and
 * propose. With db and no wts.json: the same detection, then the database step on that candidate.
 * With db and a wts.json: the database step on the file; its mode and services stay.
 */
export function proposeInit(cwd: string, opts: Mode | InitOptions): InitProposal {
  const { mode, db, overwrite = false, facts } = typeof opts === "string" ? { mode: opts } : opts;
  const root = worktreeRoot(cwd);
  const file = path.join(root, CONFIG_FILE);
  const exists = fs.existsSync(file);
  if (db && exists) {
    const text = fs.readFileSync(file, "utf8");
    const current = parseConfig(text, file); // the file as it is must load, as at load time
    const notes = mode === undefined ? [] : [`${CONFIG_FILE} exists: it keeps its mode and services (--mode ignored)`];
    return withDatabase({ mode: current.mode, root, file, exists, services: [], notes }, JSON.parse(text), db, facts, { overwrite, detected: false });
  }
  if (mode !== "run" && mode !== "proxy") throw new WtsError(MODE_REQUIRED, 2);
  const { services, notes } = detect(root);
  const config = buildConfig(mode, services);
  if (!config) {
    if (db) throw new WtsError("nothing to write: no dev servers detected", 2);
    notes.push("no dev servers detected (looked for package.json dev/start scripts and .NET launchSettings.json); write wts.json by hand.");
  }
  if (mode === "proxy") {
    for (const s of services.filter((x) => x.port !== null)) notes.push(`proxy mode, ${s.name}: start it yourself in ${s.dir} with: ${s.proxyHint}`);
    notes.push("then run `wts watch` (or `wts proxy`) once; it holds the fixed ports and forwards them to the selected worktree.");
  }
  const base = { mode: mode as Mode, root, file, exists, services, notes };
  if (db) return withDatabase(base, config!, db, facts, { overwrite, detected: true });
  return { ...base, config, json: config ? formatConfig(config) : "" };
}

function withDatabase(
  base: Omit<InitProposal, "config" | "json">,
  candidate: Record<string, unknown>,
  db: DbOptions,
  facts: DbFacts | undefined,
  ctx: { overwrite: boolean; detected: boolean },
): InitProposal {
  const fromVar = /^env:(.+)$/.exec(db.from ?? "")?.[1];
  const known: DbFacts = facts ?? { fromValue: fromVar ? process.env[fromVar] : undefined };
  if (!facts && known.fromValue !== undefined && db.docker === undefined) known.containers = listContainers();
  const added = addDatabase(candidate, db, known, ctx);
  parseConfig(JSON.stringify(added.config), CONFIG_FILE); // every load-time error, word for word
  return { ...base, notes: [...base.notes, ...added.notes], config: added.config, json: formatConfig(added.config), database: db.resource };
}

export function writeInit(p: InitProposal, opts: { overwrite: boolean }): void {
  if (!p.config) throw new WtsError("nothing to write: no dev servers detected", 2);
  // The database step built its candidate from the file itself, so it writes without --overwrite.
  if (p.exists && !p.database && !opts.overwrite) throw new WtsError(`${p.file} already exists; pass overwrite to replace it`, 2);
  fs.writeFileSync(p.file, p.json);
  rememberRepo(commonDir(p.root), p.root);
}
