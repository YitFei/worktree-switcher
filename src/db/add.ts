// The database step of `wts init --db` / `wts db add` / MCP `wts_init` (design 8a, 8c): add a typed
// resource and a service's env entry to a candidate wts.json. `addDatabase` is pure: the caller
// (proposeInit) reads the environment and lists the containers, and validates the result with
// parseConfig, so every load-time error comes out exactly as it does at load time.
import { execFileSync } from "node:child_process";
import { DB_TYPES, DEFAULT_DOCKER_PORT, type DbType } from "../config.js";
import { WtsError } from "../errors.js";

/** The database flags as the CLI and MCP receive them (strings from the CLI, numbers from MCP). */
export interface DbFields {
  db?: string;
  resource?: string;
  from?: string;
  name?: string;
  admin?: string;
  docker?: string;
  dockerPort?: string | number;
  allowHosts?: string[];
  guard?: string;
  timeoutSec?: string | number;
  service?: string;
  env?: string[];
}

export interface DbOptions {
  /** postgres, mssql or mysql; anything else is left to parseConfig's own error. */
  type: string;
  /** The resource key in wts.json. */
  resource: string;
  from?: string;
  name?: string;
  admin?: string;
  /** A container name, or "none" for host mode; absent: detect one (7g). */
  docker?: string;
  dockerPort?: unknown;
  allowHosts?: string[];
  guard?: string;
  timeoutSec?: unknown;
  service?: string;
  /** `VAR` or `VAR=key`; key defaults to url. */
  env: string[];
}

/** The CLI name of each database flag, for "--from needs --db". */
const FLAG: Record<Exclude<keyof DbFields, "db">, string> = {
  resource: "--resource",
  from: "--from",
  name: "--name",
  admin: "--admin",
  docker: "--docker",
  dockerPort: "--docker-port",
  allowHosts: "--allow-host",
  guard: "--guard",
  timeoutSec: "--timeout",
  service: "--service",
  env: "--env",
};

/** A number given as text becomes a number; anything else stays as given, so parseConfig names it. */
const num = (v: string | number | undefined): unknown => (typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v);

/** Map the flags (CLI or MCP) to the database step's options. One mapping, so both callers refuse alike. */
export function dbOptions(f: DbFields): DbOptions | undefined {
  if (f.db === undefined) {
    const given = (Object.keys(FLAG) as (keyof typeof FLAG)[]).find((k) => f[k] !== undefined && !(Array.isArray(f[k]) && (f[k] as unknown[]).length === 0));
    if (given) throw new WtsError(`${FLAG[given]} needs --db`, 2);
    return undefined;
  }
  if (f.from === undefined) throw new WtsError("--from env:NAME is required (the source database's connection string, read from the environment)", 2);
  if (f.env?.length && f.service === undefined) throw new WtsError("--env needs --service", 2);
  if (f.service !== undefined && !f.env?.length) throw new WtsError("--service needs --env VAR (e.g. --env DATABASE_URL)", 2);
  return {
    type: f.db,
    resource: f.resource ?? "db",
    from: f.from,
    name: f.name,
    admin: f.admin,
    docker: f.docker,
    dockerPort: num(f.dockerPort),
    allowHosts: f.allowHosts?.length ? f.allowHosts : undefined,
    guard: f.guard,
    timeoutSec: num(f.timeoutSec),
    service: f.service,
    env: f.env ?? [],
  };
}

/** A running container as `docker ps` lists it. */
export interface Container {
  name: string;
  image: string;
  /** e.g. "0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp" */
  ports: string;
}

/** What the step may read from this machine; it never stores either. */
export interface DbFacts {
  /** The value of the --from variable, when it is set. */
  fromValue?: string;
  /** Running local containers (only asked for when --docker is not given). */
  containers?: Container[];
}

export interface AddContext {
  /** --overwrite: replace this resource and this env entry. */
  overwrite: boolean;
  /** The candidate's services were detected now (no wts.json yet), not read from the file. */
  detected: boolean;
}

/** Add the database to a candidate config. Returns a new config and the notes to show. */
export function addDatabase(candidate: Record<string, unknown>, db: DbOptions, facts: DbFacts, ctx: AddContext): { config: Record<string, unknown>; notes: string[] } {
  const config = structuredClone(candidate);
  const notes: string[] = [];
  const key = db.resource;
  const fromVar = /^env:(.+)$/.exec(db.from ?? "")?.[1];
  const type = (DB_TYPES as readonly string[]).includes(db.type) ? (db.type as DbType) : undefined;

  const resources = isObject(config.resources) ? config.resources : undefined;
  if (resources && resources[key] !== undefined && !ctx.overwrite) throw new WtsError(`resources.${key} already exists (--overwrite replaces it)`, 2);

  const source = type && facts.fromValue ? sourceOf(type, facts.fromValue) : undefined;
  if (fromVar && facts.fromValue === undefined) notes.push(`set ${fromVar} before the first start`);

  const res: Record<string, unknown> = { type: db.type, from: db.from };
  const name = db.name ?? (source?.database ? `${fold(source.database)}_{worktree}` : undefined);
  if (name !== undefined) res.name = name;
  res.admin = db.admin ?? `env:WTS_${key.toUpperCase()}_URL`;

  let docker = db.docker;
  let dockerPort = db.dockerPort;
  if (docker === "none") docker = undefined;
  else if (docker === undefined && type && source) {
    const found = findContainer(type, source, facts.containers ?? []);
    if (found.length === 1) {
      const [c] = found;
      docker = c.name;
      if (dockerPort === undefined && c.innerPort !== DEFAULT_DOCKER_PORT[type]) dockerPort = c.innerPort;
      notes.push(`found container ${c.name} publishing ${source.host}:${source.port} (${c.image}): docker mode, nothing to install`);
    } else if (found.length > 1) {
      notes.push(`several containers publish ${source.host}:${source.port} (${found.map((c) => c.name).join(", ")}): host mode; pass --docker NAME to pick one`);
    } else {
      notes.push(`no running container publishes ${source.host}:${source.port}: host mode (needs ${TOOLS[type]} on PATH)`);
    }
  }
  if (docker !== undefined) res.docker = docker;
  if (dockerPort !== undefined) res.dockerPort = dockerPort;
  if (db.allowHosts !== undefined) res.allowHosts = db.allowHosts;
  if (db.guard !== undefined) res.guard = db.guard;
  if (db.timeoutSec !== undefined) res.timeoutSec = db.timeoutSec;

  // Resources go before services when the file has none yet (as in the README examples).
  const next: Record<string, unknown> = {};
  if (!resources) {
    for (const [k, v] of Object.entries(config)) {
      if (k === "services") next.resources = { [key]: res };
      next[k] = v;
    }
    if (!next.resources) next.resources = { [key]: res };
  } else {
    Object.assign(next, config);
    next.resources = { ...resources, [key]: res };
  }

  if (db.service !== undefined) {
    const services = (isObject(next.services) ? next.services : {}) as Record<string, Record<string, unknown>>;
    const svc = services[db.service];
    if (!isObject(svc)) {
      throw new WtsError(`unknown service "${db.service}"; ${ctx.detected ? "detected" : "wts.json has"} ${Object.keys(services).join(", ")}`, 2);
    }
    const env = isObject(svc.env) ? { ...svc.env } : {};
    for (const spec of db.env) {
      const [variable, valueKey = "url"] = spec.split("=", 2);
      if (env[variable] !== undefined && !ctx.overwrite) throw new WtsError(`services.${db.service}.env.${variable} already exists (--overwrite replaces it)`, 2);
      env[variable] = `{${key}.${valueKey}}`;
    }
    next.services = { ...services, [db.service]: { ...svc, env } };
  }
  return { config: next, notes };
}

const TOOLS: Record<DbType, string> = { postgres: "pg_dump, pg_restore and psql", mssql: "sqlcmd", mysql: "mysqldump and mysql" };

/** Database names are folded: lower case, anything outside a-z 0-9 _ becomes _ (design section 8). */
export function fold(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

/** Server, port and database of a connection string (URI or key=value). Only what the proposal needs. */
export function sourceOf(type: DbType, conn: string): { host: string; port: number; database: string } | undefined {
  const defPort = DEFAULT_DOCKER_PORT[type];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(conn.trim())) {
    try {
      const u = new URL(conn.trim());
      return { host: u.hostname.replace(/^\[|\]$/g, ""), port: u.port ? Number(u.port) : defPort, database: decodeURIComponent(u.pathname.replace(/^\//, "")) };
    } catch {
      return undefined;
    }
  }
  const kv = new Map<string, string>();
  for (const part of conn.split(";")) {
    const at = part.indexOf("=");
    if (at > 0) kv.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  const server = kv.get("host") ?? kv.get("server") ?? kv.get("data source") ?? kv.get("address");
  if (server === undefined) return undefined;
  // mssql: "host,port" or "host\instance"; "tcp:" prefix allowed.
  const m = /^(?:tcp:)?([^,\\]+)(?:\\[^,]*)?(?:,(\d+))?$/i.exec(server);
  const host = m ? m[1].trim() : server;
  const port = Number(m?.[2] ?? kv.get("port") ?? defPort);
  const database = kv.get("database") ?? kv.get("initial catalog") ?? "";
  return { host, port, database };
}

const IMAGE: Record<DbType, RegExp> = { postgres: /postgres|postgis|timescale/i, mssql: /mssql|sql-server|sqlserver|azure-sql-edge/i, mysql: /mysql|mariadb/i };
const LOCAL = new Set(["localhost", "127.0.0.1", "::1", ".", "(local)"]);

/** Running containers whose image matches the type and that publish the source's port on this machine (7g). */
export function findContainer(type: DbType, source: { host: string; port: number }, containers: Container[]): (Container & { innerPort: number })[] {
  if (!LOCAL.has(source.host.toLowerCase())) return [];
  const out: (Container & { innerPort: number })[] = [];
  for (const c of containers) {
    if (!IMAGE[type].test(c.image)) continue;
    for (const m of c.ports.matchAll(/(?:^|,)\s*(?:[^,]*:)?(\d+)->(\d+)\/tcp/g)) {
      if (Number(m[1]) === source.port) {
        out.push({ ...c, innerPort: Number(m[2]) });
        break;
      }
    }
  }
  return out;
}

/** Running containers on the local Docker; none when Docker is missing or not running. */
export function listContainers(): Container[] {
  try {
    const out = execFileSync("docker", ["ps", "--format", "{{.Names}}\t{{.Image}}\t{{.Ports}}"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [name = "", image = "", ports = ""] = line.split("\t");
        return { name, image, ports };
      });
  } catch {
    return [];
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
