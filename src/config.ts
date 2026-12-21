import fs from "node:fs";
import path from "node:path";
import { WtsError } from "./errors.js";
import { checkTemplate, ENV_NAME, parseTemplate, type Part } from "./env.js";

export const CONFIG_FILE = "wts.json";

/**
 * run: wts starts and stops each worktree's servers on the fixed ports (`cmd` required).
 * proxy: you start each worktree's servers yourself on a port in `targets`; wts forwards the
 * fixed `port` to the selected worktree.
 */
export type Mode = "run" | "proxy";

export interface PortRange {
  from: number;
  to: number;
}

export interface ServiceConfig {
  /** Working directory, relative to the worktree root. */
  dir: string;
  /** The fixed port: the server's port in run mode, the proxy's port in proxy mode. */
  port: number;
  /** Start command (run mode). Empty in proxy mode. */
  cmd: string;
  /** Proxy mode: where each worktree runs this service. */
  targets?: PortRange;
  /** Environment variables for the service; values are templates (see env.ts). */
  env?: Record<string, string>;
  /**
   * Run mode: commands that exit on their own (e.g. an app's migrate run), written exactly as they
   * follow `wts env <service> --`. The agent hook lets these through; default none.
   */
  oneShot?: string[];
}

/**
 * Something a worktree needs of its own (a database, a folder, a queue), created once per worktree
 * before its services first start and dropped when the worktree is removed or pruned. Without
 * `type` the project's own commands do the work; with `type` a built-in driver does (see
 * resource-driver.ts). `kindOf` tells them apart.
 */
export type ResourceConfig = CommandResourceConfig | DatabaseResourceConfig;

/** The project's own commands: `create` runs once per worktree, `drop` on remove and prune. */
export interface CommandResourceConfig {
  type?: undefined;
  /** Working directory of both commands, relative to the worktree root. */
  dir: string;
  /** Template; may use {worktree}. Its stdout lines NAME=value become {<resource>.NAME} (see resources.ts). */
  create: string;
  /** Template; may use {worktree} and this resource's own values, e.g. {db.url}. */
  drop: string;
  /** How long `create` or `drop` may run before wts stops it. */
  timeoutSec: number;
}

export const DB_TYPES = ["postgres", "mssql", "mysql"] as const;
export type DbType = (typeof DB_TYPES)[number];

/** The server's port inside the container when `dockerPort` is not given. */
export const DEFAULT_DOCKER_PORT: Record<DbType, number> = { postgres: 5432, mssql: 1433, mysql: 3306 };

/** The values a database resource gives templates: {<resource>.name}, ... (the url is computed when rendered). */
export const DB_VALUE_KEYS = ["name", "host", "port", "user", "url", "dotnet"] as const;

/** A database per worktree: a snapshot of the `from` database, made by wts with the database's own tools. */
export interface DatabaseResourceConfig {
  type: DbType;
  /** "env:NAME": the source (dev) connection string, read from the environment at run time. */
  from: string;
  /** Name of the new database; contains {worktree} (folded to a-z, 0-9 and _). */
  name: string;
  /** "env:NAME": the connection that reads the source and creates, owns and drops the copies. Default: `from`. */
  admin: string;
  /** Container name: the tools run inside it (docker exec). Absent: host mode. */
  docker?: string;
  /** The server's port inside the container. */
  dockerPort: number;
  /** Server names allowed besides the local ones. */
  allowHosts: string[];
  /** "server": refuse to create while the admin role could drop the source. "wts": wts's own checks only. */
  guard: "server" | "wts";
  /** How long one snapshot (dump and restore) may run. */
  timeoutSec: number;
}

export type ResourceKind = "command" | "database";

export function kindOf(cfg: ResourceConfig): ResourceKind {
  return cfg.type === undefined ? "command" : "database";
}

export interface Config {
  mode: Mode;
  readyTimeoutSec: number;
  services: Record<string, ServiceConfig>;
  /** Per-worktree resources, in the order their `create` runs (`drop` runs in reverse). */
  resources: Record<string, ResourceConfig>;
}

export function loadConfig(worktree: string): Config {
  const file = path.join(worktree, CONFIG_FILE);
  if (!fs.existsSync(file)) {
    throw new WtsError(`no ${CONFIG_FILE} in ${worktree}`);
  }
  return parseConfig(fs.readFileSync(file, "utf8"), file);
}

export function inRange(port: number, r: PortRange): boolean {
  return port >= r.from && port <= r.to;
}

export function parseConfig(text: string, source: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new WtsError(`${source}: invalid JSON (${(e as Error).message})`);
  }
  const fail = (msg: string): never => {
    throw new WtsError(`${source}: ${msg}`);
  };
  if (!isObject(raw)) fail("must be a JSON object");
  const obj = raw as Record<string, unknown>;

  const mode = obj.mode ?? "run";
  if (mode !== "run" && mode !== "proxy") fail(`mode must be "run" or "proxy"`);

  const readyTimeoutSec = obj.readyTimeoutSec ?? 120;
  if (typeof readyTimeoutSec !== "number" || readyTimeoutSec <= 0) fail("readyTimeoutSec must be a positive number");

  if (!isObject(obj.services) || Object.keys(obj.services).length === 0) fail("services must be a non-empty object");
  const services: Record<string, ServiceConfig> = {};
  const ports = new Set<number>();
  const ranges: [string, PortRange][] = [];
  for (const [name, svc] of Object.entries(obj.services as Record<string, unknown>)) {
    if (!isObject(svc)) fail(`services.${name} must be an object`);
    if (name === "self" || name === "worktree") fail(`services.${name}: "${name}" is reserved for templates; rename the service`);
    const { dir = ".", port, cmd = "", targets, env, oneShot } = svc as Record<string, unknown>;
    if (typeof dir !== "string") fail(`services.${name}.dir must be a string`);
    if (!isPort(port)) fail(`services.${name}.port must be an integer 1-65535`);
    if (ports.has(port as number)) fail(`port ${port} is used by more than one service`);
    ports.add(port as number);
    if (typeof cmd !== "string") fail(`services.${name}.cmd must be a string`);

    let range: PortRange | undefined;
    if (mode === "run") {
      if ((cmd as string).trim() === "") fail(`services.${name}.cmd must be a non-empty string`);
    } else {
      range = parseRange(targets) ?? fail(`services.${name}.targets must be a port range like "5174-5199"`);
      if (inRange(port as number, range)) fail(`services.${name}.targets must not contain its port ${port}`);
      for (const [other, r] of ranges) {
        if (range.from <= r.to && r.from <= range.to) fail(`services.${name}.targets overlaps services.${other}.targets`);
      }
      ranges.push([name, range]);
    }
    const envMap = env === undefined ? undefined : parseEnvMap(env) ?? fail(`services.${name}.env must be an object of NAME: "value" strings`);
    if (oneShot !== undefined && (!Array.isArray(oneShot) || oneShot.some((o) => typeof o !== "string" || o.trim() === ""))) {
      fail(`services.${name}.oneShot must be an array of non-empty command strings`);
    }
    services[name] = {
      dir: dir as string,
      port: port as number,
      cmd: cmd as string,
      ...(range ? { targets: range } : {}),
      ...(envMap ? { env: envMap } : {}),
      ...(oneShot ? { oneShot: oneShot as string[] } : {}),
    };
  }
  const resources: Record<string, ResourceConfig> = {};
  if (obj.resources !== undefined && !isObject(obj.resources)) fail("resources must be an object");
  for (const [name, res] of Object.entries((obj.resources ?? {}) as Record<string, unknown>)) {
    const where = `resources.${name}`;
    if (!ENV_NAME.test(name) || name === "self" || name === "worktree") fail(`${where}: a resource name is letters, digits and _ (not "self" or "worktree")`);
    if (services[name]) fail(`${where}: a service has the same name; templates could not tell them apart`);
    if (!isObject(res)) fail(`${where} must be an object with create and drop`);
    const r = res as Record<string, unknown>;
    resources[name] = r.type === undefined ? parseCommandResource(name, r, fail) : parseDatabaseResource(name, r, fail);
  }

  const resourceKeys = Object.fromEntries(Object.entries(resources).filter(([, r]) => kindOf(r) === "database").map(([n]) => [n, DB_VALUE_KEYS]));
  const scope = { services: Object.keys(services), resources: Object.keys(resources), resourceKeys, self: true };
  for (const [name, svc] of Object.entries(services)) {
    for (const [key, template] of Object.entries(svc.env ?? {})) {
      try {
        checkTemplate(template, scope);
      } catch (e) {
        fail(`services.${name}.env.${key}: ${(e as Error).message}`);
      }
    }
  }
  for (const [name, r] of ranges) {
    for (const p of ports) if (inRange(p, r)) fail(`services.${name}.targets contains the fixed port ${p} of another service`);
  }
  return { mode: mode as Mode, readyTimeoutSec: readyTimeoutSec as number, services, resources };
}

type Fail = (msg: string) => never;

function parseCommandResource(name: string, res: Record<string, unknown>, fail: Fail): CommandResourceConfig {
  const where = `resources.${name}`;
  const { dir = ".", create, drop, timeoutSec = 300 } = res;
  if (typeof dir !== "string") fail(`${where}.dir must be a string`);
  if (typeof timeoutSec !== "number" || timeoutSec <= 0) fail(`${where}.timeoutSec must be a positive number`);
  for (const [key, cmd] of [["create", create], ["drop", drop]] as const) {
    if (typeof cmd !== "string" || cmd.trim() === "") fail(`${where}.${key} must be a non-empty command`);
    // create runs before any value exists; drop may use the values create printed.
    const own = { services: [], resources: key === "drop" ? [name] : [], self: false };
    try {
      checkTemplate(cmd as string, own);
    } catch (e) {
      fail(`${where}.${key}: ${(e as Error).message} (${key} may use {worktree}${key === "drop" ? ` and {${name}.<value>}` : ""})`);
    }
  }
  return { dir: dir as string, create: create as string, drop: drop as string, timeoutSec: timeoutSec as number };
}

const ENV_REF = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

function parseDatabaseResource(name: string, res: Record<string, unknown>, fail: Fail): DatabaseResourceConfig {
  const where = `resources.${name}`;
  const { type, from, admin = from, docker, dockerPort, allowHosts = [], guard = "server", timeoutSec = 900 } = res;
  if (!(DB_TYPES as readonly unknown[]).includes(type)) fail(`${where}.type must be "postgres", "mssql" or "mysql" (leave it out for a resource with create and drop)`);
  if (res.create !== undefined || res.drop !== undefined || res.dir !== undefined) fail(`${where}: a resource with a type has no create, drop or dir; remove them or remove type`);
  if (typeof from !== "string" || !ENV_REF.test(from)) fail(`${where}.from must be "env:NAME" (a connection string in wts.json would put its password in git)`);
  if (typeof admin !== "string" || !ENV_REF.test(admin)) fail(`${where}.admin must be "env:NAME"`);
  checkDatabaseName(where, res.name, fail);
  if (docker !== undefined && (typeof docker !== "string" || docker.trim() === "")) fail(`${where}.docker must be a container name`);
  const port = dockerPort ?? DEFAULT_DOCKER_PORT[type as DbType];
  if (!isPort(port)) fail(`${where}.dockerPort must be an integer 1-65535`);
  if (!Array.isArray(allowHosts) || allowHosts.some((h) => typeof h !== "string" || h.trim() === "")) fail(`${where}.allowHosts must be an array of host names`);
  if (guard !== "server" && guard !== "wts") fail(`${where}.guard must be "server" or "wts"`);
  if (typeof timeoutSec !== "number" || timeoutSec <= 0) fail(`${where}.timeoutSec must be a positive number`);
  return {
    type: type as DbType,
    from: from as string,
    name: res.name as string,
    admin: admin as string,
    ...(docker !== undefined ? { docker: docker as string } : {}),
    dockerPort: port as number,
    allowHosts: [...(allowHosts as string[])],
    guard: guard as "server" | "wts",
    timeoutSec: timeoutSec as number,
  };
}

/**
 * A database name template: {worktree} is its only token and is required, and the literal text is
 * already what the server keeps (database names are folded to lower case), so the rendered name
 * is predictable from wts.json alone.
 */
function checkDatabaseName(where: string, name: unknown, fail: Fail): void {
  const example = `e.g. "app_{worktree}"`;
  if (typeof name !== "string") fail(`${where}.name must contain {worktree}, ${example}`);
  let parts: Part[];
  try {
    parts = parseTemplate(name as string);
  } catch (e) {
    return fail(`${where}.name: ${(e as Error).message}`);
  }
  const unknown = parts.find((p): p is { token: string } => typeof p !== "string" && p.token !== "worktree");
  if (unknown) fail(`${where}.name: unknown token {${unknown.token}}; use {worktree}`);
  if (!parts.some((p) => typeof p !== "string")) fail(`${where}.name must contain {worktree}, ${example}`);
  if (parts.some((p) => typeof p === "string" && !/^[a-z0-9_]*$/.test(p))) fail(`${where}.name: outside {worktree} only a-z, 0-9 and _ (database names are folded to lower case)`);
}

function parseEnvMap(v: unknown): Record<string, string> | null {
  if (!isObject(v)) return null;
  for (const [k, val] of Object.entries(v)) if (!ENV_NAME.test(k) || typeof val !== "string") return null;
  return { ...(v as Record<string, string>) };
}

function parseRange(v: unknown): PortRange | null {
  if (typeof v !== "string") return null;
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(v);
  if (!m) return null;
  const from = Number(m[1]), to = Number(m[2]);
  return isPort(from) && isPort(to) && from <= to ? { from, to } : null;
}

function isPort(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
