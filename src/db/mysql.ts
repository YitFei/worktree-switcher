// The mysql dialect (design 4c, 6a, 6c, 9; slice 13g): mysql and mysqldump, on the host or inside
// the container (docker mode). The driver owns the steps and the guards; this file only builds the
// statements and the tool calls. The attacks the postgres slices met, closed the same way here:
// - Quoting that depends on settings (13d M11, B3): sql_mode NO_BACKSLASH_ESCAPES changes what \
//   means and ANSI_QUOTES what " means, and a client character set such as GBK can swallow a \. A
//   value goes in as a hex literal with a character set introducer (`literal`), which means the same
//   under every sql_mode and character set; where the grammar wants a plain string (a user COMMENT, a
//   password) only printable ASCII without ' and \ is accepted (`textString`). Every statement is
//   printable ASCII, checked before it is sent (`query`).
// - Settings that change who wts runs as or where it connects (13d M13, B4, B7): every tool starts
//   with `--defaults-file=<a file wts wrote>` first, so no my.cnf, ~/.my.cnf or the container's
//   /etc/my.cnf is read (no host, user, password, init-command or character set from them);
//   MYSQL_TEST_LOGIN_FILE points at a file that does not exist, so no .mylogin.cnf either; every
//   inherited MYSQL* / LIBMYSQL_* variable is dropped on the host, and the container's own are cleared
//   with `env -u`; host, port, user, protocol and character set are on argv, which beats any of them.
// - The password: only in that option file (mode 0600, deleted after; in docker mode written inside
//   the container from a -e variable and removed when the tool ends), never on argv.
// - G1 (6a): the probe passes only when the user's whole grant list, as the server reports it, gives
//   no right on the source beyond the read set and no global right beyond USAGE (deny by default).
// - Decision 7n: setup changes only a user it created, marked with its COMMENT in CREATE USER itself.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { WtsError } from "../errors.js";
import { isDatabaseName, parseConnString, replaceDatabase } from "./conn-string.js";
import type { Conn, ConnInfo, Dialect, ProbeOptions, SetupRequest, SetupState, SetupStep } from "./dialect.js";
import { roleMarker } from "./guards.js";
import { tools, type ToolCall } from "./run-tool.js";

/** Seconds for one mysql call (catalog reads, CREATE, DROP). */
const STATEMENT_TIMEOUT_SEC = 60;
/** DROP DATABASE waits this long for metadata locks instead of the server's default of a year. */
const LOCK_WAIT_SEC = 30;
/** The marker table in each copy (6c); the dump of the source skips a table of that name. */
export const MARKER_TABLE = "_wts_owner";

/** What the restricted user may do on the source (6a; mysqldump --triggers --events needs TRIGGER and EVENT). */
export const SOURCE_PRIVILEGES = ["SELECT", "SHOW VIEW", "TRIGGER", "EVENT"] as const;
/** Table- and column-level rights on the source that change nothing. */
const SOURCE_TABLE_PRIVILEGES = ["SELECT", "SHOW VIEW", "TRIGGER"];
/**
 * Global rights the restricted user may have: USAGE (none) and SHOW_ROUTINE, which only shows the
 * definitions of stored routines (without it mysqldump --routines skips them silently: first CI run).
 */
const GLOBAL_PRIVILEGES = ["USAGE", "SHOW_ROUTINE"];
/** What it needs on its copies (every database-level right but GRANT OPTION). */
export const COPY_PRIVILEGES = [
  "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "REFERENCES", "INDEX", "ALTER", "CREATE TEMPORARY TABLES",
  "LOCK TABLES", "EXECUTE", "CREATE VIEW", "SHOW VIEW", "CREATE ROUTINE", "ALTER ROUTINE", "EVENT", "TRIGGER",
] as const;

/** A quoted database name: only names wts accepts (isDatabaseName), and never one argv could read as an option. */
export function ident(name: string): string {
  if (!isDatabaseName(name) || name.startsWith("-")) throw new Error(`not a database name wts accepts (a-z, 0-9, _ $ . -, not starting with -): ${JSON.stringify(name)}`);
  return `\`${name}\``;
}

/**
 * A string value whose meaning depends on no setting: `_utf8mb4 X'<hex of the UTF-8 bytes>'`. Hex
 * digits mean the same under NO_BACKSLASH_ESCAPES, ANSI_QUOTES and every client character set
 * (GBK, BIG5, SJIS: there is no \ or quote to swallow), and the introducer says how to read the
 * bytes. COLLATE utf8mb4_bin compares exactly.
 */
export function literal(text: string): string {
  return `_utf8mb4 X'${Buffer.from(text, "utf8").toString("hex").toUpperCase()}' COLLATE utf8mb4_bin`;
}

/**
 * A plain '...' string, for the places whose grammar takes nothing else (a user COMMENT, IDENTIFIED
 * BY, an account name). Only printable ASCII without ' and \ is accepted: such a string means the
 * same under every sql_mode (ANSI_QUOTES changes only ", NO_BACKSLASH_ESCAPES only \) and character set.
 */
export function textString(text: string): string {
  if (!/^[\x20-\x7e]*$/.test(text) || /['\\]/.test(text)) throw new Error("only printable ASCII without ' and \\ can be sent to mysql as a plain string");
  return `'${text}'`;
}

/** The account setup makes: `'<role>'@'%'` (connections from the host into a container do not arrive as localhost). */
export function account(role: string): string {
  if (!isDatabaseName(role)) throw new Error(`not a user name wts accepts: ${JSON.stringify(role)}`);
  return `${textString(role)}@'%'`;
}

/** `name` as a database-level grant pattern that matches only itself (_ and % are wildcards there). */
export function grantName(name: string): string {
  ident(name);
  return `\`${name.replace(/[_%]/g, (c) => `\\${c}`)}\``;
}

/**
 * The grant pattern of the copies (8b4): the fixed part of `name` before {worktree}, escaped, then %.
 * Throws when there is no fixed part, or when the pattern would match the source.
 */
export function copyPattern(template: string, source: string): string {
  const prefix = template.split("{worktree}")[0];
  if (prefix === "" || !/^[a-z0-9_]+$/.test(prefix)) throw new WtsError(`wts db setup: mysql grants the copies by the fixed start of the name template, and ${JSON.stringify(template)} has none; use a name such as "${source}_{worktree}"`, 2);
  if (grantMatches(`${prefix.replace(/_/g, "\\_")}%`, source)) throw new WtsError(`wts db setup: the copies' grant pattern ${prefix}% would match the source ${source}; use a name template whose fixed start the source name does not have`, 2);
  return `\`${prefix.replace(/_/g, "\\_")}%\``;
}

/**
 * Whether a database-level grant pattern (as information_schema shows it: % and _ wildcards, \
 * escapes) covers `name`. Compared without case, so it can only over-match: wts then refuses more.
 */
export function grantMatches(pattern: string, name: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) re += escapeRe(pattern[++i]);
    else if (c === "%") re += ".*";
    else if (c === "_") re += ".";
    else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`, "is").test(name);
}
const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** The option file every tool reads first, and only: the password, nothing else. */
export function optionFile(password: string | undefined): string {
  if (password === undefined) return "[client]\n";
  if (!/^[\x20-\x7e]*$/.test(password) || /["\\]/.test(password)) throw new Error("a mysql password must be printable ASCII without \" or \\ (wts passes it in an option file)");
  return `[client]\npassword="${password}"\n`;
}

/**
 * Docker mode: the option file is written inside the container from WTS_MYSQL_CNF (passed with -e,
 * never argv), mode 0600, removed when the tool ends; then the tool runs with it first.
 */
export const DOCKER_WRAPPER =
  'umask 077; f=$(mktemp) || exit 1; trap \'rm -f "$f"\' EXIT; trap \'exit 1\' HUP INT TERM; ' +
  'printf "%s" "$WTS_MYSQL_CNF" > "$f" || exit 1; unset WTS_MYSQL_CNF; ' +
  'MYSQL_TEST_LOGIN_FILE="$f.none"; export MYSQL_TEST_LOGIN_FILE; tool=$1; shift; "$tool" --defaults-file="$f" "$@"';

/** Inherited client variables dropped on the host (MYSQL_HOST, MYSQL_PWD, MYSQL_TCP_PORT, ...). */
const MY_ENV = /^(MYSQL|LIBMYSQL_)/i;

/** Host and port the tools use: the server itself, or 127.0.0.1 inside the container (9b). */
function endpoint(conn: Conn): { host: string; port: number } {
  return conn.docker === undefined ? { host: conn.info.host, port: conn.info.port } : { host: "127.0.0.1", port: conn.dockerPort };
}

/**
 * The mysql client reads its own commands in piped input (`\!` / system runs a shell command,
 * source / `\.` reads a file, tee / `\T` writes one, pager, connect...). A dump carries text the
 * source's users wrote (trigger, routine, event and view bodies), so the client must not read any:
 * --skip-commands turns off the client commands while DELIMITER and USE still work (mysqldump's
 * output needs them; checked on 8.4), and --skip-system-command turns off system on its own as a second lock. A client
 * without both options is refused (clientVersions); verified on 8.0 and 8.4 in CI (live test).
 */
export const COMMANDS_OFF = ["--skip-commands", "--skip-system-command"];

/** The options a mysql client must offer for COMMANDS_OFF, as `mysql --help` lists them. */
export function missingCommandOptions(help: string): string[] {
  return ["--commands", "--system-command"].filter((o) => !new RegExp(`^\\s+${o}\\s`, "m").test(help));
}

/**
 * One mysql or mysqldump call. Host mode needs `file`, the option file written by withOptionFile.
 * --protocol=TCP: "localhost" would otherwise mean the Unix socket. Every mysql call runs with its
 * client commands off (COMMANDS_OFF).
 */
export function toolCall(conn: Conn, tool: "mysql" | "mysqldump", args: string[], file?: string, stdin?: string): ToolCall {
  const { host, port } = endpoint(conn);
  const who = ["--protocol=TCP", `--host=${host}`, `--port=${port}`, `--user=${conn.info.user}`, "--default-character-set=utf8mb4", ...(tool === "mysql" ? COMMANDS_OFF : [])];
  if (conn.docker !== undefined) {
    return { argv: ["sh", "-c", DOCKER_WRAPPER, "sh", tool, ...who, ...args], env: { WTS_MYSQL_CNF: optionFile(conn.info.password) }, dropEnv: MY_ENV, docker: conn.docker, dockerTarget: conn.dockerTarget, label: tool, ...(stdin !== undefined ? { stdin } : {}) };
  }
  if (file === undefined) throw new Error("host mode needs the option file");
  return { argv: [tool, `--defaults-file=${file}`, ...who, ...args], env: { MYSQL_TEST_LOGIN_FILE: `${file}.none` }, dropEnv: MY_ENV, ...(stdin !== undefined ? { stdin } : {}) };
}

/** Host mode: the option file in a new private temp folder, removed after `fn`. Docker mode: nothing to write. */
export async function withOptionFile<T>(conn: Conn, fn: (file: string | undefined) => Promise<T>): Promise<T> {
  if (conn.docker !== undefined) return fn(undefined);
  const content = optionFile(conn.info.password);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wts-my-"));
  try {
    const file = path.join(dir, `client-${crypto.randomBytes(6).toString("hex")}.cnf`);
    fs.writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    return await fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Statements as mysql's batch output: one array of tab-separated fields per row. */
async function query(conn: Conn, statement: string): Promise<string[][]> {
  if (!/^[\x20-\x7e\n]*$/.test(statement)) throw new Error("a statement for mysql must be printable ASCII"); // every value went through literal/textString
  const out = await withOptionFile(conn, (file) => tools.run(toolCall(conn, "mysql", ["--batch", "--skip-column-names"], file, statement + "\n"), STATEMENT_TIMEOUT_SEC));
  return out.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l !== "").map((l) => l.split("\t"));
}

const unhex = (h: string | undefined): string => {
  if (h === undefined || !/^([0-9A-Fa-f]{2})*$/.test(h)) throw new Error("the server gave an answer wts cannot read");
  return Buffer.from(h, "hex").toString("utf8");
};

/** The statements of the dialect, one function each, so they can be tested without a server. */
export const sql = {
  version: () => "SELECT VERSION();",
  exists: (db: string) => `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${literal(db)};`,
  create: (db: string) => `CREATE DATABASE ${ident(db)};`,
  /** The marker table, written right after CREATE DATABASE and before the restore (6c). */
  marker: (db: string, marker: string) =>
    `CREATE TABLE ${ident(db)}.${MARKER_TABLE} (k VARCHAR(16) CHARACTER SET ascii NOT NULL PRIMARY KEY, v TEXT CHARACTER SET utf8mb4 NOT NULL);\n` +
    `INSERT INTO ${ident(db)}.${MARKER_TABLE} (k, v) VALUES ('marker', ${literal(marker)});`,
  /** Whether the database and its marker table exist: `db <n>` and `table <n>`. */
  markerExists: (db: string) =>
    `SELECT 'db', COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${literal(db)};\n` +
    `SELECT 'table', COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${literal(db)} AND TABLE_NAME = ${literal(MARKER_TABLE)};`,
  readMarker: (db: string) => `SELECT HEX(v) FROM ${ident(db)}.${MARKER_TABLE} WHERE k = 'marker';`,
  /** What a database holds, one row: base tables (the marker table not counted), views, triggers, routines, events. */
  counts: (db: string) =>
    `SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${literal(db)} AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME <> ${literal(MARKER_TABLE)}), ` +
    `(SELECT COUNT(*) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${literal(db)}), (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${literal(db)}), ` +
    `(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${literal(db)}), (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${literal(db)});`,
  drop: (db: string) => `SET SESSION lock_wait_timeout = ${LOCK_WAIT_SEC};\nDROP DATABASE ${ident(db)};`,
  /**
   * G1 probe (6a): who the session is, whether the source is visible, and every grant row the
   * server shows (a user sees its own; a superuser sees everyone's, so rows are filtered by grantee
   * in probeVerdict). Names and grantees come back as hex (batch output escapes \ and tabs).
   */
  probe: (source: string) =>
    [
      "SELECT 'who', HEX(CURRENT_USER()), HEX(USER()), HEX(VERSION());",
      `SELECT 'source', COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${literal(source)};`,
      "SELECT 'global', HEX(GRANTEE), HEX(PRIVILEGE_TYPE), IS_GRANTABLE FROM information_schema.USER_PRIVILEGES;",
      "SELECT 'schema', HEX(GRANTEE), HEX(TABLE_SCHEMA), HEX(PRIVILEGE_TYPE), IS_GRANTABLE FROM information_schema.SCHEMA_PRIVILEGES;",
      "SELECT 'table', HEX(GRANTEE), HEX(TABLE_SCHEMA), HEX(PRIVILEGE_TYPE), IS_GRANTABLE FROM information_schema.TABLE_PRIVILEGES;",
      "SELECT 'column', HEX(GRANTEE), HEX(TABLE_SCHEMA), HEX(PRIVILEGE_TYPE), IS_GRANTABLE FROM information_schema.COLUMN_PRIVILEGES;",
      "SELECT 'role', HEX(USER), HEX(HOST), HEX(ROLE_NAME) FROM information_schema.APPLICABLE_ROLES;",
      // mandatory_roles apply to every account: listed as a role of "*".
      "SELECT 'role', HEX('*'), HEX('*'), HEX(@@GLOBAL.mandatory_roles) FROM DUAL WHERE @@GLOBAL.mandatory_roles <> '';",
      "SELECT 'end';",
    ].join("\n"),
};

/** One grant row: where (a pattern for schema rows, a database for table and column rows), what, and WITH GRANT OPTION. */
interface GrantRow {
  level: "global" | "schema" | "table" | "column";
  grantee: string;
  on: string;
  privilege: string;
  grantable: boolean;
}

/** The probe's answer, checked for shape. Throws on an answer of another shape (never a pass). */
export interface ProbeAnswer {
  currentUser: string;
  sessionUser: string;
  version: string;
  sourceVisible: boolean;
  grants: GrantRow[];
  /** Users (`user@host`) that have a role granted. */
  roles: string[];
}

export function parseProbe(rows: string[][]): ProbeAnswer {
  const bad = () => new Error("the G1 probe gave an answer wts cannot read");
  if (rows.length < 3 || rows[0][0] !== "who" || rows[0].length !== 4 || rows[1][0] !== "source" || rows.at(-1)?.join("|") !== "end") throw bad();
  const a: ProbeAnswer = { currentUser: unhex(rows[0][1]), sessionUser: unhex(rows[0][2]), version: unhex(rows[0][3]), sourceVisible: false, grants: [], roles: [] };
  if (!/^\d+$/.test(rows[1][1] ?? "") || rows[1].length !== 2) throw bad();
  a.sourceVisible = Number(rows[1][1]) > 0;
  for (const r of rows.slice(2, -1)) {
    const grantable = (v: string | undefined) => {
      if (v !== "YES" && v !== "NO") throw bad();
      return v === "YES";
    };
    if (r[0] === "global" && r.length === 4) a.grants.push({ level: "global", grantee: unhex(r[1]), on: "*", privilege: unhex(r[2]).toUpperCase(), grantable: grantable(r[3]) });
    else if ((r[0] === "schema" || r[0] === "table" || r[0] === "column") && r.length === 5) a.grants.push({ level: r[0], grantee: unhex(r[1]), on: unhex(r[2]), privilege: unhex(r[3]).toUpperCase(), grantable: grantable(r[4]) });
    else if (r[0] === "role" && r.length === 4) a.roles.push(`${unhex(r[1])}@${unhex(r[2])}`);
    else throw bad();
  }
  return a;
}

/** `user@host` (CURRENT_USER()) as information_schema writes a grantee: 'user'@'host'. */
export function granteeOf(userAtHost: string): string {
  const at = userAtHost.lastIndexOf("@");
  return `'${userAtHost.slice(0, at)}'@'${userAtHost.slice(at + 1)}'`;
}
const userOf = (userAtHost: string) => userAtHost.slice(0, userAtHost.lastIndexOf("@"));
/** The user of a grantee written 'user'@'host'. */
const granteeUser = (grantee: string) => /^'(.*)'@'[^']*'$/.exec(grantee)?.[1];

/**
 * Why `grantee`'s grants let it drop or change `source`, or null when they do not. Deny by default:
 * any global right but USAGE, any role, WITH GRANT OPTION, or a right on the source (through any
 * pattern that covers it) outside the read set is a reason. Used by the G1 probe at create, drop and
 * setup's 8b6, and by setup for an existing user (G8 rule 4).
 */
export function grantsVerdict(grants: GrantRow[], roles: string[], grantee: string, user: string, source: string): string | null {
  const mine = grants.filter((g) => g.grantee === grantee);
  if (roles.some((r) => r.startsWith("*@") || userOf(r) === user)) return `${user} has a role granted (wts cannot vouch for a role's rights)`;
  // A global right WITH GRANT OPTION, even USAGE, lets the user pass its rights on (review m2).
  const global = mine.filter((g) => g.level === "global" && (!GLOBAL_PRIVILEGES.includes(g.privilege) || g.grantable));
  if (global.length) return `${user} has global privileges (${few(global.map((g) => `${g.privilege}${g.grantable ? " WITH GRANT OPTION" : ""}`))}), which reach every database`;
  // Any right in the mysql system schema writes the grant tables: it becomes any right after a
  // FLUSH PRIVILEGES or a restart (review m1).
  const system = mine.filter((g) => (g.level === "schema" ? grantMatches(g.on, "mysql") : g.level !== "global" && g.on.toLowerCase() === "mysql"));
  if (system.length) return `${user} has ${few(system.map((g) => g.privilege))} in the mysql system schema (${few(system.map((g) => `${g.level} ${g.on}`))}), which holds the grant tables`;
  const onSource = mine.filter((g) => (g.level === "schema" ? grantMatches(g.on, source) : g.level !== "global" && g.on.toLowerCase() === source.toLowerCase()));
  const allowed = (g: GrantRow) => (g.level === "schema" ? (SOURCE_PRIVILEGES as readonly string[]) : g.level === "table" ? SOURCE_TABLE_PRIVILEGES : ["SELECT"]).includes(g.privilege);
  const extra = onSource.filter((g) => !allowed(g) || g.grantable);
  if (extra.length) return `${user} has ${few(extra.map((g) => `${g.privilege}${g.grantable ? " WITH GRANT OPTION" : ""}`))} on ${source} (${few(extra.map((g) => `${g.level} ${g.on}`))})`;
  return null;
}

/** A list for a message: distinct, the first six, then how many more. */
function few(items: string[]): string {
  const u = [...new Set(items)];
  return u.length > 6 ? `${u.slice(0, 6).join(", ")} and ${u.length - 6} more` : u.join(", ");
}

/** The G1 verdict for the probe's session (6a): null only for a full answer, as `user` itself, with only the read set on the source. */
export function probeVerdict(rows: string[][], user: string, source: string, opts: ProbeOptions = {}): string | null {
  let a: ProbeAnswer;
  try {
    a = parseProbe(rows);
  } catch (e) {
    return (e as Error).message;
  }
  if (userOf(a.currentUser) !== user || userOf(a.sessionUser) !== user) return `the session runs as ${a.currentUser} (logged in as ${a.sessionUser}), not as ${user}`;
  // Review M12, at drop: a source the user cannot see is gone or out of its reach; either way the
  // verdict below still reads every grant it has (global, roles, patterns that would cover the source).
  if (!a.sourceVisible && opts.missingSource !== "pass") throw new Error(`source database ${source} not found on the server (or ${user} cannot see it)`);
  return grantsVerdict(a.grants, a.roles, granteeOf(a.currentUser), user, source);
}

/**
 * The DEFINER of views, triggers, routines and events is removed from the dump on its way into the
 * copy, so they are created as the restricted user (creating them as another account would need
 * SET_USER_ID / SET_ANY_DEFINER; the same idea as pg_restore --no-owner).
 *
 * Only the clauses mysqldump itself writes are removed, at their fixed places at the start of a
 * line (review B1: removing DEFINER text anywhere let a trigger body flip the client's quote state):
 *   view     `/*!50013 DEFINER=`u`@`h` SQL SECURITY DEFINER *\/` (the whole line)
 *   trigger  `/*!50003 CREATE*\/ /*!50017 DEFINER=`u`@`h`*\/ /*!50003 TRIGGER ...`
 *   event    `/*!50106 CREATE*\/ /*!50117 DEFINER=`u`@`h`*\/ /*!50106 EVENT ...`
 *   routine  `CREATE DEFINER=`u`@`h` PROCEDURE|FUNCTION ...`
 * at most one per line, and only when user and host are plain names (DEFINER_NAME). A body line
 * can look like one of these (inside a string), so the removal must not change how the mysql
 * client reads anything after it, wherever it lands: the removed text has no quote, backslash,
 * slash, star, hash, semicolon or white space, its four backticks pair up, and the characters on
 * both sides are a space or `*`, so no string, identifier, comment, command or delimiter starts or
 * ends differently (test/db-mysql.test.ts runs the client's reading over hostile bodies). A
 * DEFINER with any other name stays, and the restore then fails (SET_USER_ID): it never runs
 * under another name. The restore client also runs with its client commands off (COMMANDS_OFF).
 */
const DEFINER_NAME = "`[A-Za-z0-9_.%$:-]*`";
const DEFINER = `DEFINER=${DEFINER_NAME}@${DEFINER_NAME}`;
export const DEFINER_PLACES: readonly RegExp[] = [
  new RegExp(String.raw`^(/\*!50013 )${DEFINER} (SQL SECURITY (?:DEFINER|INVOKER) \*/\r?\n?)$`),
  new RegExp(String.raw`^(/\*!50003 CREATE\*/ /\*!50017 )${DEFINER}(\*/ /\*!50003 TRIGGER )`),
  new RegExp(String.raw`^(/\*!50106 CREATE\*/ /\*!50117 )${DEFINER}(\*/ /\*!50106 EVENT )`),
  new RegExp(String.raw`^(CREATE )${DEFINER} ((?:PROCEDURE|FUNCTION) )`),
];

export function definerStripper(): Transform {
  let rest = Buffer.alloc(0);
  const fix = (line: Buffer): Buffer => {
    const text = line.toString("latin1");
    for (const place of DEFINER_PLACES) {
      if (place.test(text)) return Buffer.from(text.replace(place, "$1$2"), "latin1");
    }
    return line;
  };
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const parts: Buffer[] = [];
      let start = 0;
      for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10, start)) {
        parts.push(fix(buf.subarray(start, nl + 1)));
        start = nl + 1;
      }
      rest = Buffer.from(buf.subarray(start));
      done(null, parts.length ? Buffer.concat(parts) : undefined);
    },
    flush(done) {
      done(null, rest.length ? fix(rest) : undefined);
    },
  });
}

const COUNTED = ["tables", "views", "triggers", "routines", "events"];

/** Which kinds of object the copy has fewer or more of than the source, or null. */
export function countGap(source: string[] | undefined, copy: string[] | undefined): string | null {
  if (source?.length !== 5 || copy?.length !== 5 || ![...source, ...copy].every((n) => /^\d+$/.test(n))) return "the object counts could not be read";
  const diff = COUNTED.filter((_, i) => source[i] !== copy[i]).map((k) => `${k} ${copy[COUNTED.indexOf(k)]} of ${source[COUNTED.indexOf(k)]}`);
  return diff.length ? diff.join(", ") : null;
}

/** mysqldump of `source` into mysql connected to `database` (4c, 9): one consistent snapshot, the marker table skipped. */
export function snapshotCalls(conn: Conn, source: string, database: string, file?: string): { dump: ToolCall; restore: ToolCall } {
  ident(source);
  ident(database);
  return {
    dump: toolCall(conn, "mysqldump", ["--single-transaction", "--routines", "--triggers", "--events", "--no-tablespaces", "--set-gtid-purged=OFF", "--hex-blob", `--ignore-table=${source}.${MARKER_TABLE}`, source], file),
    restore: toolCall(conn, "mysql", ["--batch", `--database=${database}`], file),
  };
}

/** The version in `mysql  Ver 8.4.3 for Linux ...`; undefined for an unknown line or a MariaDB client. */
export function clientVersion(line: string): string | undefined {
  if (/mariadb/i.test(line)) return undefined;
  return /\bVer\s+(\d+\.\d+\.\d+)/.exec(line)?.[1];
}

async function clientVersions(conn: Conn): Promise<string> {
  const where = conn.docker === undefined ? "on PATH" : `in container ${conn.docker}`;
  let version = "";
  for (const tool of ["mysql", "mysqldump"]) {
    let out: string;
    try {
      out = await tools.run({ argv: [tool, "--version"], dropEnv: MY_ENV, docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
    } catch (e) {
      throw new WtsError(`${tool} not found ${where} (${(e as Error).message}). ${conn.docker === undefined ? "Install the MySQL 8 client tools, or set docker in wts.json" : `Is container ${conn.docker} running?`}`);
    }
    const v = clientVersion(out);
    if (v === undefined || Number(v.split(".")[0]) < 8) throw new WtsError(`${tool} ${where} is not a MySQL 8 client (${out.trim().slice(0, 80)})`);
    version = v;
  }
  const help = await tools.run({ argv: ["mysql", "--no-defaults", "--help"], dropEnv: MY_ENV, docker: conn.docker, dockerTarget: conn.dockerTarget }, STATEMENT_TIMEOUT_SEC);
  const missing = missingCommandOptions(help);
  if (missing.length) {
    throw new WtsError(`mysql ${where} (${version}) cannot turn its client commands off (no ${missing.join(", ")}); wts refuses to restore a dump with it, as text in the source's triggers and routines could run commands. Use a newer MySQL 8.0 or 8.4 client`);
  }
  return version;
}

const MIN_SERVER = [8, 0, 21]; // CREATE USER ... COMMENT and information_schema.USER_ATTRIBUTES

function serverAtLeast(version: string, min: number[]): boolean {
  const v = (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  if (v.length !== 3) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}

export const mysql: Dialect = {
  type: "mysql",
  maxNameLength: 64,
  systemDatabases: ["mysql", "sys", "information_schema", "performance_schema"],
  localHosts: [],

  parse(url): ConnInfo {
    const p = parseConnString("mysql", url);
    if (!p) throw new Error("accepted: mysql://user:password@host:port/database, or Server=...;Port=...;Database=...;User ID=...;Password=...");
    if (p.user === "") throw new Error("it names no user");
    return { host: p.host, port: p.port, database: p.database, user: p.user, ...(p.password !== undefined ? { password: p.password } : {}) };
  },

  withDatabase: (url, database) => replaceDatabase(url, database),

  async checkTools(conn) {
    await clientVersions(conn);
    try {
      await query(conn, sql.version());
    } catch (e) {
      const m = (e as Error).message;
      if (/caching_sha2_password/i.test(m)) throw new WtsError(`the mysql client cannot log in with caching_sha2_password (${m}); use MySQL 8 client tools, or set docker in wts.json`);
      throw e;
    }
  },

  async canDropSource(conn, source, opts) {
    return probeVerdict(await query(conn, sql.probe(source)), conn.info.user, source, opts);
  },

  async exists(conn, database) {
    return (await query(conn, sql.exists(database)))[0]?.[0] === "1";
  },

  async createDatabase(conn, database) {
    await query(conn, sql.create(database));
  },

  async writeMarker(conn, database, marker) {
    await query(conn, sql.marker(database, marker));
  },

  async readMarker(conn, database) {
    const rows = await query(conn, sql.markerExists(database));
    const n = (tag: string) => rows.find((r) => r[0] === tag)?.[1];
    if (n("db") !== "1" || n("table") !== "1") return null;
    const v = await query(conn, sql.readMarker(database));
    return v.length === 1 ? unhex(v[0][0]) : null;
  },

  async snapshot(conn, source, database, timeoutSec, log) {
    log(`mysqldump ${source} | mysql ${database}${conn.docker ? ` (in container ${conn.docker})` : ""}`);
    await withOptionFile(conn, async (file) => {
      const { dump, restore } = snapshotCalls(conn, source, database, file);
      await tools.pipe(dump, restore, timeoutSec, log, definerStripper());
    });
    // mysqldump leaves out what the user may not see without an error (routines without
    // SHOW_ROUTINE, first CI run), so the copy must hold as many objects as the source.
    const gap = countGap((await query(conn, sql.counts(source)))[0], (await query(conn, sql.counts(database)))[0]);
    if (gap) throw new Error(`the copy is incomplete: ${gap} (a right of ${conn.info.user} is missing: run \`wts db setup\`)`);
  },

  async dropDatabase(conn, database) {
    await query(conn, sql.drop(database));
  },

  setup: {
    superuserDefault: "root",
    async toolVersions(conn) {
      return `mysql, mysqldump ${await clientVersions(conn)}${conn.docker === undefined ? " on PATH" : ` inside ${conn.docker}`}`;
    },
    async inspect(su, req) {
      const rows = await query(su, setupSql.inspect(req.role, req.source));
      let loginOk = false;
      if (rows.some((r) => r[0] === "account" && unhex(r[2]) === "%")) {
        try {
          loginOk = (await query({ ...su, info: { ...su.info, user: req.role, password: req.password } }, "SELECT 1;"))[0]?.[0] === "1";
        } catch {
          loginOk = false; // a wrong password or a locked account: setup aligns both
        }
      }
      return mySetupState(rows, su.info.user, req, loginOk);
    },
    plan: (state, req) => mySetupPlan(state as MySetupState, req),
    async execute(su, statement) {
      await query(su, statement);
    },
    warnings: (state, req) => mySetupWarnings(state as MySetupState, req),
    printSql: (req) => myPrintSql(req),
  },
};

// ---- wts db setup (8b4, G8) ------------------------------------------------------------------

/** The read-only queries setup runs as the superuser, and the statements it may run (G8 rule 3). */
export const setupSql = {
  /** The probe's rows (everyone's grants: the superuser sees them all), plus the user's accounts, the databases, and binary logging. */
  inspect: (role: string, source: string) =>
    [
      sql.probe(source).replace("\nSELECT 'end';", ""),
      // A superuser's APPLICABLE_ROLES lists only its own roles; role_edges lists every granted role.
      "SELECT 'role', HEX(TO_USER), HEX(TO_HOST), HEX(FROM_USER) FROM mysql.role_edges;",
      `SELECT 'account', HEX(USER), HEX(HOST), HEX(COALESCE(ATTRIBUTE, '')) FROM information_schema.USER_ATTRIBUTES WHERE USER = ${literal(role)};`,
      "SELECT 'database', HEX(SCHEMA_NAME) FROM information_schema.SCHEMATA;",
      `SELECT 'marked', HEX(TABLE_SCHEMA) FROM information_schema.TABLES WHERE TABLE_NAME = ${literal(MARKER_TABLE)};`,
      "SELECT 'binlog', @@GLOBAL.log_bin, @@GLOBAL.log_bin_trust_function_creators;",
      "SELECT 'end';",
    ].join("\n"),
  /** The user and its wts marker in one statement (decision 7n): a user setup made always carries it. */
  createUser: (role: string, password: string) => `CREATE USER ${account(role)} IDENTIFIED BY ${textString(password)} COMMENT ${textString(roleMarker(role))};`,
  alignPassword: (role: string, password: string) => `ALTER USER ${account(role)} IDENTIFIED BY ${textString(password)} ACCOUNT UNLOCK;`,
  grantSource: (role: string, source: string) => `GRANT ${SOURCE_PRIVILEGES.join(", ")} ON ${grantName(source)}.* TO ${account(role)};`,
  grantShowRoutine: (role: string) => `GRANT SHOW_ROUTINE ON *.* TO ${account(role)};`,
  grantCopies: (role: string, pattern: string) => `GRANT ${COPY_PRIVILEGES.join(", ")} ON ${pattern}.* TO ${account(role)};`,
};

interface MySetupState extends SetupState {
  type: "mysql";
  version: string;
  grants: GrantRow[];
  roles: string[];
  /** Accounts with the role's user name: host and the user's COMMENT (from its attribute). */
  accounts: { host: string; comment: string | null }[];
  loginOk: boolean;
  databases: string[];
  marked: string[];
  binlog: boolean;
  trustCreators: boolean;
}

/** The answer of setup's inspect query, checked for shape; throws when the superuser cannot do setup. */
export function mySetupState(rows: string[][], suUser: string, req: SetupRequest, loginOk: boolean): MySetupState {
  const probeRows = [...rows.filter((r) => ["who", "source", "global", "schema", "table", "column", "role"].includes(r[0])), ["end"]];
  let a: ProbeAnswer;
  try {
    a = parseProbe(probeRows);
  } catch {
    throw new WtsError("wts db setup: the server gave an answer wts cannot read");
  }
  if (userOf(a.currentUser) !== suUser || userOf(a.sessionUser) !== suUser) throw new WtsError(`wts db setup: the superuser session runs as ${a.currentUser} (logged in as ${a.sessionUser}), not as ${suUser}`);
  if (!serverAtLeast(a.version, MIN_SERVER)) throw new WtsError(`wts db setup: mysql ${a.version} is below 8.0.21, which has no user COMMENT for the wts user marker (decision 7n)`);
  const suRights = a.grants.filter((g) => g.grantee === granteeOf(a.currentUser) && g.level === "global");
  if (!suRights.some((g) => g.privilege === "CREATE USER") || !suRights.some((g) => g.grantable)) throw new WtsError(`wts db setup: ${suUser} lacks CREATE USER or GRANT OPTION; setup needs a superuser for this run (to create the user and grant), and never stores it`);
  if (!a.sourceVisible) throw new WtsError(`wts db setup: source database ${req.source} not found on the server`);
  const accounts = rows.filter((r) => r[0] === "account").map((r) => {
    if (r.length !== 4) throw new WtsError("wts db setup: the server gave an answer wts cannot read (account)");
    const attr = unhex(r[3]);
    let comment: string | null = null;
    try {
      const j = attr === "" ? null : (JSON.parse(attr) as { comment?: unknown });
      comment = j && typeof j.comment === "string" ? j.comment : null;
    } catch {
      comment = null;
    }
    return { host: unhex(r[2]), comment };
  });
  const bin = rows.find((r) => r[0] === "binlog");
  if (!bin || bin.length !== 3 || !rows.some((r) => r.join("|") === "end")) throw new WtsError("wts db setup: the server gave an answer wts cannot read (binlog)");
  return {
    type: "mysql",
    version: a.version,
    grants: a.grants,
    roles: a.roles,
    accounts,
    loginOk,
    databases: rows.filter((r) => r[0] === "database").map((r) => unhex(r[1])),
    marked: rows.filter((r) => r[0] === "marked").map((r) => unhex(r[1])),
    binlog: bin[1] === "1",
    trustCreators: bin[2] === "1",
  };
}

/** Rights `grantee` has on one pattern or name, as information_schema lists them. */
const rightsOn = (s: MySetupState, grantee: string, on: string) => new Set(s.grants.filter((g) => g.grantee === grantee && g.level === "schema" && g.on === on).map((g) => g.privilege));

/** 8b4 for mysql: what to create, align and grant (G8: never DROP, REVOKE, ALTER DATABASE or OWNER). */
export function mySetupPlan(s: MySetupState, req: SetupRequest): SetupStep[] {
  const { role, source } = req;
  textString(req.password);
  optionFile(req.password); // refused here, before any statement, if the tools could not use it
  const pattern = copyPattern(req.nameTemplate, source);
  const grantee = `'${role}'@'%'`;
  const steps: SetupStep[] = [];
  const grants = (fresh: boolean) => {
    const src = rightsOn(s, grantee, grantName(source).slice(1, -1));
    steps.push(!fresh && SOURCE_PRIVILEGES.every((p) => src.has(p)) ? { status: "unchanged", text: `unchanged read rights of ${role} on ${source}` } : { status: "granted", text: `granted ${SOURCE_PRIVILEGES.join(", ")} on ${source} to ${role}`, sql: setupSql.grantSource(role, source) });
    const cp = rightsOn(s, grantee, pattern.slice(1, -1));
    steps.push(!fresh && COPY_PRIVILEGES.every((p) => cp.has(p)) ? { status: "unchanged", text: `unchanged rights of ${role} on the copies (${pattern.slice(1, -1)})` } : { status: "granted", text: `granted the copies' rights on ${pattern.slice(1, -1)} to ${role}`, sql: setupSql.grantCopies(role, pattern) });
    const sr = s.grants.some((g) => g.grantee === grantee && g.level === "global" && g.privilege === "SHOW_ROUTINE");
    steps.push(!fresh && sr ? { status: "unchanged", text: `unchanged SHOW_ROUTINE of ${role}` } : { status: "granted", text: `granted SHOW_ROUTINE to ${role} (read routine definitions, for mysqldump --routines)`, sql: setupSql.grantShowRoutine(role) });
  };
  if (s.accounts.length === 0) {
    steps.push({ status: "created", text: `created user ${role}@'%' (with its wts user marker)`, sql: setupSql.createUser(role, req.password) });
    grants(true);
    return steps;
  }
  // Decision 7n: only the '%' account setup created (its COMMENT is exactly the marker) is changed.
  const other = s.accounts.find((a) => a.host !== "%");
  if (other) throw new WtsError(`wts db setup: user ${role}@${other.host} exists and setup does not manage it; name a user that does not exist yet in the admin variable`, 2); // guard:G8.7n
  if (s.accounts[0].comment !== roleMarker(role)) throw new WtsError(`wts db setup: user ${role} already exists and was not created by wts db setup (it has no wts user marker), so setup does not change it. Name a user that does not exist yet in the admin variable; a person checks ${role} and drops or renames it if it is a leftover`, 2); // guard:G8.7n
  // G8 rule 4: a marked user that could drop or change the source is reported, never revoked.
  const why = grantsVerdict(s.grants, s.roles, grantee, role, source);
  if (why) throw new WtsError(`wts db setup: ${why}; setup never adopts such a user and never revokes anything. Use another user: name one that does not exist yet in the admin variable`, 2); // guard:G8.4
  steps.push(s.loginOk ? { status: "unchanged", text: `unchanged user ${role} (password, not locked)` } : { status: "aligned", text: `aligned the password of ${role} (and unlocked it)`, sql: setupSql.alignPassword(role, req.password) });
  grants(false);
  return steps;
}

/** 8b7, read-only: who else can drop the source, databases the copies' pattern already covers, binary logging. */
export function mySetupWarnings(s: MySetupState, req: SetupRequest): string[] {
  const out: string[] = [];
  const fromGrantees = [...new Set(s.grants.filter((g) => granteeUser(g.grantee) === req.fromUser).map((g) => g.grantee))];
  for (const g of fromGrantees) {
    const why = grantsVerdict(s.grants, s.roles, g, req.fromUser, req.source);
    if (why) out.push(`user ${g} can drop or change ${req.source} (${why}), so anything holding ${req.fromEnv} can drop it outside wts (README "Hardening")`);
  }
  let pattern: string | undefined;
  try {
    pattern = copyPattern(req.nameTemplate, req.source).slice(1, -1);
  } catch {
    pattern = undefined;
  }
  if (pattern) {
    const covered = s.databases.filter((d) => grantMatches(pattern!, d) && !s.marked.includes(d));
    if (covered.length) out.push(`${req.role} gets every right on ${covered.join(", ")} too (they match ${pattern} and are not wts copies); rename them or change the name template (README "Hardening")`);
  }
  out.push(`${req.role} can create and drop triggers and events in ${req.source} (TRIGGER and EVENT are needed to copy them); it cannot drop or alter the database or its tables (README "Hardening")`);
  if (s.binlog && !s.trustCreators) out.push(`binary logging is on and log_bin_trust_function_creators is off: copying a source with triggers or stored functions as ${req.role} may be refused by the server (README "Hardening")`);
  return out;
}

/** --print-sql: every statement, in order, with the condition it runs under. */
export function myPrintSql(req: Omit<SetupRequest, "password">): string[] {
  const { role, source } = req;
  const pw = "<password>";
  return [
    "-- read-only, as the superuser:",
    setupSql.inspect(role, source),
    `-- when no user ${role} exists (created with its wts user marker in the same statement):`,
    setupSql.createUser(role, pw),
    `-- when ${role}@'%' exists, carries the wts user marker, and cannot log in with the password (another account of ${role}, an unmarked one, or one with more rights on ${source} is refused, never changed):`,
    setupSql.alignPassword(role, pw),
    `-- when it lacks one of the read rights on ${source}:`,
    setupSql.grantSource(role, source),
    "-- when it lacks one of the rights on the copies:",
    setupSql.grantCopies(role, copyPattern(req.nameTemplate, source)),
    "-- when it cannot read routine definitions yet:",
    setupSql.grantShowRoutine(role),
    `-- then, as ${role} (the same probe create runs); it must say "cannot drop":`,
    sql.probe(source),
  ];
}
