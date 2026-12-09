// The mssql dialect (design 4b, 6a, 6c, 9, 9a): sqlcmd inside the server's own container (docker
// mode; host mode is refused in this version). The driver owns the steps and the guards; this file
// only builds the statements and the tool calls. The attacks on the postgres dialect (13d reviews
// M11, B3, B4, B7, M13) each have an mssql form, closed here with the same shared pieces:
// - every statement goes to sqlcmd on stdin (`-i /dev/stdin`), never argv, never a shell; `-x`
//   turns off $(var) substitution, so a value that looks like a scripting variable stays text;
// - names are bracketed identifiers of database-name characters only (nothing to escape), values
//   are N'...' literals of printable ASCII only (no newline, so no line of a statement can start
//   with GO or a :command, and no code page or collation changes what the bytes mean);
// - each batch starts with SET options that a database or login default could otherwise change
//   (QUOTED_IDENTIFIER, ANSI_NULLS, CONCAT_NULL_YIELDS_NULL, LANGUAGE, ...); system objects are
//   written sys.x; no "..." is ever used;
// - the password only in SQLCMDPASSWORD; the container's own SQLCMD*/ODBC* variables are cleared
//   with `env -u` (docker.ts CLIENT_ENV), the host's are dropped (dropEnv);
// - the G1 probe checks who the session is (ORIGINAL_LOGIN, SUSER_SNAME) and allows only a fixed
//   set of rights: anything else, sysadmin or db_owner included, is a reason to refuse;
// - a restored copy belongs to the source's dbo, not to the restricted login that restored it (CI
//   run 48248643270), so after RESTORE the login calls the certificate-signed procedure setup made
//   (decision 7o), which makes it dbo of a database it restored and of nothing else.
import crypto from "node:crypto";
import { WtsError } from "../errors.js";
import { isDatabaseName, parseConnString, replaceDatabase } from "./conn-string.js";
import type { Conn, ConnInfo, Dialect, SetupRequest, SetupStep } from "./dialect.js";
import { tools, type ToolCall } from "./run-tool.js";

/** Seconds for one statement batch (catalog reads, marker, drop). BACKUP and RESTORE get the resource's timeout. */
const STATEMENT_TIMEOUT_SEC = 60;
/** sqlcmd in the server's image: tools18 (2022 CU14 / 2019 CU28 and later), then the older path (9). */
export const SQLCMD_PATHS = ["/opt/mssql-tools18/bin/sqlcmd", "/opt/mssql-tools/bin/sqlcmd"] as const;
/** Inherited variables sqlcmd or the ODBC driver read; dropped on the host (the container's are cleared by docker.ts). */
const MSSQL_ENV = /^(SQLCMD|ODBC)/i;
/** SQL Server 2019 (15) has SERVERPROPERTY('InstanceDefaultBackupPath') (9a). */
const MIN_MAJOR = 15;
/** The extended property names of the copy marker (6c) and the login marker (7n). */
const MARKER_NAME = "wts_owner";
const ROLE_MARKER_NAME = "wts_role";
/** Decision 7o: the adopt procedure in master, its certificate, and the login made from that certificate. */
export const ADOPT = "wts_adopt_v1";
export const ADOPT_SIGNER = "wts_adopt_v1_signer";

/** A bracketed name. Only database-name characters (isDatabaseName) are accepted, so there is no ] to escape. */
export function ident(name: string): string {
  if (!isDatabaseName(name)) throw new Error(`not a database name wts accepts (a-z, 0-9, _ $ . -): ${JSON.stringify(name)}`);
  return `[${name}]`;
}

/**
 * An N'...' literal whose meaning depends on no setting: only printable ASCII (the same bytes in
 * every code page and collation, and no line break, so no GO or :command can start a line), ' doubled.
 * Backslash is not special in T-SQL except before a line break, which cannot occur. sqlcmd's own
 * $(var) substitution is off (-x on every call).
 */
export function literal(text: string): string {
  if (/[^\x20-\x7e]/.test(text)) throw new Error("only printable ASCII can be sent to mssql in a value (no control or non-ASCII characters)");
  return `N'${text.replace(/'/g, "''")}'`;
}

/**
 * The first lines of every batch: the session settings a database or login default could change.
 * QUOTED_IDENTIFIER (sqlcmd's default is OFF; wts never writes "..." anyway), ANSI_NULLS and
 * CONCAT_NULL_YIELDS_NULL (NULL + text must stay NULL in the probe), LANGUAGE (a login's default
 * language changes messages and date reading).
 */
export const SESSION = "SET NOCOUNT ON; SET XACT_ABORT ON; SET ANSI_NULLS ON; SET ANSI_PADDING ON; SET ANSI_WARNINGS ON; SET ARITHABORT ON; SET CONCAT_NULL_YIELDS_NULL ON; SET QUOTED_IDENTIFIER ON; SET LANGUAGE us_english; SET DATEFORMAT ymd;";

/**
 * One collation for every value in a row. Catalog columns differ (sys.databases.state_desc is
 * Latin1_General_CI_AS_KS_WS, names follow the server's collation), and concatenating two of them
 * fails with Msg 451 (first CI run). A fixed binary collation depends on no server or database
 * setting; values are compared in wts, not in SQL.
 */
export const COLLATE = " COLLATE Latin1_General_100_BIN2";
/**
 * A result row: `wts|<values joined by |>|.`, so output lines that are not rows (and padding) are
 * never read as values. sqlcmd shows at most 8000 characters of a value (-y 8000; -y 0 cannot be
 * used with -h -1): a longer row loses its `|.` and is not read at all.
 */
const row = (...values: string[]) => `SELECT N'wts|' + ${values.map((v) => `(${v})${COLLATE}`).join(" + N'|' + ")} + N'|.'`;
const n = (expr: string) => `CAST(${expr} AS nvarchar(20))`;
const list = (expr: string, from: string) => `COALESCE((SELECT STRING_AGG(CAST(${expr} AS nvarchar(max))${COLLATE}, N',') ${from}), N'')`;

/** The statements of the dialect, one function each, testable without a server. */
export const sql = {
  version: () => `${row(n("SERVERPROPERTY(N'ProductMajorVersion')"))};`,
  exists: (db: string) => `${row(n("COUNT(*)"))} FROM sys.databases WHERE name = ${literal(db)};`,
  state: (db: string) => `${row("d.state_desc")} FROM sys.databases d WHERE d.name = ${literal(db)};`,
  /** The extended property on the database itself (class 0); one row, or none. Run only when the copy is ONLINE. */
  readMarker: (db: string) => `${row(`COALESCE(CAST(e.value AS nvarchar(4000)), N'')`)} FROM ${ident(db)}.sys.extended_properties e WHERE e.class = 0 AND e.name = N'${MARKER_NAME}';`,
  /** A backup of a wts copy carries the property, so it is always overwritten after RESTORE (6c). */
  writeMarker: (db: string, marker: string) =>
    [
      `USE ${ident(db)};`,
      `IF EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0 AND name = N'${MARKER_NAME}') BEGIN EXEC sys.sp_updateextendedproperty @name = N'${MARKER_NAME}', @value = ${literal(marker)}; END`,
      `ELSE BEGIN EXEC sys.sp_addextendedproperty @name = N'${MARKER_NAME}', @value = ${literal(marker)}; END;`,
    ].join("\n"),
  /**
   * The check and the drop in one batch (6c): only while the marker is still exactly the one the
   * driver just checked. SINGLE_USER (closing other sessions) only with --force, as postgres's WITH (FORCE).
   */
  drop: (db: string, marker: string, force: boolean) =>
    [
      `IF (SELECT CAST(e.value AS nvarchar(4000)) FROM ${ident(db)}.sys.extended_properties e WHERE e.class = 0 AND e.name = N'${MARKER_NAME}') = ${literal(marker)}`,
      `BEGIN ${force ? `ALTER DATABASE ${ident(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; ` : ""}DROP DATABASE ${ident(db)}; END`,
      `ELSE RAISERROR(N'wts: the marker of the database changed after it was checked; nothing was dropped', 16, 1);`,
    ].join("\n"),
  /** The server's own directories (9a): backup, data, log. */
  paths: () =>
    `${row(...["InstanceDefaultBackupPath", "InstanceDefaultDataPath", "InstanceDefaultLogPath"].map((p) => `COALESCE(CAST(SERVERPROPERTY(N'${p}') AS nvarchar(4000)), N'')`))};`,
  /** The source's files (logical names for RESTORE ... MOVE); sys.database_files needs only public in the source. */
  files: (source: string) => [`USE ${ident(source)};`, `${row(n("f.file_id"), "f.type_desc", "f.name")} FROM sys.database_files f ORDER BY f.file_id;`].join("\n"),
  backup: (source: string, file: string) => `BACKUP DATABASE ${ident(source)} TO DISK = ${literal(file)} WITH COPY_ONLY, INIT, FORMAT;`,
  /** Whether this login may run the adopt procedure (7o); checked before BACKUP, so a missing setup leaves no copy behind. */
  canAdopt: () => `${row(n(`COALESCE(HAS_PERMS_BY_NAME(N'master.dbo.${ADOPT}', N'OBJECT', N'EXECUTE'), 0)`))};`,
  /** After RESTORE: the login becomes dbo of the copy it restored (7o). The procedure refuses anything else. */
  adopt: (db: string) => `EXEC [master].[dbo].[${ADOPT}] @db = ${literal(db)};`,
  /** Never REPLACE: without it, RESTORE refuses to overwrite an existing database (4b). */
  restore: (db: string, file: string, moves: { logical: string; physical: string }[]) =>
    `RESTORE DATABASE ${ident(db)} FROM DISK = ${literal(file)} WITH ${moves.map((m) => `MOVE ${literal(m.logical)} TO ${literal(m.physical)}`).join(", ")}, RECOVERY;`,
  /**
   * G1 probe (6a), two rows. Server: login|login name|server tokens|server rights|grants on logins|owner of the source.
   * Source: user|database tokens|database rights|grants on users. Run as the role, in master.
   */
  probe: (source: string) =>
    [
      `${row(
        "ORIGINAL_LOGIN()",
        "SUSER_SNAME()",
        list(`t.type${COLLATE} + N':' + t.name${COLLATE}`, "FROM sys.login_token t WHERE t.usage = N'GRANT OR DENY'"),
        list("p.permission_name", "FROM sys.fn_my_permissions(NULL, N'SERVER') p"),
        n("(SELECT COUNT(*) FROM sys.server_permissions p WHERE p.class = 101 AND p.state IN (N'G', N'W') AND p.grantee_principal_id IN (SELECT t.principal_id FROM sys.login_token t))"),
        `COALESCE((SELECT SUSER_SNAME(d.owner_sid) FROM sys.databases d WHERE d.name = ${literal(source)}), N'')`,
      )};`,
      `USE ${ident(source)};`,
      `${row(
        "USER_NAME()",
        list(`t.type${COLLATE} + N':' + t.name${COLLATE}`, "FROM sys.user_token t WHERE t.usage = N'GRANT OR DENY'"),
        list("p.permission_name", "FROM sys.fn_my_permissions(NULL, N'DATABASE') p"),
        n("(SELECT COUNT(*) FROM sys.database_permissions p WHERE p.class = 4 AND p.state IN (N'G', N'W') AND p.grantee_principal_id IN (SELECT t.principal_id FROM sys.user_token t))"),
      )};`,
    ].join("\n"),
};

/** Server rights the restricted login may have (deny by default): log in, see database names, create copies. */
export const ALLOWED_SERVER = ["CONNECT SQL", "VIEW ANY DATABASE", "CREATE ANY DATABASE"];
/** Rights in the source: db_backupoperator's (BACKUP, CHECKPOINT) and what public has by default. */
export const ALLOWED_DATABASE = ["CONNECT", "BACKUP DATABASE", "BACKUP LOG", "CHECKPOINT", "VIEW ANY COLUMN ENCRYPTION KEY DEFINITION", "VIEW ANY COLUMN MASTER KEY DEFINITION"];
const ALLOWED_ROLES = ["public", "db_backupoperator"];

/** The values of the `wts|...|.` rows in sqlcmd's output. */
export function rows(out: string): string[][] {
  const found: string[][] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^wts\|(.*)\|\.\s*$/.exec(line);
    if (m) found.push(m[1].split("|"));
  }
  return found;
}

/**
 * Why the probe's answer means the login can drop or alter `source`, or null when it cannot. Null
 * only for an answer that says so in full; a row of another shape, a session that is not `user`
 * (13d review B7), or any right outside the allowed sets is a reason.
 */
export function probeVerdict(out: string, user: string, source: string): string | null {
  const r = rows(out);
  const unreadable = `the G1 probe gave an answer wts cannot read (${out.trim().slice(0, 80)})`;
  if (r.length !== 2 || r[0].length !== 6 || r[1].length !== 4 || !/^\d+$/.test(r[0][4]) || !/^\d+$/.test(r[1][3])) return unreadable;
  const [session, login, srvTokens, srvPerms, loginGrants, owner] = r[0];
  const [, dbTokens, dbPerms, userGrants] = r[1];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(session, user) || !same(login, user)) return `the session runs as ${login} (logged in as ${session}), not as ${user}`;
  if (owner === "") return `source database ${source} not found on the server (or the probe could not read it)`;
  if (same(owner, user)) return `${user} owns ${source}`;
  const items = (s: string) => (s === "" ? [] : s.split(","));
  for (const t of items(srvTokens)) if (!same(t, `SQL LOGIN:${user}`) && t !== "SERVER ROLE:public") return `${user} is a member of server role ${t.replace(/^[^:]*:/, "")}`;
  for (const p of items(srvPerms)) if (!ALLOWED_SERVER.includes(p)) return `${user} has the server right ${p}`;
  if (loginGrants !== "0") return `${user} has rights on other logins (IMPERSONATE, ALTER or CONTROL)`;
  const users = items(dbTokens).filter((t) => t.startsWith("SQL USER:"));
  if (users.length !== 1) return `the session in ${source} is not one database user (${dbTokens})`;
  for (const t of items(dbTokens)) if (!t.startsWith("SQL USER:") && !ALLOWED_ROLES.map((x) => `ROLE:${x}`).includes(t)) return `${user} is a member of ${t.replace(/^[^:]*:/, "")} in ${source}`;
  for (const p of items(dbPerms)) if (!ALLOWED_DATABASE.includes(p)) return `${user} has the right ${p} in ${source}`;
  if (userGrants !== "0") return `${user} has rights on other users in ${source} (IMPERSONATE, ALTER or CONTROL)`;
  return null;
}

/** sqlcmd running one batch from stdin inside the container, connected to `database`. Host mode is refused. */
export function sqlcmdCall(conn: Conn, sqlcmd: string, database: string, statement: string): ToolCall {
  if (conn.docker === undefined) throw hostMode();
  return {
    argv: [sqlcmd, "-S", `tcp:127.0.0.1,${conn.dockerPort}`, "-U", conn.info.user, "-d", database, "-C", "-b", "-x", "-r1", "-h", "-1", "-y", "8000", "-l", "30", "-i", "/dev/stdin"],
    env: conn.info.password === undefined ? {} : { SQLCMDPASSWORD: conn.info.password },
    dropEnv: MSSQL_ENV,
    docker: conn.docker,
    dockerTarget: conn.dockerTarget,
    stdin: `${SESSION}\n${statement}\n`,
  };
}

function hostMode(): WtsError {
  return new WtsError("mssql: host mode is not supported by this version of wts; set docker in wts.json to the server's container (its own sqlcmd runs there, nothing is installed on this machine)");
}

/** The sqlcmd path in the container, found once per connection. */
const found = new WeakMap<Conn, string>();
async function sqlcmdPath(conn: Conn): Promise<string> {
  if (conn.docker === undefined) throw hostMode();
  const hit = found.get(conn);
  if (hit) return hit;
  for (const p of SQLCMD_PATHS) {
    try {
      await tools.run({ argv: ["test", "-x", p], docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
      found.set(conn, p);
      return p;
    } catch {
      // try the next path
    }
  }
  throw new WtsError(`sqlcmd not found in container ${conn.docker} (looked for ${SQLCMD_PATHS.join(", ")}). Is it a SQL Server container, and is it running?`);
}

async function query(conn: Conn, database: string, statement: string, timeoutSec = STATEMENT_TIMEOUT_SEC): Promise<string> {
  return tools.run(sqlcmdCall(conn, await sqlcmdPath(conn), database, statement), timeoutSec);
}

const one = (out: string, what: string): string[] => {
  const r = rows(out);
  if (r.length !== 1) throw new Error(`the server gave an answer wts cannot read (${what})`);
  return r[0];
};

/** A directory the server reported: an absolute Linux path (the container's), plain ASCII, no "..". */
function serverDir(dir: string, what: string): string {
  const d = dir.replace(/\/+$/, "");
  if (!/^\/[\x21-\x7e ]*$/.test(dir) || dir.split("/").includes("..")) throw new Error(`the server's ${what} directory ${JSON.stringify(dir)} is not a plain Linux path; wts runs mssql only in a Linux container`);
  return d;
}

/** RESTORE ... MOVE targets: the copy's own files next to the server's data and log files (9). */
export function moves(files: string[][], database: string, dataDir: string, logDir: string): { logical: string; physical: string }[] {
  if (files.length === 0) throw new Error("the source has no files wts can read (sys.database_files)");
  return files.map(([id, type, logical]) => {
    if (!/^\d+$/.test(id ?? "")) throw new Error("the server gave an answer wts cannot read (files)");
    if (type === "ROWS") return { logical, physical: `${dataDir}/${database}${id === "1" ? ".mdf" : `_${id}.ndf`}` };
    if (type === "LOG") return { logical, physical: `${logDir}/${database}_${id}.ldf` };
    throw new WtsError(`the source has a ${type} file (${logical}); wts copies only databases whose files are data and log files`);
  });
}

export const mssql: Dialect = {
  type: "mssql",
  maxNameLength: 128,
  systemDatabases: ["master", "model", "msdb", "tempdb"],
  localHosts: [".", "(local)"],
  createsBySnapshot: true,

  parse(url): ConnInfo {
    const p = parseConnString("mssql", url);
    if (!p) throw new Error("accepted: Server=host,port;Database=...;User Id=...;Password=...;TrustServerCertificate=True");
    if (p.user === "") throw new Error("it names no user (Integrated Security needs host mode, which this version does not support for mssql)");
    return { host: p.host, port: p.port, database: p.database, user: p.user, ...(p.password !== undefined ? { password: p.password } : {}) };
  },

  withDatabase: (url, database) => replaceDatabase(url, database),

  async checkTools(conn) {
    await sqlcmdPath(conn);
    const [major] = one(await query(conn, "master", sql.version()), "version");
    if (!/^\d+$/.test(major) || Number(major) < MIN_MAJOR) throw new WtsError(`mssql: SQL Server ${major} is older than 2019 (15), which wts needs for the server's default backup path`);
  },

  async canDropSource(conn, source) {
    return probeVerdict(await query(conn, "master", sql.probe(source)), conn.info.user, source);
  },

  async exists(conn, database) {
    return one(await query(conn, "master", sql.exists(database)), "exists")[0] !== "0";
  },

  async createDatabase() {
    throw new Error("mssql copies are created by RESTORE (the snapshot)");
  },

  async writeMarker(conn, database, marker) {
    await query(conn, "master", sql.writeMarker(database, marker));
  },

  async readMarker(conn, database) {
    const state = rows(await query(conn, "master", sql.state(database)));
    // A database left RESTORING (a failed restore) cannot be opened: no marker can be read, so it is never dropped (section 10).
    if (state.length !== 1 || state[0][0] !== "ONLINE") return null;
    const r = rows(await query(conn, "master", sql.readMarker(database)));
    return r.length === 1 ? r[0].join("|") : null;
  },

  async snapshot(conn, source, database, timeoutSec, log) {
    const [backupDir, dataDir, logDir] = one(await query(conn, "master", sql.paths()), "paths").map((d, i) => serverDir(d, ["backup", "data", "log"][i]));
    if (one(await query(conn, "master", sql.canAdopt()), "adopt")[0] !== "1") throw new WtsError(`mssql: login ${conn.info.user} cannot run master.dbo.${ADOPT}, which makes it the owner of the copies it restores (README decision 7o); run wts db setup`);
    const targets = moves(rows(await query(conn, "master", sql.files(source))), database, dataDir, logDir);
    // One file per copy, so two worktrees copying the same source never share it; deleted after (9a).
    const bak = `${backupDir}/wts-snapshot-${database}.bak`;
    try {
      log(`BACKUP DATABASE ${source} WITH COPY_ONLY to ${bak} (in container ${conn.docker})`);
      await query(conn, "master", sql.backup(source, bak), timeoutSec);
      log(`RESTORE DATABASE ${database} WITH MOVE (${targets.length} files to ${dataDir}, ${logDir})`);
      await query(conn, "master", sql.restore(database, bak, targets), timeoutSec);
      log(`EXEC master.dbo.${ADOPT} @db = ${database} (${conn.info.user} becomes dbo of its copy)`);
      await query(conn, "master", sql.adopt(database));
    } finally {
      try {
        await tools.run({ argv: ["rm", "-f", "--", bak], docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
      } catch (e) {
        log(`could not delete ${bak} in the container: ${(e as Error).message}`);
      }
    }
  },

  async dropDatabase(conn, database, opts) {
    if (opts.marker === undefined) throw new Error("mssql drops only with the marker just checked (one batch)");
    await query(conn, "master", sql.drop(database, opts.marker, opts.force));
  },

  setup: {
    superuserDefault: "sa",
    async toolVersions(conn) {
      return `sqlcmd ${await sqlcmdPath(conn)} inside ${conn.docker}`;
    },
    async inspect(su, req) {
      return msSetupState(
        await query(su, "master", setupSql.rights()),
        await query(su, "master", setupSql.facts(req.source, req.fromUser)),
        await query(su, "master", setupSql.role(req.role, req.source)),
        await query(su, "master", setupSql.adopt(req.role)),
        su.info.user,
        req.source,
      );
    },
    plan: (state, req) => msSetupPlan(state as MsSetupState, req),
    async execute(su, statement) {
      await query(su, "master", statement);
    },
    warnings: (state, req) => msSetupWarnings(state as MsSetupState, req),
    printSql: (req) => msPrintSql(req),
  },
};

// ---- wts db setup (8b4, G8, decision 7n) -------------------------------------------------------

/** The value of the login marker: an extended property on the login's user in master (7n). */
export function roleMarker(role: string): string {
  return `wts-role:v1:${JSON.stringify({ role, by: "wts db setup" })}`;
}

/** The read-only queries setup runs as the superuser (in master), and the statements it may run (G8 rule 3). */
export const setupSql = {
  /** login|login name|sysadmin|major version. */
  rights: () => `${row("ORIGINAL_LOGIN()", "SUSER_SNAME()", n("IS_SRVROLEMEMBER(N'sysadmin')"), n("SERVERPROPERTY(N'ProductMajorVersion')"))};`,
  /** Source: owner|from login is sysadmin; then, in the source, the roles of the from login's user. */
  facts: (source: string, fromUser: string) =>
    [
      `${row("COALESCE(SUSER_SNAME(d.owner_sid), N'')", n(`COALESCE(IS_SRVROLEMEMBER(N'sysadmin', ${literal(fromUser)}), 0)`))} FROM sys.databases d WHERE d.name = ${literal(source)};`,
      `USE ${ident(source)};`,
      `${row(list("r.name", `FROM sys.database_role_members m JOIN sys.database_principals u ON u.principal_id = m.member_principal_id JOIN sys.database_principals r ON r.principal_id = m.role_principal_id WHERE u.sid = SUSER_SID(${literal(fromUser)})`))};`,
    ].join("\n"),
  /**
   * The login, or no first row: disabled|default database|default language|password hash|server
   * roles|CREATE ANY DATABASE granted|the login marker on its user in master. Then, in the source:
   * the user mapped to the login|principals of that name not mapped to it|roles of the mapped user.
   */
  role: (role: string, source: string) =>
    [
      `${row(
        n("COALESCE(l.is_disabled, 1)"),
        "COALESCE(l.default_database_name, N'')",
        "COALESCE(l.default_language_name, N'')",
        "COALESCE(CONVERT(nvarchar(max), l.password_hash, 1), N'')",
        list("r.name", "FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = sp.principal_id"),
        n("(SELECT COUNT(*) FROM sys.server_permissions p WHERE p.grantee_principal_id = sp.principal_id AND p.class = 100 AND p.permission_name = N'CREATE ANY DATABASE' AND p.state = N'G')"),
        `COALESCE((SELECT CAST(e.value AS nvarchar(4000)) FROM sys.database_principals u JOIN sys.extended_properties e ON e.class = 4 AND e.major_id = u.principal_id AND e.name = N'${ROLE_MARKER_NAME}' WHERE u.sid = sp.sid AND u.name = sp.name), N'')`,
      )} FROM sys.server_principals sp LEFT JOIN sys.sql_logins l ON l.principal_id = sp.principal_id WHERE sp.name = ${literal(role)};`,
      `USE ${ident(source)};`,
      `${row(
        `COALESCE((SELECT u.name FROM sys.database_principals u WHERE u.sid = SUSER_SID(${literal(role)})), N'')`,
        n(`(SELECT COUNT(*) FROM sys.database_principals u WHERE u.name = ${literal(role)} AND (SUSER_SID(${literal(role)}) IS NULL OR u.sid IS NULL OR u.sid <> SUSER_SID(${literal(role)})))`),
        list("r.name", `FROM sys.database_role_members m JOIN sys.database_principals u ON u.principal_id = m.member_principal_id JOIN sys.database_principals r ON r.principal_id = m.role_principal_id WHERE u.sid = SUSER_SID(${literal(role)})`),
      )};`,
    ].join("\n"),

  /**
   * The login, its user in master and the login marker on that user in one transaction (7n). Only
   * a sysadmin, or a principal with ALTER on that user in master, can set it, so a login without it
   * was not made by setup. The password goes inside the statement over the connection (7i).
   */
  createLogin: (role: string, password: string) =>
    [
      "BEGIN TRANSACTION;",
      `CREATE LOGIN ${ident(role)} WITH PASSWORD = ${literal(password)}, DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;`,
      `CREATE USER ${ident(role)} FOR LOGIN ${ident(role)};`,
      `EXEC sys.sp_addextendedproperty @name = N'${ROLE_MARKER_NAME}', @value = ${literal(roleMarker(role))}, @level0type = N'USER', @level0name = ${literal(role)};`,
      "COMMIT TRANSACTION;",
    ].join("\n"),
  enable: (role: string) => `ALTER LOGIN ${ident(role)} ENABLE;`,
  alignDefaults: (role: string) => `ALTER LOGIN ${ident(role)} WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];`,
  alignPassword: (role: string, password: string) => `ALTER LOGIN ${ident(role)} WITH PASSWORD = ${literal(password)};`,
  grantCreateAny: (role: string) => `GRANT CREATE ANY DATABASE TO ${ident(role)};`,
  createUser: (role: string, source: string) => [`USE ${ident(source)};`, `CREATE USER ${ident(role)} FOR LOGIN ${ident(role)};`].join("\n"),
  grantBackup: (role: string, source: string) => [`USE ${ident(source)};`, `ALTER ROLE [db_backupoperator] ADD MEMBER ${ident(role)};`].join("\n"),

  /**
   * The adopt procedure's state (7o), run in master: procedure exists|SHA-256 of its text|signed by
   * the certificate|the certificate's private key (NA = removed, "" = no certificate)|the signer's
   * type when made from that certificate|logins named like the signer|the signer's server rights|its
   * server roles|EXECUTE granted to the role's user.
   */
  adopt: (role: string) =>
    `${row(
      n(`CASE WHEN OBJECT_ID(N'dbo.${ADOPT}', N'P') IS NULL THEN 0 ELSE 1 END`),
      `COALESCE(CONVERT(nvarchar(max), HASHBYTES(N'SHA2_256', OBJECT_DEFINITION(OBJECT_ID(N'dbo.${ADOPT}', N'P'))), 2), N'')`,
      n(`COALESCE(IS_OBJECTSIGNED(N'OBJECT', OBJECT_ID(N'dbo.${ADOPT}', N'P'), N'certificate', (SELECT c.thumbprint FROM sys.certificates c WHERE c.name = N'${ADOPT}')), 0)`),
      `COALESCE((SELECT CAST(c.pvt_key_encryption_type AS nvarchar(10)) FROM sys.certificates c WHERE c.name = N'${ADOPT}'), N'')`,
      `COALESCE((SELECT CAST(p.type AS nvarchar(10)) FROM sys.server_principals p JOIN sys.certificates c ON c.sid = p.sid WHERE p.name = N'${ADOPT_SIGNER}' AND c.name = N'${ADOPT}'), N'')`,
      n(`(SELECT COUNT(*) FROM sys.server_principals p WHERE p.name = N'${ADOPT_SIGNER}')`),
      list(`p.state${COLLATE} + N':' + p.permission_name${COLLATE}`, `FROM sys.server_permissions p JOIN sys.server_principals s ON s.principal_id = p.grantee_principal_id WHERE s.name = N'${ADOPT_SIGNER}'`),
      list("r.name", `FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id JOIN sys.server_principals s ON s.principal_id = m.member_principal_id WHERE s.name = N'${ADOPT_SIGNER}'`),
      n(`(SELECT COUNT(*) FROM sys.database_permissions p JOIN sys.database_principals u ON u.principal_id = p.grantee_principal_id WHERE p.class = 1 AND p.major_id = OBJECT_ID(N'dbo.${ADOPT}', N'P') AND p.permission_name = N'EXECUTE' AND p.state = N'G' AND u.sid = SUSER_SID(${literal(role)}))`),
    )};`,
  /**
   * Decision 7o, in one transaction: the certificate (its key protected by a password used only in
   * this statement), the procedure, its signature, the private key removed (nothing else can ever
   * be signed with it), the login made from the certificate (it cannot log in) and its one right.
   */
  createAdopt: (certPassword: string) =>
    [
      "BEGIN TRANSACTION;",
      `CREATE CERTIFICATE [${ADOPT}] ENCRYPTION BY PASSWORD = ${literal(certPassword)} WITH SUBJECT = N'wts db setup: adopt a restored copy (decision 7o)', EXPIRY_DATE = N'99991231';`,
      `EXEC (${literal(ADOPT_PROC)});`,
      `ADD SIGNATURE TO [dbo].[${ADOPT}] BY CERTIFICATE [${ADOPT}] WITH PASSWORD = ${literal(certPassword)};`,
      `ALTER CERTIFICATE [${ADOPT}] REMOVE PRIVATE KEY;`,
      `CREATE LOGIN [${ADOPT_SIGNER}] FROM CERTIFICATE [${ADOPT}];`,
      `GRANT CONTROL SERVER TO [${ADOPT_SIGNER}];`,
      "COMMIT TRANSACTION;",
    ].join("\n"),
  grantAdopt: (role: string) => `GRANT EXECUTE ON OBJECT::[dbo].[${ADOPT}] TO ${ident(role)};`,
};

/**
 * Decision 7o: the adopt procedure, one line of printable ASCII (sent as one N'' literal, so no line
 * can start with GO). It makes the caller dbo of a database the caller restored (owner in
 * sys.databases) and refuses everything else: a name that is not a plain database name, a session
 * that runs as another login, a system database, a database the caller does not own, a database with
 * database DDL triggers (they would run with the signature's rights). Signed by a certificate whose
 * private key is removed after signing; the login made from that certificate holds CONTROL SERVER
 * (TAKE OWNERSHIP of a database needs CONTROL on it). Setup compares its text by hash.
 */
export const ADOPT_PROC = [
  `CREATE PROCEDURE [dbo].[${ADOPT}] @db nvarchar(256) AS BEGIN`,
  "SET NOCOUNT ON; SET XACT_ABORT ON;",
  "DECLARE @caller sysname = ORIGINAL_LOGIN(); DECLARE @sid varbinary(85) = SUSER_SID(ORIGINAL_LOGIN()); DECLARE @u sysname; DECLARE @n int; DECLARE @q nvarchar(max);",
  `IF @db IS NULL OR LEN(@db) = 0 OR LEN(@db) > 128 OR @db COLLATE Latin1_General_100_BIN2 LIKE N'%[^A-Za-z0-9_$.-]%' BEGIN RAISERROR(N'${ADOPT}: refused: not a plain database name', 16, 1); RETURN 1; END;`,
  `IF @caller IS NULL OR @sid IS NULL OR SUSER_SNAME() <> @caller BEGIN RAISERROR(N'${ADOPT}: refused: the session does not run as the login that connected', 16, 1); RETURN 1; END;`,
  `IF NOT EXISTS (SELECT 1 FROM sys.databases d WHERE d.name = @db AND d.database_id > 4 AND d.name NOT IN (N'master', N'model', N'msdb', N'tempdb') AND d.state = 0 AND d.owner_sid = @sid) BEGIN RAISERROR(N'${ADOPT}: refused: not an online database that the caller restored (system databases never)', 16, 1); RETURN 1; END;`,
  "SET @q = N'SELECT @n = COUNT(*) FROM ' + QUOTENAME(@db) + N'.sys.triggers WHERE parent_class = 0'; EXEC sys.sp_executesql @q, N'@n int OUTPUT', @n = @n OUTPUT;",
  `IF @n <> 0 BEGIN RAISERROR(N'${ADOPT}: refused: the database has database DDL triggers', 16, 1); RETURN 1; END;`,
  "SET @q = N'SELECT @u = name FROM ' + QUOTENAME(@db) + N'.sys.database_principals WHERE sid = @s'; EXEC sys.sp_executesql @q, N'@u sysname OUTPUT, @s varbinary(85)', @u = @u OUTPUT, @s = @sid;",
  "IF @u = N'dbo' RETURN 0;",
  "BEGIN TRANSACTION;",
  "IF @u IS NOT NULL BEGIN SET @q = N'USE ' + QUOTENAME(@db) + N'; DROP USER ' + QUOTENAME(@u) + N';'; EXEC (@q); END;",
  "SET @q = N'ALTER AUTHORIZATION ON DATABASE::' + QUOTENAME(@db) + N' TO ' + QUOTENAME(@caller) + N';'; EXEC (@q);",
  "COMMIT TRANSACTION; RETURN 0; END",
].join(" ");
/** SHA-256 of the procedure text as the server stores it (UTF-16LE), as HASHBYTES(N'SHA2_256', OBJECT_DEFINITION(...)) style 2 gives it. */
export const ADOPT_HASH = crypto.createHash("sha256").update(Buffer.from(ADOPT_PROC, "utf16le")).digest("hex").toUpperCase();
/** Server rights the signer login may hold: CONTROL SERVER (for TAKE OWNERSHIP) and the CONNECT SQL the server may add. */
const SIGNER_RIGHTS = ["G:CONTROL SERVER", "G:CONNECT SQL"];

interface MsLogin {
  disabled: boolean;
  defaultDb: string;
  defaultLanguage: string;
  hash: string;
  serverRoles: string[];
  createAny: boolean;
  marker: string;
}

interface MsSetupState {
  type: "mssql";
  owner: string;
  fromSysadmin: boolean;
  fromRoles: string[];
  login: MsLogin | null;
  /** The user mapped to the login in the source, or "". */
  mapped: string;
  /** Principals in the source named like the role that are not mapped to its login. */
  nameTaken: number;
  mappedRoles: string[];
  adopt: MsAdopt;
}

interface MsAdopt {
  proc: boolean;
  hash: string;
  signed: boolean;
  key: string;
  signerType: string;
  signers: number;
  signerRights: string[];
  signerRoles: string[];
  granted: boolean;
}

/** The answers of the three setup queries, checked for shape; throws when the superuser cannot do setup. */
export function msSetupState(rights: string, facts: string, role: string, adopt: string, suUser: string, source: string): MsSetupState {
  const bad = (what: string) => new WtsError(`wts db setup: the server gave an answer wts cannot read (${what})`);
  const flag = (v: string | undefined, what: string) => {
    if (v !== "0" && v !== "1") throw bad(what);
    return v === "1";
  };
  const items = (s: string) => (s === "" ? [] : s.split(","));
  const r = rows(rights);
  if (r.length !== 1 || r[0].length !== 4) throw bad("rights");
  const [session, login, sysadmin, major] = r[0];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(session, suUser) || !same(login, suUser)) throw new WtsError(`wts db setup: the superuser session runs as ${login} (logged in as ${session}), not as ${suUser}`);
  if (!flag(sysadmin, "rights")) throw new WtsError(`wts db setup: ${suUser} is not a sysadmin; setup needs one for this run (to create the login and grant its rights), and never stores it`);
  if (!/^\d+$/.test(major) || Number(major) < MIN_MAJOR) throw new WtsError(`wts db setup: SQL Server ${major} is older than 2019 (15), which wts needs for the server's default backup path`);
  const f = rows(facts);
  if (f.length === 0) throw new WtsError(`wts db setup: source database ${source} not found on the server`);
  if (f.length !== 2 || f[0].length !== 2 || f[1].length !== 1) throw bad("facts");
  const g = rows(role);
  let lg: MsLogin | null = null;
  let src: string[];
  if (g.length === 2) {
    if (g[0].length !== 7 || !/^\d+$/.test(g[0][5])) throw bad("login");
    const [disabled, defaultDb, defaultLanguage, hash, roles, createAny, marker] = g[0];
    lg = { disabled: flag(disabled, "login"), defaultDb, defaultLanguage, hash, serverRoles: items(roles), createAny: createAny !== "0", marker };
    src = g[1];
  } else if (g.length === 1) src = g[0];
  else throw bad("login");
  if (src.length !== 3 || !/^\d+$/.test(src[1])) throw bad("login in the source");
  const a = rows(adopt);
  if (a.length !== 1 || a[0].length !== 9 || !/^\d+$/.test(a[0][5]) || !/^\d+$/.test(a[0][8])) throw bad("adopt procedure");
  const [proc, hash, signed, key, signerType, signers, signerRights, signerRoles, granted] = a[0];
  const ad: MsAdopt = { proc: flag(proc, "adopt procedure"), hash, signed: flag(signed, "adopt procedure"), key, signerType, signers: Number(signers), signerRights: items(signerRights), signerRoles: items(signerRoles), granted: granted !== "0" };
  return { type: "mssql", owner: f[0][0], fromSysadmin: flag(f[0][1], "facts"), fromRoles: items(f[1][0]), login: lg, mapped: src[0], nameTaken: Number(src[1]), mappedRoles: items(src[2]), adopt: ad };
}

/** SQL Server 2012+ password hash: 0x0200, a 4-byte salt, SHA-512 of the UTF-16LE password and the salt. */
export function mssqlHashMatches(hash: string, password: string): boolean {
  const m = /^0x0200([0-9a-f]{8})([0-9a-f]{128})$/i.exec(hash);
  if (!m) return false;
  const salt = Buffer.from(m[1], "hex");
  const want = Buffer.from(m[2], "hex");
  const got = crypto.createHash("sha512").update(Buffer.concat([Buffer.from(password, "utf16le"), salt])).digest();
  return crypto.timingSafeEqual(got, want);
}

/** 8b4 for mssql: what to create, align and grant (G8: never DROP, REVOKE, ALTER DATABASE, OWNER or AUTHORIZATION). */
export function msSetupPlan(s: MsSetupState, req: SetupRequest): SetupStep[] {
  const { role, source } = req;
  const steps: SetupStep[] = [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const refuse = (why: string) => new WtsError(`wts db setup: login ${role} ${why}; setup never adopts such a login and never revokes anything. Use another login: remove the admin variable (setup then makes wts_${source}) or name another user in it`, 2);
  const adopt = adoptSteps(s.adopt, role);
  if (s.login === null) {
    if (s.nameTaken > 0) throw new WtsError(`wts db setup: a user named ${role} already exists in ${source} and is not mapped to a login wts db setup created, so setup does not use it. Name another user in the admin variable`, 2); // guard:G8.7n
    steps.push({ status: "created", text: `created login ${role} (and its wts login marker in master)`, sql: setupSql.createLogin(role, req.password) });
    steps.push({ status: "granted", text: `granted CREATE ANY DATABASE to ${role}`, sql: setupSql.grantCreateAny(role) });
    steps.push({ status: "created", text: `created user ${role} in ${source}`, sql: setupSql.createUser(role, source) });
    steps.push({ status: "granted", text: `granted db_backupoperator in ${source} to ${role}`, sql: setupSql.grantBackup(role, source) });
    return [...steps, ...adopt];
  }
  const l = s.login;
  // Decision 7n: only a login setup created is ever changed. The admin variable comes from an
  // environment an agent may write, so it could name any existing login; without the marker it is
  // refused before any statement runs, whatever its rights.
  if (l.marker !== roleMarker(role)) throw new WtsError(`wts db setup: login ${role} already exists and was not created by wts db setup (it has no wts login marker), so setup does not change it. Name a login that does not exist yet in the admin variable, or remove the variable so setup creates wts_${source}; a person checks ${role} and drops or renames it if it is a leftover`, 2); // guard:G8.7n
  // G8 rule 4: a marked login that could drop or alter the source is reported, never changed or revoked.
  if (l.serverRoles.length > 0) throw refuse(`is a member of server role ${l.serverRoles.join(", ")}`); // guard:G8.4
  if (same(s.owner, role)) throw refuse(`owns ${source}`); // guard:G8.4
  const extra = s.mappedRoles.filter((r) => r !== "db_backupoperator");
  if (extra.length > 0) throw refuse(`is a member of ${extra.join(", ")} in ${source}`); // guard:G8.4
  if (s.mapped !== "" && !same(s.mapped, role)) throw refuse(`is mapped to user ${s.mapped} in ${source}, not to a user of its own name`);
  if (s.mapped === "" && s.nameTaken > 0) throw refuse(`has no user in ${source}, and a user named ${role} there belongs to another login`);

  const changed: string[] = [];
  if (l.disabled) steps.push({ status: "aligned", text: `enabled login ${role}`, sql: setupSql.enable(role) }), changed.push("enabled");
  if (!same(l.defaultDb, "master") || !same(l.defaultLanguage, "us_english")) steps.push({ status: "aligned", text: `aligned login ${role}: default database master, language us_english`, sql: setupSql.alignDefaults(role) }), changed.push("defaults");
  if (!mssqlHashMatches(l.hash, req.password)) steps.push({ status: "aligned", text: `aligned the password of ${role}`, sql: setupSql.alignPassword(role, req.password) }), changed.push("password");
  if (changed.length === 0) steps.push({ status: "unchanged", text: `unchanged login ${role} (enabled, default database and language, password)` });
  steps.push(l.createAny ? { status: "unchanged", text: `unchanged CREATE ANY DATABASE of ${role}` } : { status: "granted", text: `granted CREATE ANY DATABASE to ${role}`, sql: setupSql.grantCreateAny(role) });
  steps.push(s.mapped !== "" ? { status: "unchanged", text: `unchanged user ${role} in ${source}` } : { status: "created", text: `created user ${role} in ${source}`, sql: setupSql.createUser(role, source) });
  steps.push(s.mappedRoles.includes("db_backupoperator") ? { status: "unchanged", text: `unchanged db_backupoperator of ${role} in ${source}` } : { status: "granted", text: `granted db_backupoperator in ${source} to ${role}`, sql: setupSql.grantBackup(role, source) });
  return [...steps, ...adopt];
}

/**
 * Decision 7o: the adopt procedure is created when none of its three objects exists, left alone
 * when all three are exactly what this version creates, and refused otherwise (before any statement
 * runs): setup never alters, re-signs or drops them; a person checks.
 */
function adoptSteps(a: MsAdopt, role: string): SetupStep[] {
  const grant: SetupStep = a.granted ? { status: "unchanged", text: `unchanged EXECUTE on ${ADOPT} of ${role}` } : { status: "granted", text: `granted EXECUTE on ${ADOPT} to ${role}`, sql: setupSql.grantAdopt(role) };
  if (!a.proc && a.key === "" && a.signers === 0) {
    const certPassword = `Aa1-${crypto.randomBytes(24).toString("hex")}`;
    return [{ status: "created", text: `created procedure master.dbo.${ADOPT}, signed by certificate ${ADOPT} (private key removed) and its login ${ADOPT_SIGNER}`, sql: setupSql.createAdopt(certPassword) }, grant];
  }
  const why = !a.proc
    ? "the procedure is missing"
    : a.hash !== ADOPT_HASH
      ? "its text differs"
      : !a.signed
        ? `it is not signed by certificate ${ADOPT}`
        : a.key !== "NA"
          ? `certificate ${ADOPT} still has a private key, or is missing`
          : a.signers !== 1 || a.signerType !== "C"
            ? `login ${ADOPT_SIGNER} is missing or not the one made from certificate ${ADOPT}`
            : a.signerRoles.length > 0
              ? `login ${ADOPT_SIGNER} is in server role ${a.signerRoles.join(", ")}`
              : !a.signerRights.includes("G:CONTROL SERVER") || a.signerRights.some((r) => !SIGNER_RIGHTS.includes(r))
                ? `login ${ADOPT_SIGNER} has the server rights ${a.signerRights.join(", ") || "(none)"}`
                : null;
  if (why) throw new WtsError(`wts db setup: the adopt procedure in master is not the one this version of wts creates (${why}), so setup does not change it. A person checks procedure master.dbo.${ADOPT}, certificate ${ADOPT} and login ${ADOPT_SIGNER} (README decision 7o)`, 2); // guard:G8.7o
  return [{ status: "unchanged", text: `unchanged procedure master.dbo.${ADOPT} (same text, signed, no private key, ${ADOPT_SIGNER} holds only CONTROL SERVER)` }, grant];
}

/** 8b7: the `from` login can drop the source outside wts; read-only. */
export function msSetupWarnings(s: MsSetupState, req: SetupRequest): string[] {
  const how = s.fromSysadmin ? "is a sysadmin" : s.owner.toLowerCase() === req.fromUser.toLowerCase() ? `owns ${req.source}` : s.fromRoles.includes("db_owner") ? `is a member of db_owner in ${req.source}` : null;
  return how ? [`login ${req.fromUser} ${how}, so anything holding ${req.fromEnv} can drop it outside wts (README "Hardening")`] : [];
}

/** --print-sql: every statement, in order, with the condition it runs under. */
export function msPrintSql(req: Omit<SetupRequest, "password">): string[] {
  const { role, source } = req;
  const pw = "<password from the admin variable, or generated>";
  return [
    "-- read-only, as the superuser (in master):",
    setupSql.rights(),
    setupSql.facts(source, req.fromUser),
    setupSql.role(role, source),
    `-- when login ${role} does not exist (created with its wts login marker, in one transaction):`,
    setupSql.createLogin(role, pw),
    `-- when it exists, carries the wts login marker and is disabled (a login without the marker, in a server role, owning ${source} or in another role there is refused, never changed):`,
    setupSql.enable(role),
    "-- when its default database or language is not master / us_english:",
    setupSql.alignDefaults(role),
    "-- when its password is not the one in the admin variable (or the generated one):",
    setupSql.alignPassword(role, pw),
    "-- when not granted yet:",
    setupSql.grantCreateAny(role),
    `-- when it has no user in ${source}:`,
    setupSql.createUser(role, source),
    `-- when that user is not in db_backupoperator:`,
    setupSql.grantBackup(role, source),
    `-- read-only: the adopt procedure (decision 7o):`,
    setupSql.adopt(role),
    `-- when none of procedure ${ADOPT}, certificate ${ADOPT} and login ${ADOPT_SIGNER} exists (all three exactly as below: unchanged; anything else: refused, never changed):`,
    setupSql.createAdopt("<one-time password, generated, used only in this statement>"),
    "-- when not granted yet:",
    setupSql.grantAdopt(role),
    `-- then, as ${role} (the same probe create runs); it must say "cannot drop":`,
    sql.probe(source),
  ];
}
