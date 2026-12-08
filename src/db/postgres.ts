// The postgres dialect (design 4a, 6a, 6c, 9): psql, pg_dump and pg_restore, on the host or inside
// the container (docker mode). The driver owns the steps and the guards; this file only builds the
// statements and the tool calls. Every statement goes to psql on stdin (never argv, never a
// shell); the password only through PGPASSWORD in the tool's environment.
import { WtsError } from "../errors.js";
import { isDatabaseName, parseConnString, replaceDatabase } from "./conn-string.js";
import type { Conn, ConnInfo, Dialect } from "./dialect.js";
import { tools, type ToolCall } from "./run-tool.js";

/** Seconds for one psql statement (catalog reads, CREATE, COMMENT, DROP). */
const STATEMENT_TIMEOUT_SEC = 60;
/** pg_dump waits this long for its ACCESS SHARE locks, so it fails fast behind a running migration (9). */
const LOCK_WAIT_MS = 30_000;

/**
 * A quoted database name. Only the characters a database name may have in wts (isDatabaseName) are
 * accepted, so there is nothing to escape; a quoted identifier never treats \ specially anyway.
 */
export function ident(name: string): string {
  if (!isDatabaseName(name)) throw new Error(`not a database name wts accepts (a-z, 0-9, _ $ . -): ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/**
 * A quoted string literal that means the same whatever standard_conforming_strings is (13d review
 * M11): an E'...' string always processes backslash escapes, so both \ and ' are doubled. Control
 * characters are refused: no value wts sends needs one (the marker is JSON, which escapes them).
 */
export function literal(text: string): string {
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error("a control character cannot be sent to postgres in a value");
  return `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** The statements of the dialect, one function each, so they can be tested without a server. */
export const sql = {
  exists: (db: string) => `SELECT 1 FROM pg_catalog.pg_database WHERE datname = ${literal(db)};`,
  create: (db: string) => `CREATE DATABASE ${ident(db)};`,
  comment: (db: string, marker: string) => `COMMENT ON DATABASE ${ident(db)} IS ${literal(marker)};`,
  /** Database comments are stored globally, so the marker is read from the maintenance connection (6c). */
  readComment: (db: string) => `SELECT coalesce(pg_catalog.shobj_description(oid, 'pg_database'), '') || '|' || (pg_catalog.shobj_description(oid, 'pg_database') IS NULL)::text FROM pg_catalog.pg_database WHERE datname = ${literal(db)};`,
  drop: (db: string, force: boolean) => `DROP DATABASE ${ident(db)}${force ? " WITH (FORCE)" : ""};`,
  /**
   * G1 probe (6a): one row, `super|member|createrole|owner|server_version_num` for the source. The
   * role can drop or alter the source when it is a superuser or a member of the owner's role
   * (membership grants the owner's rights, inferred; 13f proves it in CI); before postgres 16 a
   * CREATEROLE role can make itself a member of any non-superuser role.
   */
  probe: (source: string) =>
    "SELECT r.rolsuper::text || '|' || pg_catalog.pg_has_role(current_user, d.datdba, 'MEMBER')::text || '|' || r.rolcreaterole::text || '|' || pg_catalog.pg_get_userbyid(d.datdba) || '|' || current_setting('server_version_num') " +
    `FROM pg_catalog.pg_database d, pg_catalog.pg_roles r WHERE d.datname = ${literal(source)} AND r.rolname = current_user;`,
  serverVersion: () => "SELECT current_setting('server_version_num');",
};

/** Why the probe's answer means the role can drop or alter `source`, or null when it cannot. */
export function probeVerdict(row: string, user: string, source: string): string | null {
  const [sup, member, createrole, owner, version] = row.trim().split("|");
  if (owner === undefined || version === undefined) throw new Error(`source database ${source} not found on the server (or the probe could not read it)`);
  if (sup === "true") return `${user} is a superuser`;
  if (member === "true") return owner === user ? `${user} owns ${source}` : `${user} is a member of ${owner}, which owns ${source}`;
  if (createrole === "true" && Number(version) < 160000) return `${user} has CREATEROLE, and before postgres 16 that lets it join ${owner}, which owns ${source}`;
  return null;
}

/** Host and port the tools use: the server itself, or 127.0.0.1 inside the container (9b). */
function endpoint(conn: Conn): { host: string; port: number } {
  return conn.docker === undefined ? { host: conn.info.host, port: conn.info.port } : { host: "127.0.0.1", port: conn.dockerPort };
}

function pwEnv(conn: Conn): Record<string, string> {
  return conn.info.password === undefined ? {} : { PGPASSWORD: conn.info.password };
}

/** psql reading one statement from stdin, connected to `database`; -X skips ~/.psqlrc. */
export function psqlCall(conn: Conn, database: string, statement: string): ToolCall {
  const { host, port } = endpoint(conn);
  return {
    argv: ["psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(port), "-U", conn.info.user, "-d", database, "-f", "-"],
    env: pwEnv(conn),
    docker: conn.docker,
    stdin: statement,
  };
}

/** pg_dump of `source` into pg_restore of `database` (4a, 9): owner and grants dropped, one transaction. */
export function snapshotCalls(conn: Conn, source: string, database: string): { dump: ToolCall; restore: ToolCall } {
  const { host, port } = endpoint(conn);
  const who = ["-h", host, "-p", String(port), "-U", conn.info.user];
  return {
    dump: { argv: ["pg_dump", "-Fc", "--no-owner", "--no-privileges", `--lock-wait-timeout=${LOCK_WAIT_MS}`, ...who, "-d", source], env: pwEnv(conn), docker: conn.docker },
    restore: { argv: ["pg_restore", "--no-owner", "--no-privileges", "--single-transaction", "--exit-on-error", ...who, "-d", database], env: pwEnv(conn), docker: conn.docker },
  };
}

/**
 * The database psql connects to for statements about `target`: the admin string's own database
 * (it can connect there), or `postgres` when that is the target (a database cannot drop itself).
 */
function maintenanceDb(conn: Conn, target?: string): string {
  return target !== undefined && conn.info.database === target ? "postgres" : conn.info.database;
}

async function query(conn: Conn, statement: string, target?: string): Promise<string> {
  return (await tools.run(psqlCall(conn, maintenanceDb(conn, target), statement), STATEMENT_TIMEOUT_SEC)).trim();
}

/** The major version in `pg_dump (PostgreSQL) 16.4` or `psql (PostgreSQL) 17beta1`. */
export function clientMajor(versionLine: string): number | undefined {
  const m = /\(PostgreSQL\)\s+(\d+)/.exec(versionLine);
  return m ? Number(m[1]) : undefined;
}

export const postgres: Dialect = {
  type: "postgres",
  maxNameLength: 63,
  systemDatabases: ["postgres", "template0", "template1"],
  localHosts: [],

  parse(url): ConnInfo {
    const p = parseConnString("postgres", url);
    if (!p) throw new Error("accepted: postgresql://user:password@host:port/database, or Host=...;Port=...;Database=...;Username=...;Password=...");
    if (p.user === "") throw new Error("it names no user");
    return { host: p.host, port: p.port, database: p.database, user: p.user, ...(p.password !== undefined ? { password: p.password } : {}) };
  },

  withDatabase: (url, database) => replaceDatabase(url, database),

  async checkTools(conn) {
    const where = conn.docker === undefined ? "on PATH" : `in container ${conn.docker}`;
    const majors: Record<string, number> = {};
    for (const tool of ["psql", "pg_dump", "pg_restore"]) {
      let out: string;
      try {
        out = await tools.run({ argv: [tool, "--version"], docker: conn.docker }, STATEMENT_TIMEOUT_SEC);
      } catch (e) {
        throw new WtsError(`${tool} not found ${where} (${(e as Error).message}). ${conn.docker === undefined ? "Install the PostgreSQL client tools, or set docker in wts.json" : `Is container ${conn.docker} running?`}`);
      }
      const major = clientMajor(out);
      if (major === undefined) throw new WtsError(`${tool} ${where} printed an unknown version: ${out.trim().slice(0, 80)}`);
      majors[tool] = major;
    }
    const server = Math.floor(Number(await query(conn, sql.serverVersion())) / 10000);
    // pg_dump "cannot dump from PostgreSQL servers newer than its own major version" (9).
    if (majors.pg_dump < server) throw new WtsError(`pg_dump ${majors.pg_dump} cannot dump from server ${server}: install ${server}+ client tools or set docker`);
  },

  async canDropSource(conn, source) {
    return probeVerdict(await query(conn, sql.probe(source)), conn.info.user, source);
  },

  async exists(conn, database) {
    return (await query(conn, sql.exists(database), database)) === "1";
  },

  async createDatabase(conn, database) {
    await query(conn, sql.create(database), database);
  },

  async writeMarker(conn, database, marker) {
    await query(conn, sql.comment(database, marker), database);
  },

  async readMarker(conn, database) {
    const out = await query(conn, sql.readComment(database), database);
    if (out === "") return null; // no such database
    const bar = out.lastIndexOf("|");
    return out.slice(bar + 1) === "true" ? null : out.slice(0, bar);
  },

  async snapshot(conn, source, database, timeoutSec, log) {
    const { dump, restore } = snapshotCalls(conn, source, database);
    log(`pg_dump ${source} | pg_restore ${database}${conn.docker ? ` (in container ${conn.docker})` : ""}`);
    await tools.pipe(dump, restore, timeoutSec, log);
  },

  async dropDatabase(conn, database, opts) {
    await query(conn, sql.drop(database, opts.force), database);
  },
};
