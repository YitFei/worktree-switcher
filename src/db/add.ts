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
  // Never a fragment of the value: it holds a password. Only the variable's name is shown.
  if (fromVar && type && facts.fromValue !== undefined && !source) {
    notes.push(`could not read the server and database from ${fromVar} (accepted: a URI, or Key=Value pairs separated by ;); pass --name, and --docker if the server runs in a container`);
  }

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

/** A host name or IP address: nothing a password could hide in (no spaces, @, /, :, ;, = ...). */
const HOST = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|\[?[0-9A-Fa-f:.]+\]?|\.|\(local\))$/;
/** A database name as the proposal may use it (folded into `name`). */
const DATABASE = /^[A-Za-z0-9_$.-]+$/;

export interface Source {
  host: string;
  port: number;
  database: string;
}

/**
 * Server, port and database of a connection string, for the proposal only (a name and a container).
 * The value holds a password, so only these three fields are taken, and only when the parse is
 * unambiguous and each field passes a strict pattern; otherwise undefined, and the caller shows no
 * part of the value. Accepted forms are design section 9's: a URI, or Key=Value pairs separated
 * by ; (values may be quoted with " or ', doubled inside). libpq's space-separated form is not one.
 */
export function sourceOf(type: DbType, conn: string): Source | undefined {
  const defPort = DEFAULT_DOCKER_PORT[type];
  const text = conn.trim();
  const checked = (host: string, port: number, database: string): Source | undefined =>
    HOST.test(host) && Number.isInteger(port) && port >= 1 && port <= 65535 && DATABASE.test(database) ? { host: host.replace(/^\[|\]$/g, ""), port, database } : undefined;

  const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(text)?.[1];
  if (scheme) {
    // A password with an unencoded / ? # or @ moves where the host seems to start. The host is
    // only trusted when parsing the whole string and parsing only what follows its last @ (which no
    // password can reach) agree on host, port and path.
    const at = text.lastIndexOf("@");
    try {
      const whole = new URL(text);
      const tail = at < 0 ? whole : new URL(scheme + text.slice(at + 1));
      if (whole.host !== tail.host || whole.pathname !== tail.pathname || whole.hash !== "") return undefined;
      if (at >= 0 && whole.username === "" && whole.password === "") return undefined;
      return checked(tail.hostname, tail.port ? Number(tail.port) : defPort, decodeURIComponent(tail.pathname.replace(/^\//, "")));
    } catch {
      return undefined;
    }
  }

  const kv = keyValues(text);
  if (!kv) return undefined;
  const one = (...keys: string[]): string | undefined | null => {
    const hits = keys.filter((k) => kv.has(k));
    return hits.length > 1 ? null : hits.length === 1 ? kv.get(hits[0]) : undefined;
  };
  const server = one("host", "server", "data source", "address", "addr", "network address");
  const database = one("database", "initial catalog");
  const portText = one("port");
  if (!server || !database || portText === null) return undefined;
  // mssql: "host,port" or "host\instance"; a "tcp:" prefix is allowed.
  const m = /^(?:tcp:)?([^,\\]+)(?:\\[A-Za-z0-9_$-]+)?(?:,(\d+))?$/i.exec(server);
  if (!m) return undefined;
  const port = m[2] ?? portText;
  if (port !== undefined && !/^\d+$/.test(port)) return undefined;
  return checked(m[1].trim(), port === undefined ? defPort : Number(port), database);
}

/** Key=Value;... with quoted values; null when it is not that form or a key appears twice. */
function keyValues(text: string): Map<string, string> | null {
  const kv = new Map<string, string>();
  let i = 0;
  while (i < text.length) {
    const eq = text.indexOf("=", i);
    if (eq < 0) return text.slice(i).trim() === "" ? kv : null;
    const key = text.slice(i, eq).trim().toLowerCase();
    if (key === "" || key.includes(";")) return null;
    let j = eq + 1;
    while (text[j] === " ") j++;
    let value = "";
    const q = text[j];
    if (q === '"' || q === "'") {
      for (j++; ; j++) {
        if (j >= text.length) return null; // unclosed quote
        if (text[j] === q && text[j + 1] === q) {
          value += q;
          j++;
        } else if (text[j] === q) {
          j++;
          break;
        } else value += text[j];
      }
      while (text[j] === " ") j++;
      if (j < text.length && text[j] !== ";") return null;
    } else {
      const end = text.indexOf(";", j);
      value = (end < 0 ? text.slice(j) : text.slice(j, end)).trim();
      j = end < 0 ? text.length : end;
    }
    if (kv.has(key)) return null;
    kv.set(key, value);
    i = j + 1;
  }
  return kv;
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
