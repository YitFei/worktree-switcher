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
// - decision 7p: the restricted login cannot BACKUP, RESTORE, ATTACH or create a database itself
//   (13h review B1, B2). It holds only EXECUTE on two certificate-signed procedures setup makes in
//   master: wts_clone_v1 copies the source recorded for the login to a copy with server-chosen file
//   names and gives the login a user there (never dbo), and wts_drop_v1 drops only a copy
//   wts_clone_v1 made for that login, with the marker wts just checked.
import crypto from "node:crypto";
import { WtsError } from "../errors.js";
import { isDatabaseName, parseConnString, replaceDatabase } from "./conn-string.js";
import type { Conn, ConnInfo, Dialect, ProbeOptions, SetupRequest, SetupStep } from "./dialect.js";
import { roleMarker } from "./guards.js";
import { tools, type ToolCall } from "./run-tool.js";

/** Seconds for one statement batch (catalog reads, marker, drop). The clone gets the resource's timeout. */
const STATEMENT_TIMEOUT_SEC = 60;
/** sqlcmd in the server's image: tools18 (2022 CU14 / 2019 CU28 and later), then the older path (9). */
export const SQLCMD_PATHS = ["/opt/mssql-tools18/bin/sqlcmd", "/opt/mssql-tools/bin/sqlcmd"] as const;
/** Inherited variables sqlcmd or the ODBC driver read; dropped on the host (the container's are cleared by docker.ts). */
const MSSQL_ENV = /^(SQLCMD|ODBC)/i;
/** SQL Server 2019 (15) has SERVERPROPERTY('InstanceDefaultBackupPath') (9a). */
const MIN_MAJOR = 15;
/** Extended properties: the copy marker (6c), the clone record (7p), the login marker (7n), the login's source (7p). */
const MARKER_NAME = "wts_owner";
const CLONE_NAME = "wts_clone";
const ROLE_MARKER_NAME = "wts_role";
const SOURCE_NAME = "wts_source";
/** T-SQL: 1 when cross-database ownership chaining is on for the server or for database `db` (review B3). */
const chainingOn = (db: string) =>
  `CASE WHEN EXISTS (SELECT 1 FROM sys.configurations c WHERE c.name = N'cross db ownership chaining' AND CAST(c.value_in_use AS int) = 1) OR EXISTS (SELECT 1 FROM sys.databases d WHERE d.name = ${db} AND d.is_db_chaining_on = 1) THEN 1 ELSE 0 END`;
/** The recorded source's property name on wts_clone_v1 for the login whose SID is `sid` (T-SQL). */
const sourceKey = (sid: string) => `N'${SOURCE_NAME}:' + CONVERT(nvarchar(200), ${sid}, 1)`;
/** Decision 7p: the two procedures in master, the certificate that signs both, and the login made from it. */
export const CLONE = "wts_clone_v1";
export const DROP = "wts_drop_v1";
export const CERT = "wts_clone_v1";
export const SIGNER = "wts_clone_v1_signer";
/** The disabled login that owns every copy (review B3): never the source's owner, so no ownership chain reaches the source. */
export const OWNER = "wts_clone_v1_owner";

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
  /** Whether this login may run both procedures (7p); checked before the clone, so a server without setup is named. */
  canClone: () => `${row(...[CLONE, DROP].map((p) => n(`COALESCE(HAS_PERMS_BY_NAME(N'master.dbo.${p}', N'OBJECT', N'EXECUTE'), 0)`)))};`,
  /** 7p: BACKUP of the recorded source, RESTORE as `copy`, a user for the caller, the marker; one call, no path from wts. */
  clone: (source: string, copy: string, marker: string) => `EXEC [master].[dbo].[${CLONE}] @source = ${literal(source)}, @copy = ${literal(copy)}, @marker = ${literal(marker)};`,
  /** 7p: the marker check and the drop in one call, only for a copy wts_clone_v1 made for this login (6c). */
  drop: (db: string, marker: string, force: boolean) => `EXEC [master].[dbo].[${DROP}] @db = ${literal(db)}, @marker = ${literal(marker)}, @force = ${force ? 1 : 0};`,
  /**
   * G1 probe (6a), two rows. Server: login|login name|server tokens|server rights|grants on logins|owner of the source.
   * Source: can open it|user|database tokens|database rights|grants on users (all empty when it cannot open it).
   * Run as the role, in master.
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
        n(chainingOn(literal(source))),
      )};`,
      `IF HAS_DBACCESS(${literal(source)}) = 1 EXEC (${literal(
        `USE ${ident(source)}; ${row(
          "N'1'",
          "USER_NAME()",
          list(`t.type${COLLATE} + N':' + t.name${COLLATE}`, "FROM sys.user_token t WHERE t.usage = N'GRANT OR DENY'"),
          list("p.permission_name", "FROM sys.fn_my_permissions(NULL, N'DATABASE') p"),
          n("(SELECT COUNT(*) FROM sys.database_permissions p WHERE p.class = 4 AND p.state IN (N'G', N'W') AND p.grantee_principal_id IN (SELECT t.principal_id FROM sys.user_token t))"),
        )};`,
      )});`,
      `ELSE ${row("N'0'", "N''", "N''", "N''", "N'0'")};`,
    ].join("\n"),
};

/** Server rights the restricted login may have (deny by default): log in and see database names; nothing that creates a database (7p). */
export const ALLOWED_SERVER = ["CONNECT SQL", "VIEW ANY DATABASE"];
/** Rights in the source, when it can open it at all (guest): what public has by default. No BACKUP (review B2). */
export const ALLOWED_DATABASE = ["CONNECT", "VIEW ANY COLUMN ENCRYPTION KEY DEFINITION", "VIEW ANY COLUMN MASTER KEY DEFINITION"];
const ALLOWED_ROLES = ["public"];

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
/** Review B3: with ownership chaining on, a procedure in a copy could reach the source without a permission check. */
export function chainingReason(source: string): string {
  return `cross-database ownership chaining is on (the server option 'cross db ownership chaining', or DB_CHAINING on ${source}), so a procedure in a copy could change ${source} (README 7p, review B3); turn it off`;
}

export function probeVerdict(out: string, user: string, source: string, opts: ProbeOptions = {}): string | null {
  const r = rows(out);
  const unreadable = `the G1 probe gave an answer wts cannot read (${out.trim().slice(0, 80)})`;
  if (r.length !== 2 || r[0].length !== 7 || r[1].length !== 5 || !/^\d+$/.test(r[0][4]) || !/^[01]$/.test(r[0][6]) || !/^[01]$/.test(r[1][0]) || !/^\d+$/.test(r[1][4])) return unreadable;
  const [session, login, srvTokens, srvPerms, loginGrants, owner, chaining] = r[0];
  const [access, dbUser, dbTokens, dbPerms, userGrants] = r[1];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(session, user) || !same(login, user)) return `the session runs as ${login} (logged in as ${session}), not as ${user}`;
  // Review M12, at drop: a source the login cannot find has no owner to compare (an owner always
  // sees its database). Chaining, the server rights and, when the login can open the source, its
  // rights there are still checked below.
  if (owner === "" && opts.missingSource !== "pass") return `source database ${source} not found on the server (or the probe could not read it)`;
  if (same(owner, user)) return `${user} owns ${source}`;
  if (chaining === "1") return chainingReason(source); // guard:G1.B3
  const items = (s: string) => (s === "" ? [] : s.split(","));
  for (const t of items(srvTokens)) if (!same(t, `SQL LOGIN:${user}`) && t !== "SERVER ROLE:public") return `${user} is a member of server role ${t.replace(/^[^:]*:/, "")}`;
  for (const p of items(srvPerms)) if (!ALLOWED_SERVER.includes(p)) return `${user} has the server right ${p}`;
  if (loginGrants !== "0") return `${user} has rights on other logins (IMPERSONATE, ALTER or CONTROL)`;
  if (access === "0") return dbUser === "" && dbTokens === "" && dbPerms === "" && userGrants === "0" ? null : unreadable;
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

/**
 * The backup file the clone procedure names (`<backup dir>/wts-clone-<copy>-<guid>.bak`), when the
 * answer has exactly that shape: an absolute Linux path of printable ASCII without "..", or null.
 */
export function cloneBackupFile(out: string, copy: string): string | null {
  const r = rows(out);
  if (r.length !== 1 || r[0].length !== 2) return null;
  const file = r[0][0];
  const name = `wts-clone-${copy}-`;
  const base = file.slice(file.lastIndexOf("/") + 1);
  if (!/^\/[\x21-\x7e]*$/.test(file) || file.split("/").includes("..") || !base.startsWith(name) || !/^[0-9a-f-]{36}\.bak$/.test(base.slice(name.length))) return null;
  return file;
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

  async canDropSource(conn, source, opts) {
    return probeVerdict(await query(conn, "master", sql.probe(source)), conn.info.user, source, opts);
  },

  async exists(conn, database) {
    return one(await query(conn, "master", sql.exists(database)), "exists")[0] !== "0";
  },

  async createDatabase() {
    throw new Error("mssql copies are created by the clone procedure (the snapshot)");
  },

  async writeMarker() {
    throw new Error("mssql: the clone procedure writes the marker (README 7p)");
  },

  async readMarker(conn, database) {
    const state = rows(await query(conn, "master", sql.state(database)));
    // A database left RESTORING (a failed restore) cannot be opened: no marker can be read, so it is never dropped (section 10).
    if (state.length !== 1 || state[0][0] !== "ONLINE") return null;
    const r = rows(await query(conn, "master", sql.readMarker(database)));
    return r.length === 1 ? r[0].join("|") : null;
  },

  async snapshot(conn, source, database, timeoutSec, log, marker) {
    if (marker === undefined) throw new Error("mssql: the clone procedure needs the marker (createsBySnapshot)");
    const can = one(await query(conn, "master", sql.canClone()), "clone");
    if (can.join(",") !== "1,1") throw new WtsError(`mssql: login ${conn.info.user} cannot run master.dbo.${CLONE} and master.dbo.${DROP}, which copy and drop for it (README decision 7p); run wts db setup`);
    log(`EXEC master.dbo.${CLONE} @source = ${source}, @copy = ${database} (in container ${conn.docker}: BACKUP to the server's backup directory, RESTORE with the server's file names, a user for ${conn.info.user}, the marker)`);
    // The procedure names its backup file, also when RESTORE failed (a row before the error); only the
    // server's sysadmin could delete it from T-SQL (xp_delete_file, verified in CI), so wts removes it (9a).
    const remove = async (bak: string | null, text: string) => {
      if (bak === null) return log(`the clone procedure did not name its backup file in the expected form; nothing deleted (${text.trim().slice(0, 120)})`);
      try {
        await tools.run({ argv: ["rm", "-f", "--", bak], docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
      } catch (e) {
        log(`could not delete ${bak} in the container: ${(e as Error).message}`);
      }
    };
    let out: string;
    try {
      out = await query(conn, "master", sql.clone(source, database, marker), timeoutSec);
    } catch (e) {
      const m = /(?:^|\s)(wts\|\/[^|\s]*\|0\|\.)(?=\s|$)/.exec((e as Error).message);
      if (m) await remove(cloneBackupFile(m[1], database), m[1]);
      throw e;
    }
    await remove(cloneBackupFile(out, database), out);
  },

  async dropDatabase(conn, database, opts) {
    if (opts.marker === undefined) throw new Error("mssql drops only with the marker just checked (one call)");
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
        await query(su, "master", setupSql.procs(req.role)),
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

// ---- decision 7p: the clone and drop procedures ------------------------------------------------

const BIN = "COLLATE Latin1_General_100_BIN2";
const SYSTEM = "(N'master', N'model', N'msdb', N'tempdb')";
const refusal = (proc: string, why: string) => {
  if (!/^[\x20-\x7e]*$/.test(why) || /['%]/.test(why)) throw new Error(`refusal text must be plain ASCII without ' or %: ${why}`); // a quote would end the T-SQL literal
  return `BEGIN RAISERROR(N'${proc}: refused: ${why}', 16, 1); RETURN 1; END;`;
};
/** The checks both procedures start with: plain names, and a session that runs as the login that connected. */
const plainName = (v: string) => `${v} IS NULL OR LEN(${v}) = 0 OR LEN(${v}) > 128 OR ${v} ${BIN} LIKE N'%[^A-Za-z0-9_$.-]%'`;
const SESSION_CHECK = (proc: string) => `IF @caller IS NULL OR @sid IS NULL OR SUSER_SNAME() <> @caller ${refusal(proc, "the session does not run as the login that connected")}`;
const RECORDED_SOURCE = `SELECT @rec = CAST(e.value AS nvarchar(256)) FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = @@PROCID AND e.minor_id = 0 AND e.name = ${sourceKey("@sid")};`;

/**
 * wts_clone_v1 (7p), one line of printable ASCII (sent as one N'' literal, so no line can start
 * with GO). It takes no path: the backup file is `<InstanceDefaultBackupPath>/wts-clone-<copy>-<guid>.bak`
 * (a new name, so it never overwrites a file), the copy's files are `<data>/<copy>.mdf`,
 * `<data>/<copy>_<id>.ndf` and `<log>/<copy>_<id>.ldf` (RESTORE without REPLACE never overwrites an
 * existing file). It refuses odd names, a session that runs as another login, any source other than
 * the one setup recorded for the login, a system database or a database snapshot as source, a copy
 * name that is taken, and a source with files that are not data or log files. After RESTORE it
 * writes the clone record and the marker on the copy, removes a user of the caller's SID copied from
 * the source, and creates the caller's user: db_datareader, db_datawriter, db_ddladmin and EXECUTE,
 * REFERENCES, VIEW DEFINITION (never dbo or db_owner, which could BACKUP the copy to any path). The roles
 * and grants run as the copy's dbo (EXECUTE AS USER, then REVERT): adding a member to a fixed role
 * needs db_owner, which CONTROL SERVER does not give (verified in CI: Msg 15151).
 * The copy is owned by the disabled login wts_clone_v1_owner, never the source's owner, so no ownership
 * chain reaches the source even if chaining is turned on later; with chaining on it refuses (review B3).
 * A caller that owns the source or is dbo there is refused before anything is copied. Last, it returns the path of its backup file, also before rethrowing a failed BACKUP or RESTORE, and
 * returns the file's path, so wts can remove it when that did not work.
 */
export const CLONE_PROC = [
  `CREATE PROCEDURE [dbo].[${CLONE}] @source nvarchar(256), @copy nvarchar(256), @marker nvarchar(4000) AS BEGIN`,
  "SET NOCOUNT ON; SET XACT_ABORT ON;",
  "DECLARE @caller sysname = ORIGINAL_LOGIN(); DECLARE @sid varbinary(85) = SUSER_SID(ORIGINAL_LOGIN()); DECLARE @t nchar(1) = NCHAR(39); DECLARE @rec nvarchar(256); DECLARE @dir nvarchar(4000); DECLARE @data nvarchar(4000); DECLARE @log nvarchar(4000); DECLARE @bak nvarchar(4000); DECLARE @moves nvarchar(max); DECLARE @u sysname; DECLARE @q nvarchar(max); DECLARE @clone nvarchar(400); DECLARE @owner sysname;",
  "DECLARE @files TABLE (id int, kind nvarchar(60), name nvarchar(128));",
  `IF ${plainName("@source")} OR ${plainName("@copy")} OR @marker IS NULL OR LEN(@marker) = 0 OR @marker ${BIN} LIKE N'%[^ -~]%' ${refusal(CLONE, "not plain database names, or a marker that is not printable ASCII")}`,
  SESSION_CHECK(CLONE),
  RECORDED_SOURCE,
  `IF @rec IS NULL OR @rec ${BIN} <> @source ${BIN} ${refusal(CLONE, "not the source wts db setup recorded for this login")}`,
  `IF NOT EXISTS (SELECT 1 FROM sys.databases d WHERE d.name = @source AND d.database_id > 4 AND d.name NOT IN ${SYSTEM} AND d.state = 0 AND d.source_database_id IS NULL) ${refusal(CLONE, "the source is not an online user database")}`,
  `IF ${chainingOn("@source")} = 1 ${refusal(CLONE, "cross-database ownership chaining is on (the server option, or DB_CHAINING on the source), so a copy could reach the source; turn it off")}`,
  `SELECT @owner = SUSER_SNAME(d.owner_sid) FROM sys.databases d WHERE d.name = @source; IF @owner IS NULL ${refusal(CLONE, "the owner of the source is not a login")}`,
  `IF SUSER_ID(N'${OWNER}') IS NULL OR @owner = N'${OWNER}' ${refusal(CLONE, "the owner login of the copies is missing or owns the source")}`,
  "SET @q = N'SELECT @u = name FROM ' + QUOTENAME(@source) + N'.sys.database_principals WHERE sid = @s'; EXEC sys.sp_executesql @q, N'@u sysname OUTPUT, @s varbinary(85)', @u = @u OUTPUT, @s = @sid;",
  `IF @u = N'dbo' OR @owner = @caller ${refusal(CLONE, "the caller owns the source")}`,
  `IF DB_ID(@copy) IS NOT NULL OR @copy IN ${SYSTEM} OR @copy = @source ${refusal(CLONE, "the copy name is taken")}`,
  "SET @dir = CAST(SERVERPROPERTY(N'InstanceDefaultBackupPath') AS nvarchar(4000)); SET @data = CAST(SERVERPROPERTY(N'InstanceDefaultDataPath') AS nvarchar(4000)); SET @log = CAST(SERVERPROPERTY(N'InstanceDefaultLogPath') AS nvarchar(4000));",
  `IF @dir IS NULL OR @data IS NULL OR @log IS NULL OR LEFT(@dir, 1) <> N'/' OR LEFT(@data, 1) <> N'/' OR LEFT(@log, 1) <> N'/' ${refusal(CLONE, "the server directories are not Linux paths")}`,
  "IF RIGHT(@dir, 1) <> N'/' SET @dir = @dir + N'/'; IF RIGHT(@data, 1) <> N'/' SET @data = @data + N'/'; IF RIGHT(@log, 1) <> N'/' SET @log = @log + N'/';",
  "SET @bak = @dir + N'wts-clone-' + @copy + N'-' + LOWER(CONVERT(nvarchar(36), NEWID())) + N'.bak';",
  "SET @q = N'SELECT f.file_id, f.type_desc, f.name FROM ' + QUOTENAME(@source) + N'.sys.database_files f'; INSERT @files EXEC (@q);",
  `IF NOT EXISTS (SELECT 1 FROM @files) OR EXISTS (SELECT 1 FROM @files WHERE kind NOT IN (N'ROWS', N'LOG')) ${refusal(CLONE, "the source has files other than data and log files")}`,
  "SELECT @moves = STRING_AGG(CAST(N'MOVE N' + @t + REPLACE(name, @t, @t + @t) + @t + N' TO N' + @t + REPLACE(CASE WHEN kind = N'LOG' THEN @log + @copy + N'_' + CAST(id AS nvarchar(10)) + N'.ldf' WHEN id = 1 THEN @data + @copy + N'.mdf' ELSE @data + @copy + N'_' + CAST(id AS nvarchar(10)) + N'.ndf' END, @t, @t + @t) + @t AS nvarchar(max)), N', ') FROM @files;",
  "BEGIN TRY",
  "BACKUP DATABASE @source TO DISK = @bak WITH COPY_ONLY, INIT, FORMAT;",
  "SET @q = N'RESTORE DATABASE ' + QUOTENAME(@copy) + N' FROM DISK = N' + @t + REPLACE(@bak, @t, @t + @t) + @t + N' WITH ' + @moves + N', RECOVERY;'; EXEC (@q);",
  "END TRY BEGIN CATCH SELECT N'wts|' + @bak + N'|0|.'; THROW; END CATCH;",
  `SET @q = N'ALTER AUTHORIZATION ON DATABASE::' + QUOTENAME(@copy) + N' TO [${OWNER}];'; EXEC (@q);`,
  `SET @clone = N'wts-clone:v1:' + CONVERT(nvarchar(200), @sid, 1) + N':' + @source;`,
  `SET @q = N'USE ' + QUOTENAME(@copy) + N'; IF EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0 AND name = N''${MARKER_NAME}'') EXEC sys.sp_dropextendedproperty @name = N''${MARKER_NAME}''; IF EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0 AND name = N''${CLONE_NAME}'') EXEC sys.sp_dropextendedproperty @name = N''${CLONE_NAME}''; EXEC sys.sp_addextendedproperty @name = N''${CLONE_NAME}'', @value = @c; EXEC sys.sp_addextendedproperty @name = N''${MARKER_NAME}'', @value = @m;'; EXEC sys.sp_executesql @q, N'@m nvarchar(4000), @c nvarchar(400)', @m = @marker, @c = @clone;`,
  "SET @q = N'USE ' + QUOTENAME(@copy) + N'; ' + CASE WHEN @u IS NULL THEN N'' ELSE N'DROP USER ' + QUOTENAME(@u) + N'; ' END + N'CREATE USER ' + QUOTENAME(@caller) + N' FOR LOGIN ' + QUOTENAME(@caller) + N' WITH DEFAULT_SCHEMA = [dbo]; EXECUTE AS USER = N''dbo''; ALTER ROLE [db_datareader] ADD MEMBER ' + QUOTENAME(@caller) + N'; ALTER ROLE [db_datawriter] ADD MEMBER ' + QUOTENAME(@caller) + N'; ALTER ROLE [db_ddladmin] ADD MEMBER ' + QUOTENAME(@caller) + N'; GRANT EXECUTE, REFERENCES, VIEW DEFINITION TO ' + QUOTENAME(@caller) + N'; REVERT;'; EXEC (@q);",
  "SELECT N'wts|' + @bak + N'|1|.'; RETURN 0; END",
].join(" ");

/**
 * wts_drop_v1 (7p): drops `@db` only when it is a copy wts_clone_v1 made for the calling login (its
 * clone record names the caller's SID) and its marker is still exactly `@marker`, never the source
 * setup recorded for any login, a system database or a database snapshot. `@force` closes other
 * sessions first (SINGLE_USER), as postgres's WITH (FORCE).
 */
export const DROP_PROC = [
  `CREATE PROCEDURE [dbo].[${DROP}] @db nvarchar(256), @marker nvarchar(4000), @force bit AS BEGIN`,
  "SET NOCOUNT ON; SET XACT_ABORT ON;",
  "DECLARE @caller sysname = ORIGINAL_LOGIN(); DECLARE @sid varbinary(85) = SUSER_SID(ORIGINAL_LOGIN()); DECLARE @o nvarchar(4000); DECLARE @c nvarchar(400); DECLARE @p nvarchar(400); DECLARE @q nvarchar(max);",
  `IF ${plainName("@db")} OR @marker IS NULL ${refusal(DROP, "not a plain database name")}`,
  SESSION_CHECK(DROP),
  `IF EXISTS (SELECT 1 FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = OBJECT_ID(N'dbo.${CLONE}') AND e.minor_id = 0 AND e.name LIKE N'${SOURCE_NAME}[:]%' AND CAST(e.value AS nvarchar(256)) = @db) ${refusal(DROP, "it is a source database")}`,
  `IF NOT EXISTS (SELECT 1 FROM sys.databases d WHERE d.name = @db AND d.database_id > 4 AND d.name NOT IN ${SYSTEM} AND d.state = 0 AND d.source_database_id IS NULL) ${refusal(DROP, "not an online user database")}`,
  `SET @q = N'SELECT @o = CAST(e.value AS nvarchar(4000)) FROM ' + QUOTENAME(@db) + N'.sys.extended_properties e WHERE e.class = 0 AND e.name = N''${MARKER_NAME}''; SELECT @c = CAST(e.value AS nvarchar(400)) FROM ' + QUOTENAME(@db) + N'.sys.extended_properties e WHERE e.class = 0 AND e.name = N''${CLONE_NAME}'''; EXEC sys.sp_executesql @q, N'@o nvarchar(4000) OUTPUT, @c nvarchar(400) OUTPUT', @o = @o OUTPUT, @c = @c OUTPUT;`,
  "SET @p = N'wts-clone:v1:' + CONVERT(nvarchar(200), @sid, 1) + N':';",
  `IF @c IS NULL OR LEFT(@c, LEN(@p)) ${BIN} <> @p ${BIN} ${refusal(DROP, "not a copy wts made for this login")}`,
  `IF @o IS NULL OR @o ${BIN} <> @marker ${BIN} BEGIN RAISERROR(N'wts: the marker of the database changed after it was checked; nothing was dropped', 16, 1); RETURN 1; END;`,
  "IF @force = 1 BEGIN SET @q = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE;'; EXEC (@q); END;",
  "SET @q = N'DROP DATABASE ' + QUOTENAME(@db) + N';'; EXEC (@q); RETURN 0; END",
].join(" ");

const hash = (text: string) => crypto.createHash("sha256").update(Buffer.from(text, "utf16le")).digest("hex").toUpperCase();
/** SHA-256 of each procedure's text as the server stores it (UTF-16LE), as HASHBYTES(N'SHA2_256', OBJECT_DEFINITION(...)) style 2 gives it. */
export const CLONE_HASH = hash(CLONE_PROC);
export const DROP_HASH = hash(DROP_PROC);
/** Server rights the signer login may hold: CONTROL SERVER (BACKUP, RESTORE, CREATE USER and DROP in any database) and the CONNECT SQL the server adds. */
const SIGNER_RIGHTS = ["G:CONTROL SERVER", "G:CONNECT SQL"];

// ---- wts db setup (8b4, G8, decisions 7n and 7p) -----------------------------------------------

/** The read-only queries setup runs as the superuser (in master), and the statements it may run (G8 rule 3). */
export const setupSql = {
  /** login|login name|sysadmin|major version. */
  rights: () => `${row("ORIGINAL_LOGIN()", "SUSER_SNAME()", n("IS_SRVROLEMEMBER(N'sysadmin')"), n("SERVERPROPERTY(N'ProductMajorVersion')"))};`,
  /** Source: owner|from login is sysadmin; then, in the source, the roles of the from login's user. */
  facts: (source: string, fromUser: string) =>
    [
      `${row("COALESCE(SUSER_SNAME(d.owner_sid), N'')", n(`COALESCE(IS_SRVROLEMEMBER(N'sysadmin', ${literal(fromUser)}), 0)`), n(chainingOn(literal(source))))} FROM sys.databases d WHERE d.name = ${literal(source)};`,
      `USE ${ident(source)};`,
      `${row(list("r.name", `FROM sys.database_role_members m JOIN sys.database_principals u ON u.principal_id = m.member_principal_id JOIN sys.database_principals r ON r.principal_id = m.role_principal_id WHERE u.sid = SUSER_SID(${literal(fromUser)})`))};`,
    ].join("\n"),
  /**
   * The login, or no first row: disabled|default database|default language|password hash|server
   * roles|server rights other than CONNECT SQL|the login marker (on its user in master)|the recorded
   * source (on wts_clone_v1, "" before it exists). Then, in the source: the user mapped to the login, or "".
   */
  role: (role: string, source: string) =>
    [
      `${row(
        n("COALESCE(l.is_disabled, 1)"),
        "COALESCE(l.default_database_name, N'')",
        "COALESCE(l.default_language_name, N'')",
        "COALESCE(CONVERT(nvarchar(max), l.password_hash, 1), N'')",
        list("r.name", "FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = sp.principal_id"),
        list("p.permission_name", "FROM sys.server_permissions p WHERE p.grantee_principal_id = sp.principal_id AND p.state IN (N'G', N'W') AND p.permission_name <> N'CONNECT SQL'"),
        `COALESCE((SELECT CAST(e.value AS nvarchar(4000)) FROM sys.database_principals u JOIN sys.extended_properties e ON e.class = 4 AND e.major_id = u.principal_id AND e.name = N'${ROLE_MARKER_NAME}' WHERE u.sid = sp.sid AND u.name = sp.name), N'')`,
        `COALESCE((SELECT CAST(e.value AS nvarchar(256)) FROM sys.extended_properties e WHERE e.class = 1 AND e.major_id = OBJECT_ID(N'dbo.${CLONE}', N'P') AND e.minor_id = 0 AND e.name = ${sourceKey("sp.sid")}), N'')`,
      )} FROM sys.server_principals sp LEFT JOIN sys.sql_logins l ON l.principal_id = sp.principal_id WHERE sp.name = ${literal(role)};`,
      `USE ${ident(source)};`,
      `${row(`COALESCE((SELECT u.name FROM sys.database_principals u WHERE u.sid = SUSER_SID(${literal(role)})), N'')`)};`,
    ].join("\n"),
  /**
   * The procedures' state (7p), run in master: for wts_clone_v1 then wts_drop_v1, exists|SHA-256 of
   * its text|signed by the certificate; then the certificate's private key (NA = removed, "" = no
   * certificate)|the signer's type when made from that certificate|logins named like the signer|the
   * signer's server rights|its server roles|EXECUTE on each procedure granted to the role's user|the
   * copies' owner login: is_disabled ("" = missing)|its server roles and rights other than CONNECT SQL.
   */
  procs: (role: string) => {
    const id = (p: string) => `OBJECT_ID(N'dbo.${p}', N'P')`;
    const proc = (p: string) => [
      n(`CASE WHEN ${id(p)} IS NULL THEN 0 ELSE 1 END`),
      `COALESCE(CONVERT(nvarchar(max), HASHBYTES(N'SHA2_256', OBJECT_DEFINITION(${id(p)})), 2), N'')`,
      n(`COALESCE(IS_OBJECTSIGNED(N'OBJECT', ${id(p)}, N'certificate', (SELECT c.thumbprint FROM sys.certificates c WHERE c.name = N'${CERT}')), 0)`),
    ];
    const granted = (p: string) =>
      n(`(SELECT COUNT(*) FROM sys.database_permissions p JOIN sys.database_principals u ON u.principal_id = p.grantee_principal_id WHERE p.class = 1 AND p.major_id = ${id(p)} AND p.permission_name = N'EXECUTE' AND p.state = N'G' AND u.sid = SUSER_SID(${literal(role)}))`);
    return `${row(
      ...proc(CLONE),
      ...proc(DROP),
      `COALESCE((SELECT CAST(c.pvt_key_encryption_type AS nvarchar(10)) FROM sys.certificates c WHERE c.name = N'${CERT}'), N'')`,
      `COALESCE((SELECT CAST(p.type AS nvarchar(10)) FROM sys.server_principals p JOIN sys.certificates c ON c.sid = p.sid WHERE p.name = N'${SIGNER}' AND c.name = N'${CERT}'), N'')`,
      n(`(SELECT COUNT(*) FROM sys.server_principals p WHERE p.name = N'${SIGNER}')`),
      list(`p.state${COLLATE} + N':' + p.permission_name${COLLATE}`, `FROM sys.server_permissions p JOIN sys.server_principals s ON s.principal_id = p.grantee_principal_id WHERE s.name = N'${SIGNER}'`),
      list("r.name", `FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id JOIN sys.server_principals s ON s.principal_id = m.member_principal_id WHERE s.name = N'${SIGNER}'`),
      granted(CLONE),
      granted(DROP),
      `COALESCE((SELECT CAST(p.is_disabled AS nvarchar(1)) FROM sys.server_principals p WHERE p.name = N'${OWNER}' AND p.type = N'S'), N'')`,
      list("x.v", `FROM (SELECT r.name AS v FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id JOIN sys.server_principals s ON s.principal_id = m.member_principal_id WHERE s.name = N'${OWNER}' UNION ALL SELECT p.permission_name FROM sys.server_permissions p JOIN sys.server_principals s ON s.principal_id = p.grantee_principal_id WHERE s.name = N'${OWNER}' AND p.permission_name <> N'CONNECT SQL') x`),
    )};`;
  },

  /**
   * The login, its user in master and the login marker (7n) on that user, in one transaction. The
   * password goes inside the statement over the connection (7i). No server right, no user in the
   * source: the procedures do the copying (7p).
   */
  createLogin: (role: string, password: string) =>
    [
      "BEGIN TRANSACTION;",
      `CREATE LOGIN ${ident(role)} WITH PASSWORD = ${literal(password)}, DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;`,
      `CREATE USER ${ident(role)} FOR LOGIN ${ident(role)};`,
      `EXEC sys.sp_addextendedproperty @name = N'${ROLE_MARKER_NAME}', @value = ${literal(roleMarker(role))}, @level0type = N'USER', @level0name = ${literal(role)};`,
      "COMMIT TRANSACTION;",
    ].join("\n"),
  /**
   * The source the login may copy (7p), as a property of wts_clone_v1 named by the login's SID: the
   * login holds only EXECUTE there, so it cannot change it (a property on its own user it could,
   * verified in CI).
   */
  recordSource: (role: string, source: string) =>
    `DECLARE @n sysname = ${sourceKey(`SUSER_SID(${literal(role)})`)}; EXEC sys.sp_addextendedproperty @name = @n, @value = ${literal(source)}, @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'PROCEDURE', @level1name = N'${CLONE}';`,
  enable: (role: string) => `ALTER LOGIN ${ident(role)} ENABLE;`,
  alignDefaults: (role: string) => `ALTER LOGIN ${ident(role)} WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];`,
  alignPassword: (role: string, password: string) => `ALTER LOGIN ${ident(role)} WITH PASSWORD = ${literal(password)};`,
  /**
   * Decision 7p, in one transaction: the certificate (its key protected by a password used only in
   * this statement), both procedures, their signatures, the private key removed (nothing else can
   * ever be signed with it), the login made from the certificate (it cannot log in) and its one right.
   */
  createProcs: (certPassword: string, ownerPassword: string) =>
    [
      "BEGIN TRANSACTION;",
      `CREATE CERTIFICATE [${CERT}] ENCRYPTION BY PASSWORD = ${literal(certPassword)} WITH SUBJECT = N'wts db setup: clone and drop copies (decision 7p)', EXPIRY_DATE = N'99991231';`,
      `EXEC (${literal(CLONE_PROC)});`,
      `EXEC (${literal(DROP_PROC)});`,
      `ADD SIGNATURE TO [dbo].[${CLONE}] BY CERTIFICATE [${CERT}] WITH PASSWORD = ${literal(certPassword)};`,
      `ADD SIGNATURE TO [dbo].[${DROP}] BY CERTIFICATE [${CERT}] WITH PASSWORD = ${literal(certPassword)};`,
      `ALTER CERTIFICATE [${CERT}] REMOVE PRIVATE KEY;`,
      `CREATE LOGIN [${SIGNER}] FROM CERTIFICATE [${CERT}];`,
      `GRANT CONTROL SERVER TO [${SIGNER}];`,
      `CREATE LOGIN [${OWNER}] WITH PASSWORD = ${literal(ownerPassword)}, CHECK_POLICY = ON;`,
      `ALTER LOGIN [${OWNER}] DISABLE;`,
      "COMMIT TRANSACTION;",
    ].join("\n"),
  grantExecute: (proc: string, role: string) => `GRANT EXECUTE ON OBJECT::[dbo].[${proc}] TO ${ident(role)};`,
};

interface MsLogin {
  disabled: boolean;
  defaultDb: string;
  defaultLanguage: string;
  hash: string;
  serverRoles: string[];
  /** Server rights other than CONNECT SQL. */
  serverRights: string[];
  marker: string;
  /** The source recorded for it on wts_clone_v1, or "". */
  source: string;
}

interface MsProc {
  exists: boolean;
  hash: string;
  signed: boolean;
  granted: boolean;
}

interface MsProcs {
  clone: MsProc;
  drop: MsProc;
  key: string;
  signerType: string;
  signers: number;
  signerRights: string[];
  signerRoles: string[];
  /** The copies' owner login: "1" disabled, "0" enabled, "" missing; and its roles and rights beyond CONNECT SQL. */
  owner: string;
  ownerExtra: string[];
}

interface MsSetupState {
  type: "mssql";
  owner: string;
  fromSysadmin: boolean;
  /** Cross-database ownership chaining is on for the server or the source (review B3). */
  chaining: boolean;
  fromRoles: string[];
  login: MsLogin | null;
  /** The user mapped to the login in the source, or "". */
  mapped: string;
  procs: MsProcs;
}

/** The answers of the four setup queries, checked for shape; throws when the superuser cannot do setup. */
export function msSetupState(rights: string, facts: string, role: string, procs: string, suUser: string, source: string): MsSetupState {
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
  if (!flag(sysadmin, "rights")) throw new WtsError(`wts db setup: ${suUser} is not a sysadmin; setup needs one for this run (to create the login and the procedures), and never stores it`);
  if (!/^\d+$/.test(major) || Number(major) < MIN_MAJOR) throw new WtsError(`wts db setup: SQL Server ${major} is older than 2019 (15), which wts needs for the server's default backup path`);
  const f = rows(facts);
  if (f.length === 0) throw new WtsError(`wts db setup: source database ${source} not found on the server`);
  if (f.length !== 2 || f[0].length !== 3 || f[1].length !== 1) throw bad("facts");
  const g = rows(role);
  let lg: MsLogin | null = null;
  let src: string[];
  if (g.length === 2) {
    if (g[0].length !== 8) throw bad("login");
    const [disabled, defaultDb, defaultLanguage, pwHash, roles, srvRights, marker, recorded] = g[0];
    lg = { disabled: flag(disabled, "login"), defaultDb, defaultLanguage, hash: pwHash, serverRoles: items(roles), serverRights: items(srvRights), marker, source: recorded };
    src = g[1];
  } else if (g.length === 1) src = g[0];
  else throw bad("login");
  if (src.length !== 1) throw bad("login in the source");
  const p = rows(procs);
  if (p.length !== 1 || p[0].length !== 15 || !/^\d+$/.test(p[0][8]) || !/^\d+$/.test(p[0][11]) || !/^\d+$/.test(p[0][12])) throw bad("procedures");
  const v = p[0];
  const proc = (i: number, granted: string): MsProc => ({ exists: flag(v[i], "procedures"), hash: v[i + 1], signed: flag(v[i + 2], "procedures"), granted: granted !== "0" });
  const pr: MsProcs = { clone: proc(0, v[11]), drop: proc(3, v[12]), key: v[6], signerType: v[7], signers: Number(v[8]), signerRights: items(v[9]), signerRoles: items(v[10]), owner: v[13], ownerExtra: items(v[14]) };
  return { type: "mssql", owner: f[0][0], fromSysadmin: flag(f[0][1], "facts"), chaining: flag(f[0][2], "facts"), fromRoles: items(f[1][0]), login: lg, mapped: src[0], procs: pr };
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
  if (s.chaining) throw new WtsError(`wts db setup: ${chainingReason(source)}`, 2); // guard:G8.B3
  const procs = procSteps(s.procs, role);
  const record: SetupStep = { status: "aligned", text: `recorded source ${source} for ${role} on master.dbo.${CLONE}`, sql: setupSql.recordSource(role, source) };
  if (s.login === null) {
    steps.push({ status: "created", text: `created login ${role} (its wts login marker in master)`, sql: setupSql.createLogin(role, req.password) });
    return [...steps, ...procs, record];
  }
  const l = s.login;
  // Decision 7n: only a login setup created is ever changed. The admin variable comes from an
  // environment an agent may write, so it could name any existing login; without the marker it is
  // refused before any statement runs, whatever its rights.
  if (l.marker !== roleMarker(role)) throw new WtsError(`wts db setup: login ${role} already exists and was not created by wts db setup (it has no wts login marker), so setup does not change it. Name a login that does not exist yet in the admin variable, or remove the variable so setup creates wts_${source}; a person checks ${role} and drops or renames it if it is a leftover`, 2); // guard:G8.7n
  // G8 rule 4: a marked login that could drop, copy or write files itself is reported, never changed or revoked (7p).
  if (l.serverRoles.length > 0) throw refuse(`is a member of server role ${l.serverRoles.join(", ")}`); // guard:G8.4
  if (same(s.owner, role)) throw refuse(`owns ${source}`); // guard:G8.4
  if (l.serverRights.length > 0) throw refuse(`has the server right ${l.serverRights.join(", ")} (with CREATE ANY DATABASE it could RESTORE or ATTACH any database itself, README 7p)`); // guard:G8.4
  if (s.mapped !== "") throw refuse(`has user ${s.mapped} in ${source} (db_backupoperator there writes files anywhere the server can, README 7p)`); // guard:G8.4
  if (l.source !== "" && l.source !== source) throw refuse(`is set up for source ${l.source}; one login copies one source`); // guard:G8.4

  const changed: string[] = [];
  if (l.disabled) steps.push({ status: "aligned", text: `enabled login ${role}`, sql: setupSql.enable(role) }), changed.push("enabled");
  if (!same(l.defaultDb, "master") || !same(l.defaultLanguage, "us_english")) steps.push({ status: "aligned", text: `aligned login ${role}: default database master, language us_english`, sql: setupSql.alignDefaults(role) }), changed.push("defaults");
  if (!mssqlHashMatches(l.hash, req.password)) steps.push({ status: "aligned", text: `aligned the password of ${role}`, sql: setupSql.alignPassword(role, req.password) }), changed.push("password");
  if (changed.length === 0) steps.push({ status: "unchanged", text: `unchanged login ${role} (enabled, default database and language, password)` });
  return [...steps, ...procs, l.source === "" ? record : { status: "unchanged", text: `unchanged source ${source} of ${role} on master.dbo.${CLONE}` }];
}

/**
 * Decision 7p: the procedures are created when none of their objects exists, left alone when all
 * are exactly what this version creates, and refused otherwise (before any statement runs): setup
 * never alters, re-signs or drops them; a person checks. Then EXECUTE on each for the role.
 */
function procSteps(a: MsProcs, role: string): SetupStep[] {
  const grants = [CLONE, DROP].map((p, i): SetupStep => ((i === 0 ? a.clone : a.drop).granted ? { status: "unchanged", text: `unchanged EXECUTE on ${p} of ${role}` } : { status: "granted", text: `granted EXECUTE on ${p} to ${role}`, sql: setupSql.grantExecute(p, role) }));
  if (!a.clone.exists && !a.drop.exists && a.key === "" && a.signers === 0 && a.owner === "") {
    const pw = () => `Aa1-${crypto.randomBytes(24).toString("hex")}`;
    return [{ status: "created", text: `created procedures master.dbo.${CLONE} and ${DROP}, signed by certificate ${CERT} (private key removed) and its login ${SIGNER}; the disabled login ${OWNER} that owns the copies`, sql: setupSql.createProcs(pw(), pw()) }, ...grants];
  }
  const check = (p: MsProc, name: string, want: string) => (!p.exists ? `procedure ${name} is missing` : p.hash !== want ? `the text of ${name} differs` : !p.signed ? `${name} is not signed by certificate ${CERT}` : null);
  const why =
    check(a.clone, CLONE, CLONE_HASH) ??
    check(a.drop, DROP, DROP_HASH) ??
    (a.key !== "NA"
      ? `certificate ${CERT} still has a private key, or is missing`
      : a.signers !== 1 || a.signerType !== "C"
        ? `login ${SIGNER} is missing or not the one made from certificate ${CERT}`
        : a.signerRoles.length > 0
          ? `login ${SIGNER} is in server role ${a.signerRoles.join(", ")}`
          : !a.signerRights.includes("G:CONTROL SERVER") || a.signerRights.some((r) => !SIGNER_RIGHTS.includes(r))
            ? `login ${SIGNER} has the server rights ${a.signerRights.join(", ") || "(none)"}`
            : a.owner !== "1" || a.ownerExtra.length > 0
              ? `login ${OWNER} is ${a.owner === "" ? "missing" : a.owner === "0" ? "enabled" : `in server roles or has rights: ${a.ownerExtra.join(", ")}`}`
              : null);
  if (why) throw new WtsError(`wts db setup: the wts procedures in master are not the ones this version of wts creates (${why}), so setup does not change them. A person checks procedures master.dbo.${CLONE} and ${DROP}, certificate ${CERT} and logins ${SIGNER} and ${OWNER} (README decision 7p)`, 2); // guard:G8.7p
  return [{ status: "unchanged", text: `unchanged procedures master.dbo.${CLONE} and ${DROP} (same text, signed, no private key, ${SIGNER} holds only CONTROL SERVER, ${OWNER} disabled)` }, ...grants];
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
    setupSql.procs(role),
    `-- when login ${role} does not exist (created with its wts login marker, in one transaction; no server right, no user in ${source}):`,
    setupSql.createLogin(role, pw),
    `-- when it exists, a login without the marker, in a server role, with a server right, owning ${source}, with a user there or set up for another source is refused, never changed; else, when it is disabled:`,
    setupSql.enable(role),
    "-- when its default database or language is not master / us_english:",
    setupSql.alignDefaults(role),
    "-- when its password is not the one in the admin variable (or the generated one):",
    setupSql.alignPassword(role, pw),
    `-- when none of procedures ${CLONE} and ${DROP}, certificate ${CERT} and logins ${SIGNER} and ${OWNER} exists (all exactly as below: unchanged; anything else: refused, never changed):`,
    setupSql.createProcs("<one-time password, generated, used only in this statement>", "<random password, generated, never stored; the login is disabled>"),
    "-- when not granted yet:",
    setupSql.grantExecute(CLONE, role),
    setupSql.grantExecute(DROP, role),
    `-- when no source is recorded for ${role} on ${CLONE} yet (one login copies one source):`,
    setupSql.recordSource(role, source),
    `-- then, as ${role} (the same probe create runs); it must say "cannot drop":`,
    sql.probe(source),
  ];
}
