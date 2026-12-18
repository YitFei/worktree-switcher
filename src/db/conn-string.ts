// The one connection-string parser of every database type (design section 9): a URI, or Key=Value
// pairs separated by ; (values may be quoted with " or ', doubled inside). The value holds a
// password, so a field is taken only when the parse is unambiguous and host and database pass a
// strict pattern; otherwise undefined, and callers show no part of the value. Used by the database
// step of init (src/db/add.ts, host/port/database only) and by each dialect (all fields).
import { DEFAULT_DOCKER_PORT, type DbType } from "../config.js";

export interface ParsedConn {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  /** URI or Key=Value: withDatabase keeps the string in its own format. */
  form: "uri" | "kv";
}

/** A host name or IP address: nothing a password could hide in (no spaces, @, /, :, ;, = ...). */
const HOST = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|\[?[0-9A-Fa-f:.]+\]?|\.|\(local\))$/;
/** A database name as wts may use it (folded into `name`, quoted in SQL). */
const DATABASE = /^[A-Za-z0-9_$.-]+$/;

/** A database name wts accepts anywhere: in a connection string, a record, or SQL. */
export function isDatabaseName(name: unknown): name is string {
  return typeof name === "string" && DATABASE.test(name);
}

const SERVER_KEYS = ["host", "server", "data source", "address", "addr", "network address"];
const DATABASE_KEYS = ["database", "initial catalog", "dbname"];
const USER_KEYS = ["username", "user", "user id", "userid", "uid"];
const PASSWORD_KEYS = ["password", "pwd"];

/** Every field of a connection string, or undefined when it cannot be read unambiguously. */
export function parseConnString(type: DbType, conn: string): ParsedConn | undefined {
  const defPort = DEFAULT_DOCKER_PORT[type];
  const text = conn.trim();
  const checked = (host: string, port: number, database: string, user: string, password: string | undefined, form: ParsedConn["form"]): ParsedConn | undefined =>
    HOST.test(host) && Number.isInteger(port) && port >= 1 && port <= 65535 && DATABASE.test(database)
      ? { host: host.replace(/^\[|\]$/g, ""), port, database, user, ...(password !== undefined ? { password } : {}), form }
      : undefined;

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
      const password = whole.password === "" ? undefined : decodeURIComponent(whole.password);
      return checked(tail.hostname, tail.port ? Number(tail.port) : defPort, decodeURIComponent(tail.pathname.replace(/^\//, "")), decodeURIComponent(whole.username), password, "uri");
    } catch {
      return undefined;
    }
  }

  const kv = keyValues(text);
  if (!kv) return undefined;
  const one = (keys: string[]): string | undefined | null => {
    const hits = keys.filter((k) => kv.has(k));
    return hits.length > 1 ? null : hits.length === 1 ? kv.get(hits[0]) : undefined;
  };
  const server = one(SERVER_KEYS);
  const database = one(DATABASE_KEYS);
  const portText = one(["port"]);
  const user = one(USER_KEYS);
  const password = one(PASSWORD_KEYS);
  if (!server || !database || portText === null || user === null || password === null) return undefined;
  // mssql: "host,port" or "host\instance"; a "tcp:" prefix is allowed.
  const m = /^(?:tcp:)?([^,\\]+)(?:\\[A-Za-z0-9_$-]+)?(?:,(\d+))?$/i.exec(server);
  if (!m) return undefined;
  const port = m[2] ?? portText;
  if (port !== undefined && !/^\d+$/.test(port)) return undefined;
  return checked(m[1].trim(), port === undefined ? defPort : Number(port), database, user ?? "", password, "kv");
}

/**
 * `conn` with only the database replaced, in its own format ({db.url}). The caller parsed `conn`
 * first (so it is unambiguous); `database` passed the name checks (a-z 0-9 _).
 */
export function replaceDatabase(conn: string, database: string): string {
  const text = conn.trim();
  const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(text)?.[1];
  if (scheme) {
    // The path starts at the first / after the authority (after the last @, which no password reaches).
    const authStart = Math.max(scheme.length, text.lastIndexOf("@") + 1);
    const rest = text.slice(authStart);
    const slash = rest.search(/[/?#]/);
    if (slash < 0) return `${text}/${database}`;
    const head = text.slice(0, authStart + slash);
    const tail = rest.slice(slash);
    if (tail[0] !== "/") return `${head}/${database}${tail}`;
    const end = tail.search(/[?#]/);
    return `${head}/${database}${end < 0 ? "" : tail.slice(end)}`;
  }
  // Key=Value: replace the value of the database key where it stands; no key: add one.
  const parts = splitPairs(text);
  let found = false;
  const out = parts.map((p) => {
    const eq = p.indexOf("=");
    if (eq < 0 || !DATABASE_KEYS.includes(p.slice(0, eq).trim().toLowerCase())) return p;
    found = true;
    return `${p.slice(0, eq + 1)}${database}`;
  });
  if (!found) out.push(`Database=${database}`);
  return out.join(";");
}

/**
 * `conn` with only the user and password replaced, in its own format: the restricted role's
 * connection that `wts db setup` saves (8b5), built from `from`. The caller parsed `conn` first; the
 * result is parsed again by the caller and must give back the same fields.
 */
export function replaceCredentials(type: DbType, conn: string, user: string, password: string): string {
  const text = conn.trim();
  const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(text)?.[1];
  if (scheme) {
    const at = text.lastIndexOf("@");
    const rest = at < 0 ? text.slice(scheme.length) : text.slice(at + 1);
    return `${scheme}${encodeURIComponent(user)}:${encodeURIComponent(password)}@${rest}`;
  }
  const want: [string[], string, string][] = [
    [USER_KEYS, type === "postgres" ? "Username" : "User ID", user],
    [PASSWORD_KEYS, "Password", password],
  ];
  const parts = splitPairs(text).filter((p) => p.trim() !== "");
  for (const [keys, key, value] of want) {
    const i = parts.findIndex((p) => p.includes("=") && keys.includes(p.slice(0, p.indexOf("=")).trim().toLowerCase()));
    if (i < 0) parts.push(`${key}=${quote(value)}`);
    else parts[i] = `${parts[i].slice(0, parts[i].indexOf("=") + 1)}${quote(value)}`;
  }
  return parts.join(";");
}

/** A Key=Value value, quoted (with " doubled) unless it is plain: ; " ' = and spaces cannot break a field. */
function quote(v: string): string {
  return /^[^;"'\s=]+$/.test(v) ? v : `"${v.replace(/"/g, '""')}"`;
}

/** The key names each type's .NET provider reads: Npgsql, SqlClient (mssql), MySqlConnector. */
const DOTNET_KEYS: Record<DbType, { host: (host: string, port: number) => [string, string][]; user: string; password: string }> = {
  postgres: { host: (h, p) => [["Host", h], ["Port", String(p)]], user: "Username", password: "Password" },
  mssql: { host: (h, p) => [["Server", `${h},${p}`]], user: "User Id", password: "Password" },
  mysql: { host: (h, p) => [["Server", h], ["Port", String(p)]], user: "Uid", password: "Pwd" },
};

/**
 * The .NET Key=Value connection string ({db.dotnet}) of one database: what Npgsql, SqlClient and
 * MySqlConnector read (a URI they cannot). Holds the password, so it is a secret like {db.url}.
 */
export function dotnetConnString(type: DbType, c: { host: string; port: number; database: string; user: string; password?: string }): string {
  const k = DOTNET_KEYS[type];
  const pairs: [string, string][] = [...k.host(c.host, c.port), ["Database", c.database], [k.user, c.user]];
  if (c.password !== undefined) pairs.push([k.password, c.password]);
  return pairs.map(([key, v]) => `${key}=${quote(v)}`).join(";");
}

/** The ;-separated pairs of a Key=Value string, quoted values kept whole. */
function splitPairs(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      cur += c;
      if (c === q && text[i + 1] === q) cur += text[++i];
      else if (c === q) q = null;
    } else if ((c === '"' || c === "'") && /=\s*$/.test(cur)) {
      q = c;
      cur += c;
    } else if (c === ";") {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur !== "" || parts.length === 0) parts.push(cur);
  return parts;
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
