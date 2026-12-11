// The postgres dialect (design 4a, 6a, 6c, 9): psql, pg_dump and pg_restore, on the host or inside
// the container (docker mode). The driver owns the steps and the guards; this file only builds the
// statements and the tool calls. Every statement goes to psql on stdin (never argv, never a
// shell); the password only through PGPASSWORD in the tool's environment.
import { WtsError } from "../errors.js";
import { isDatabaseName, parseConnString, replaceDatabase } from "./conn-string.js";
import type { Conn, ConnInfo, Dialect, ProbeOptions, SetupRequest, SetupStep } from "./dialect.js";
import { tools, type ToolCall } from "./run-tool.js";
import { roleMarker } from "./guards.js";
import { scramMatches, scramVerifier } from "./scram.js";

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
 * A quoted string literal whose meaning depends on no session setting.
 * - standard_conforming_strings (13d review M11): an E'...' string always processes backslash
 *   escapes, so both \ and ' are doubled.
 * - client_encoding (review B3): in GBK, BIG5 or SJIS a byte 0x5C can be the second byte of a
 *   character, which would eat a doubled \. Only printable ASCII is accepted, and ASCII bytes mean
 *   the same in every client encoding; callers make outside text ASCII first (the marker escapes
 *   non-ASCII as JSON \uXXXX). Tools also run with PGCLIENTENCODING=UTF8 (pgEnv).
 */
export function literal(text: string): string {
  if (/[^\x20-\x7e]/.test(text)) throw new Error("only printable ASCII can be sent to postgres in a value (no control or non-ASCII characters)");
  return `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** The statements of the dialect, one function each, so they can be tested without a server. */
export const sql = {
  exists: (db: string) => `SELECT 1 FROM pg_catalog.pg_database WHERE datname = ${literal(db)};`,
  create: (db: string) => `CREATE DATABASE ${ident(db)};`,
  comment: (db: string, marker: string) => `COMMENT ON DATABASE ${ident(db)} IS ${literal(marker)};`,
  /** Database comments are stored globally, so the marker is read from the maintenance connection (6c). */
  readComment: (db: string) => `SELECT coalesce(pg_catalog.shobj_description(oid, 'pg_database'), '') || '|' || (pg_catalog.shobj_description(oid, 'pg_database') IS NULL)::pg_catalog.text FROM pg_catalog.pg_database WHERE datname = ${literal(db)};`,
  drop: (db: string, force: boolean) => `DROP DATABASE ${ident(db)}${force ? " WITH (FORCE)" : ""};`,
  /**
   * G1 probe (6a): one row, `session_user|current_user|super|member|createrole|owner|server_version_num`
   * for the source; the two user names show a role the session switched to (review B7). The
   * role can drop or alter the source when it is a superuser or a member of the owner's role
   * (membership grants the owner's rights, inferred; 13f proves it in CI); before postgres 16 a
   * CREATEROLE role can make itself a member of any non-superuser role.
   */
  probe: (source: string) =>
    "SELECT session_user || '|' || current_user || '|' || r.rolsuper::pg_catalog.text || '|' || coalesce(pg_catalog.pg_has_role(current_user, d.datdba, 'MEMBER')::pg_catalog.text, 'gone') || '|' || r.rolcreaterole::pg_catalog.text || '|' || coalesce(pg_catalog.pg_get_userbyid(d.datdba), '') || '|' || pg_catalog.current_setting('server_version_num') " +
    `FROM pg_catalog.pg_roles r LEFT JOIN pg_catalog.pg_database d ON d.datname = ${literal(source)} WHERE r.rolname = current_user;`,
  serverVersion: () => "SELECT pg_catalog.current_setting('server_version_num');",
};

/**
 * Why the probe's answer means the role can drop or alter `source`, or null when it cannot. Null
 * only for an answer that says so in full: a row of another shape, a value that is not true/false,
 * or a session that runs as another role than `user` is a reason too, never a pass (review B7).
 */
export function probeVerdict(row: string, user: string, source: string, opts: ProbeOptions = {}): string | null {
  const text = row.trim();
  const notFound = `source database ${source} not found on the server (or the probe could not read it)`;
  if (text === "") throw new Error(notFound);
  const parts = text.split("|");
  const [session, current, sup, member, createrole, owner, version] = parts;
  const bool = (v: string | undefined) => v === "true" || v === "false";
  // pg_database is readable by every role, so "gone" (no row joined) means the source does not exist.
  const gone = member === "gone" && owner === "";
  if (parts.length !== 7 || !bool(sup) || !(bool(member) || gone) || !bool(createrole) || !/^\d+$/.test(version ?? "")) return `the G1 probe gave an answer wts cannot read (${text.slice(0, 80)})`;
  if (session !== user || current !== user) return `the session runs as ${current} (logged in as ${session}), not as ${user}: a database or role setting changed the role`;
  if (sup === "true") return `${user} is a superuser`;
  if (gone) {
    if (opts.missingSource !== "pass") throw new Error(notFound);
    // Review M12: nothing to drop; the role checks that need no source still run.
    return createrole === "true" && Number(version) < 160000 ? `${user} has CREATEROLE, and before postgres 16 that lets it join any role that is not a superuser` : null;
  }
  if (member === "true") return owner === user ? `${user} owns ${source}` : `${user} is a member of ${owner}, which owns ${source}`;
  if (createrole === "true" && Number(version) < 160000) return `${user} has CREATEROLE, and before postgres 16 that lets it join ${owner}, which owns ${source}`;
  return null;
}

/** Host and port the tools use: the server itself, or 127.0.0.1 inside the container (9b). */
function endpoint(conn: Conn): { host: string; port: number } {
  return conn.docker === undefined ? { host: conn.info.host, port: conn.info.port } : { host: "127.0.0.1", port: conn.dockerPort };
}

/**
 * The environment of every pg tool (review B3). The client encoding is pinned to UTF8: libpq sends
 * it at connect, which overrides PGOPTIONS and an ALTER ROLE ... SET client_encoding (verified on 16
 * in the 13d review). PGOPTIONS (PG_OPTIONS) pins search_path to pg_catalog (review B4) and role to
 * none (review B7): a startup option beats ALTER DATABASE/ROLE ... SET, so a database owner can
 * neither shadow pg_catalog functions, types or operators with objects in their own schema while
 * wts runs as a stronger role, nor make the session act as a role of their choosing; every
 * function and type in the statements is also written pg_catalog.x. Every other PG* variable is
 * removed: inherited ones on the host (dropEnv), the container's own with `env -u` (review M13),
 * so no service file, option or setting from either environment reaches the session. The password
 * only in PGPASSWORD.
 */
export function pgEnv(conn: Conn): Record<string, string> {
  return { PGCLIENTENCODING: "UTF8", PGOPTIONS: PG_OPTIONS, ...(conn.info.password === undefined ? {} : { PGPASSWORD: conn.info.password }) };
}
const PG_ENV = /^PG/i;
/**
 * The session options every pg tool starts with: settings a database or role owner can store with
 * ALTER DATABASE/ROLE ... SET that change how names resolve (search_path, review B4) or who runs
 * (role, review B7). A startup option beats those stored settings.
 */
export const PG_OPTIONS = "-c search_path=pg_catalog -c role=none";

/** psql reading one statement from stdin, connected to `database`; -X skips ~/.psqlrc. */
export function psqlCall(conn: Conn, database: string, statement: string): ToolCall {
  const { host, port } = endpoint(conn);
  return {
    argv: ["psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(port), "-U", conn.info.user, "-d", database, "-f", "-"],
    env: pgEnv(conn),
    dropEnv: PG_ENV,
    docker: conn.docker, dockerTarget: conn.dockerTarget,
    stdin: statement,
  };
}

/** pg_dump of `source` into pg_restore of `database` (4a, 9): owner and grants dropped, one transaction. */
export function snapshotCalls(conn: Conn, source: string, database: string): { dump: ToolCall; restore: ToolCall } {
  const { host, port } = endpoint(conn);
  const who = ["-h", host, "-p", String(port), "-U", conn.info.user];
  return {
    dump: { argv: ["pg_dump", "-Fc", "--no-owner", "--no-privileges", `--lock-wait-timeout=${LOCK_WAIT_MS}`, ...who, "-d", source], env: pgEnv(conn), dropEnv: PG_ENV, docker: conn.docker, dockerTarget: conn.dockerTarget },
    restore: { argv: ["pg_restore", "--no-owner", "--no-privileges", "--single-transaction", "--exit-on-error", ...who, "-d", database], env: pgEnv(conn), dropEnv: PG_ENV, docker: conn.docker, dockerTarget: conn.dockerTarget },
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
    const majors = await clientVersions(conn);
    const server = Math.floor(Number(await query(conn, sql.serverVersion())) / 10000);
    // pg_dump "cannot dump from PostgreSQL servers newer than its own major version" (9).
    if (majors.pg_dump < server) throw new WtsError(`pg_dump ${majors.pg_dump} cannot dump from server ${server}: install ${server}+ client tools or set docker`);
  },

  async canDropSource(conn, source, opts) {
    return probeVerdict(await query(conn, sql.probe(source)), conn.info.user, source, opts);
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

  setup: {
    superuserDefault: "postgres",
    async toolVersions(conn) {
      const majors = await clientVersions(conn);
      return `psql, pg_dump, pg_restore ${majors.pg_dump}${conn.docker === undefined ? " on PATH" : ` inside ${conn.docker}`}`;
    },
    async inspect(su, req) {
      return pgSetupState(
        await query(su, setupSql.rights()),
        await query(su, setupSql.facts(req.source, req.fromUser)),
        await query(su, setupSql.role(req.role, req.source)),
        await query(su, setupSql.trust()),
        su.info.user,
        req.source,
      );
    },
    plan: (state, req) => pgSetupPlan(state as PgSetupState, req),
    async execute(su, statement) {
      await query(su, statement);
    },
    warnings: (state, req) => pgSetupWarnings(state as PgSetupState, req),
    printSql: (req) => pgPrintSql(req),
  },
};

/** The major version of psql, pg_dump and pg_restore (8b2 and create's tool check); throws naming the one missing. */
async function clientVersions(conn: Conn): Promise<Record<string, number>> {
  const where = conn.docker === undefined ? "on PATH" : `in container ${conn.docker}`;
  const majors: Record<string, number> = {};
  for (const tool of ["psql", "pg_dump", "pg_restore"]) {
    let out: string;
    try {
      out = await tools.run({ argv: [tool, "--version"], docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
    } catch (e) {
      throw new WtsError(`${tool} not found ${where} (${(e as Error).message}). ${conn.docker === undefined ? "Install the PostgreSQL client tools, or set docker in wts.json" : `Is container ${conn.docker} running?`}`);
    }
    const major = clientMajor(out);
    if (major === undefined) throw new WtsError(`${tool} ${where} printed an unknown version: ${out.trim().slice(0, 80)}`);
    majors[tool] = major;
  }
  return majors;
}

// ---- wts db setup (8b4, G8) ------------------------------------------------------------------

/** The read-only queries setup runs as the superuser, and the statements it may run (G8 rule 3). */
export const setupSql = {
  /** session_user|current_user|rolsuper|server_version_num. */
  rights: () =>
    "SELECT session_user || '|' || current_user || '|' || r.rolsuper::pg_catalog.text || '|' || pg_catalog.current_setting('server_version_num') FROM pg_catalog.pg_roles r WHERE r.rolname = current_user;",
  /**
   * owner|row-security tables|from role is a superuser|from role is a member of the owner's role|PUBLIC may connect.
   * Runs connected to the source, so pg_class is the source's.
   */
  facts: (source: string, fromUser: string) =>
    "SELECT pg_catalog.pg_get_userbyid(d.datdba) || '|' || (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c WHERE c.relrowsecurity)::pg_catalog.text || '|' || " +
    `coalesce((SELECT f.rolsuper::pg_catalog.text || '|' || pg_catalog.pg_has_role(f.oid, d.datdba, 'MEMBER')::pg_catalog.text FROM pg_catalog.pg_roles f WHERE f.rolname = ${literal(fromUser)}), 'false|false') || '|' || ` +
    "pg_catalog.aclcontains(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba)), pg_catalog.makeaclitem(0, d.datdba, 'CONNECT', false))::pg_catalog.text " +
    `FROM pg_catalog.pg_database d WHERE d.datname = ${literal(source)};`,
  /**
   * The role, or no row: super|login|createdb|createrole|bypassrls|inherit|member of pg_read_all_data|its
   * rights usable|may connect to the source|member of the source owner's role|password verifier.
   */
  role: (role: string, source: string) =>
    "SELECT a.rolsuper::pg_catalog.text || '|' || a.rolcanlogin::pg_catalog.text || '|' || a.rolcreatedb::pg_catalog.text || '|' || a.rolcreaterole::pg_catalog.text || '|' || a.rolbypassrls::pg_catalog.text || '|' || a.rolinherit::pg_catalog.text || '|' || " +
    "pg_catalog.pg_has_role(a.oid, 'pg_read_all_data', 'MEMBER')::pg_catalog.text || '|' || pg_catalog.pg_has_role(a.oid, 'pg_read_all_data', 'USAGE')::pg_catalog.text || '|' || " +
    "pg_catalog.has_database_privilege(a.oid, d.oid, 'CONNECT')::pg_catalog.text || '|' || pg_catalog.pg_has_role(a.oid, d.datdba, 'MEMBER')::pg_catalog.text || '|' || coalesce(a.rolpassword, '') || '|' || coalesce(pg_catalog.shobj_description(a.oid, 'pg_authid'), '') " +
    `FROM pg_catalog.pg_authid a, pg_catalog.pg_database d WHERE a.rolname = ${literal(role)} AND d.datname = ${literal(source)};`,
  /** The trust lines of pg_hba.conf, one string (8b7); only a superuser reads this view by default. */
  trust: () =>
    "SELECT coalesce(pg_catalog.string_agg(r.type || ' ' || pg_catalog.array_to_string(r.database, ',') || ' ' || pg_catalog.array_to_string(r.user_name, ',') || coalesce(' ' || r.address, ''), '; '), '') FROM pg_catalog.pg_hba_file_rules r WHERE r.auth_method = 'trust';",

  /**
   * The role and its wts role marker in one transaction (decision 7n), so a role setup made always
   * carries the marker. Only a superuser, or a CREATEROLE role with ADMIN on the role, can set a role
   * comment (verified on 16.13: not the role itself), so a role without it was not made by setup.
   */
  createRole: (role: string, verifier: string) =>
    [
      "BEGIN;",
      `CREATE ROLE ${ident(role)} LOGIN CREATEDB INHERIT NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${literal(verifier)};`,
      `COMMENT ON ROLE ${ident(role)} IS ${literal(roleMarker(role))};`,
      "COMMIT;",
    ].join("\n"),
  alignAttributes: (role: string) => `ALTER ROLE ${ident(role)} LOGIN CREATEDB;`,
  alignPassword: (role: string, verifier: string) => `ALTER ROLE ${ident(role)} PASSWORD ${literal(verifier)};`,
  bypassRls: (role: string) => `ALTER ROLE ${ident(role)} BYPASSRLS;`,
  grantReadAll: (role: string) => `GRANT pg_read_all_data TO ${ident(role)};`,
  grantConnect: (role: string, source: string) => `GRANT CONNECT ON DATABASE ${ident(source)} TO ${ident(role)};`,
};

export { roleMarker };

interface PgRole {
  super: boolean;
  login: boolean;
  createdb: boolean;
  createrole: boolean;
  bypassrls: boolean;
  inherit: boolean;
  readAll: boolean;
  readAllUsable: boolean;
  connect: boolean;
  ownerMember: boolean;
  verifier: string;
  /** The role's comment (the wts role marker when setup created it). */
  comment: string;
}

interface PgSetupState {
  type: "postgres";
  version: number;
  owner: string;
  rowSecurity: boolean;
  fromSuper: boolean;
  fromMember: boolean;
  publicConnect: boolean;
  role: PgRole | null;
  trust: string;
}

/** postgres 14 has pg_read_all_data, 13 does not (decision 7k). */
const MIN_VERSION = 140000;

/** The answers of the four setup queries, checked for shape; throws when the superuser cannot do setup. */
export function pgSetupState(rights: string, facts: string, role: string, trust: string, suUser: string, source: string): PgSetupState {
  const bool = (v: string | undefined, what: string) => {
    if (v !== "true" && v !== "false") throw new WtsError(`wts db setup: the server gave an answer wts cannot read (${what})`);
    return v === "true";
  };
  const [session, current, sup, version] = rights.split("|");
  if (session !== suUser || current !== suUser) throw new WtsError(`wts db setup: the superuser session runs as ${current} (logged in as ${session}), not as ${suUser}`);
  if (!bool(sup, "rights")) throw new WtsError(`wts db setup: ${suUser} is not a superuser; setup needs one for this run (to create the role and grant pg_read_all_data), and never stores it`);
  if (!/^\d+$/.test(version ?? "")) throw new WtsError("wts db setup: the server gave an answer wts cannot read (version)");
  if (Number(version) < MIN_VERSION) throw new WtsError(`wts db setup: postgres ${Math.floor(Number(version) / 10000)} is below 14, which has no pg_read_all_data, so wts cannot make a role that reads ${source} without owning it (README 7k)`);
  if (facts === "") throw new WtsError(`wts db setup: source database ${source} not found on the server`);
  const f = facts.split("|");
  if (f.length !== 5 || !/^\d+$/.test(f[1])) throw new WtsError("wts db setup: the server gave an answer wts cannot read (facts)");
  let r: PgRole | null = null;
  if (role !== "") {
    const p = role.split("|");
    if (p.length < 12) throw new WtsError("wts db setup: the server gave an answer wts cannot read (role)");
    const b = p.slice(0, 10).map((v) => bool(v, "role"));
    r = { super: b[0], login: b[1], createdb: b[2], createrole: b[3], bypassrls: b[4], inherit: b[5], readAll: b[6], readAllUsable: b[7], connect: b[8], ownerMember: b[9], verifier: p[10], comment: p.slice(11).join("|") };
  }
  return { type: "postgres", version: Number(version), owner: f[0], rowSecurity: Number(f[1]) > 0, fromSuper: bool(f[2], "facts"), fromMember: bool(f[3], "facts"), publicConnect: bool(f[4], "facts"), role: r, trust };
}

/** 8b4 for postgres: what to create, align and grant (G8: never DROP, REVOKE, ALTER DATABASE or OWNER). */
export function pgSetupPlan(s: PgSetupState, req: SetupRequest, verifier: (pw: string) => string = (pw) => scramVerifier(pw)): SetupStep[] {
  const { role, source } = req;
  const steps: SetupStep[] = [];
  const r = s.role;
  if (r === null) {
    steps.push({ status: "created", text: `created role ${role} (LOGIN CREATEDB; password sent pre-hashed)`, sql: setupSql.createRole(role, verifier(req.password)) });
    steps.push({ status: "granted", text: `granted pg_read_all_data to ${role}`, sql: setupSql.grantReadAll(role) });
    if (!s.publicConnect) steps.push({ status: "granted", text: `granted CONNECT on ${source} to ${role}`, sql: setupSql.grantConnect(role, source) });
    if (s.rowSecurity) steps.push({ status: "aligned", text: `set BYPASSRLS on ${role} (a table in ${source} has row security)`, sql: setupSql.bypassRls(role) });
    return steps;
  }
  // G8 rule 4: an existing role that could drop or alter the source is reported, never adopted or revoked.
  // Decision 7n (13e review B9): only a role setup created is ever changed. The admin variable comes
  // from an environment an agent may write, so it could name any existing role; without the marker
  // that role is refused before any statement runs, whatever its rights.
  if (r.comment !== roleMarker(role)) throw new WtsError(`wts db setup: role ${role} already exists and was not created by wts db setup (it has no wts role marker), so setup does not change it. Name a role that does not exist yet in the admin variable, or remove the variable so setup creates wts_${source}; a person checks ${role} and drops or renames it if it is a leftover`, 2); // guard:G8.7n
  const refuse = (why: string) => new WtsError(`wts db setup: role ${role} ${why}; setup never adopts such a role and never revokes anything. Use another role: remove the admin variable (setup then makes wts_${source}) or name another user in it`, 2);
  if (r.super) throw refuse("is a superuser"); // guard:G8.4
  if (r.ownerMember) throw refuse(`owns ${source} or is a member of ${s.owner}, which owns it`); // guard:G8.4
  if (r.createrole && s.version < 160000) throw refuse(`has CREATEROLE, and before postgres 16 that lets it join ${s.owner}, which owns ${source}`); // guard:G8.4
  if (r.readAll && !r.readAllUsable) throw refuse("is a member of pg_read_all_data but does not inherit its rights (NOINHERIT)");

  const attrs = !(r.login && r.createdb);
  const password = !scramMatches(r.verifier, req.password);
  if (attrs) steps.push({ status: "aligned", text: `aligned role ${role}: LOGIN CREATEDB`, sql: setupSql.alignAttributes(role) });
  if (password) steps.push({ status: "aligned", text: `aligned the password of ${role} (sent pre-hashed)`, sql: setupSql.alignPassword(role, verifier(req.password)) });
  if (!attrs && !password) steps.push({ status: "unchanged", text: `unchanged role ${role} (LOGIN CREATEDB, password)` });
  steps.push(r.readAll ? { status: "unchanged", text: `unchanged pg_read_all_data of ${role}` } : { status: "granted", text: `granted pg_read_all_data to ${role}`, sql: setupSql.grantReadAll(role) });
  if (!r.connect) steps.push({ status: "granted", text: `granted CONNECT on ${source} to ${role}`, sql: setupSql.grantConnect(role, source) });
  if (s.rowSecurity) steps.push(r.bypassrls ? { status: "unchanged", text: `unchanged BYPASSRLS of ${role}` } : { status: "aligned", text: `set BYPASSRLS on ${role} (a table in ${source} has row security)`, sql: setupSql.bypassRls(role) });
  return steps;
}

/** 8b7: the source's owner role in `from`, and pg_hba.conf trust lines; read-only. */
export function pgSetupWarnings(s: PgSetupState, req: SetupRequest): string[] {
  const out: string[] = [];
  const how = s.fromSuper ? "is a superuser" : s.owner === req.fromUser ? `owns ${req.source}` : s.fromMember ? `is a member of ${s.owner}, which owns ${req.source}` : null;
  if (how) out.push(`role ${req.fromUser} ${how}, so anything holding ${req.fromEnv} can drop it outside wts (README "Hardening")`);
  if (s.trust !== "") out.push(`pg_hba.conf lets these connect without a password (trust): ${s.trust}; anything that connects that way can drop ${req.source} outside wts (README "Hardening")`);
  return out;
}

/** --print-sql: every statement, in order, with the condition it runs under. */
export function pgPrintSql(req: Omit<SetupRequest, "password">): string[] {
  const { role, source } = req;
  const v = "<SCRAM-SHA-256 verifier, computed by wts>";
  return [
    "-- read-only, as the superuser (connected to the source):",
    setupSql.rights(),
    setupSql.facts(source, req.fromUser),
    setupSql.role(role, source),
    setupSql.trust(),
    `-- when role ${role} does not exist (created with its wts role marker, in one transaction):`,
    setupSql.createRole(role, v),
    `-- when it exists, carries the wts role marker and lacks LOGIN or CREATEDB (a role without the marker, a superuser, an owner of ${source} or a member of its owner's role is refused, never changed):`,
    setupSql.alignAttributes(role),
    "-- when its password is not the one in the admin variable (or the generated one):",
    setupSql.alignPassword(role, v),
    "-- when it is not a member yet:",
    setupSql.grantReadAll(role),
    `-- when it may not connect to ${source}:`,
    setupSql.grantConnect(role, source),
    `-- only when a table in ${source} has row security:`,
    setupSql.bypassRls(role),
    `-- then, as ${role} (the same probe create runs); it must say "cannot drop":`,
    sql.probe(source),
  ];
}
