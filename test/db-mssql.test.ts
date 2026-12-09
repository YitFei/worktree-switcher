// The mssql dialect without a server (slice 13h): quoting that depends on no setting, the sqlcmd
// call (no shell, no password on argv, no $(var) substitution, no container SQLCMD*/ODBC* variable),
// the G1 probe's verdict (deny by default), the RESTORE moves, and `wts db setup`'s builder: the G8
// static test, decision 7n (only a login setup created is changed) and G8 rule 4. Each guard test
// fails when its guard is removed. The real server runs in the CI db job (test/ci/mssql.sh and
// test/db-live-mssql.test.ts).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { dockerSources, dockerTarget } from "../src/db/docker.js";
import { formatMarker } from "../src/db/guards.js";
import { ADOPT_HASH, ADOPT_PROC, ALLOWED_DATABASE, ALLOWED_SERVER, ident, literal, moves, mssql, mssqlHashMatches, msPrintSql, msSetupPlan, msSetupState, probeVerdict, roleMarker, rows, SESSION, setupSql, sql, sqlcmdCall } from "../src/db/mssql.js";
import { commandLine, toolEnv, tools, type ToolCall, type ToolRunner } from "../src/db/run-tool.js";

const CID = "c".repeat(64);
const TARGET = { container: "dev-ms", endpoint: "npipe:////./pipe/docker_engine", engineId: "E1", containerId: CID, unset: ["SQLCMDINI", "SQLCMDSERVER", "ODBCSYSINI", "SQLCMDPASSWORD"] };
const conn = (over: Partial<Conn> = {}): Conn => ({ url: "x", info: { host: "localhost", port: 1433, database: "app", user: "wts_app", password: "Pw-1'x" }, docker: "dev-ms", dockerPort: 1433, dockerTarget: TARGET, ...over });

/** Payloads from the postgres reviews, in their T-SQL and sqlcmd forms. */
const PAYLOADS = ["it's", "x'; DROP DATABASE app; --", "]] ; DROP DATABASE [app] --", "$(SQLCMDUSER)", "$(x", "a\\'b\\", "-- /* */", "N'", "GO", ":r /etc/passwd", "!! id", "'; :connect evil --"];

// ---- quoting ------------------------------------------------------------------------------------

test("literal: ' doubled, everything else as is; no setting changes what the bytes mean", () => {
  assert.equal(literal("it's"), "N'it''s'");
  for (const p of PAYLOADS) {
    const l = literal(p);
    assert.match(l, /^N'(?:[^']|'')*'$/, l); // one literal: every inner ' is doubled
    assert.equal(l.slice(2, -1).replace(/''/g, "'"), p);
  }
});

test("literal: a line break, any control or non-ASCII character is refused (a GO or :command could start a line; code pages differ)", () => {
  for (const p of ["a\nGO\nDROP DATABASE app", "a\r\n:r evil.sql", "\t", "表", "é", "\u0000", "a\u2028b"]) assert.throws(() => literal(p), /only printable ASCII/, JSON.stringify(p));
});

test("ident: a bracketed database name; anything that would need escaping is refused", () => {
  assert.equal(ident("app_feat"), "[app_feat]");
  for (const bad of ["a]b", "a[b", "a b", "a'b", "a\"b", "a;b", "", "表"]) assert.throws(() => ident(bad), /not a database name wts accepts/, bad);
});

test("the marker of a worktree path with payloads is one literal of printable ASCII", () => {
  const worktree = "C:\\src\\wt-表'; $(SQLCMDUSER) ]] GO --";
  const marker = formatMarker({ wts: "abc", worktree, database: "app_wt", source: "app", created: "2026-12-09T00:00:00.000Z" });
  for (const s of [sql.writeMarker("app_wt", marker), sql.drop("app_wt", marker, false)]) {
    assert.ok(s.includes(literal(marker)), s);
    assert.ok(/^[\x20-\x7e\n]*$/.test(s), "plain ASCII");
  }
});

/** Every statement the dialect and setup can send, with payloads where values go. */
function statements(): string[] {
  const marker = formatMarker({ wts: "abc", worktree: "C:\\x\\wt'$(a)", database: "app_wt", source: "app", created: "c" });
  const req = { role: "wts_app", source: "app", fromUser: "app", fromEnv: "DEV", nameTemplate: "app_wt_{worktree}" };
  return [
    sql.version(), sql.exists("app_wt"), sql.state("app_wt"), sql.readMarker("app_wt"), sql.writeMarker("app_wt", marker), sql.drop("app_wt", marker, true), sql.drop("app_wt", marker, false),
    sql.paths(), sql.files("app"), sql.backup("app", "/var/opt/mssql/data/wts-snapshot-app_wt.bak"), sql.restore("app_wt", "/b/x.bak", [{ logical: "app's data", physical: "/d/app_wt.mdf" }]),
    sql.probe("app"), ...msPrintSql(req).filter((s) => !s.startsWith("--")), SESSION,
  ];
}
const code = (s: string) => s.replace(/N'(?:[^']|'')*'/g, "N''"); // literals carry values, not syntax

test("no statement uses \"...\" (QUOTED_IDENTIFIER), and every system object is written sys.x", () => {
  for (const s of statements()) {
    assert.ok(!code(s).includes('"'), s);
    for (const m of code(s).matchAll(/\b(sp_\w+|fn_\w+|extended_properties|databases|database_files|server_permissions|database_permissions|login_token|user_token|server_principals|database_principals|sql_logins|server_role_members|database_role_members)\b/g)) {
      const before = code(s).slice(0, m.index);
      assert.ok(/sys\.$/.test(before), `${m[0]} is not sys.-qualified in: ${s}`);
    }
  }
});

test("no line of a statement starts with a value: a payload can never become GO or a :command", () => {
  for (const s of statements()) {
    for (const line of s.split("\n")) assert.match(line, /^(SET |SELECT |USE \[|IF |BEGIN |ELSE |EXEC |BACKUP |RESTORE |CREATE |ALTER |GRANT |COMMIT |ADD SIGNATURE )/, line);
  }
});

// ---- the sqlcmd call ----------------------------------------------------------------------------

test("sqlcmd: statements on stdin after the session settings; -x (no $(var) substitution), -b, the container's 127.0.0.1, an explicit user and database", () => {
  const call = sqlcmdCall(conn(), "/opt/mssql-tools18/bin/sqlcmd", "master", sql.exists("app_wt"));
  assert.deepEqual(call.argv, ["/opt/mssql-tools18/bin/sqlcmd", "-S", "tcp:127.0.0.1,1433", "-U", "wts_app", "-d", "master", "-C", "-b", "-x", "-r1", "-h", "-1", "-y", "8000", "-l", "30", "-i", "/dev/stdin"]);
  assert.ok(call.stdin!.startsWith(`${SESSION}\n`));
  assert.ok(call.stdin!.includes(sql.exists("app_wt")));
});

test("the password only in SQLCMDPASSWORD, passed by name with docker exec -e, never on argv", () => {
  const call = sqlcmdCall(conn(), "/opt/mssql-tools18/bin/sqlcmd", "master", "SELECT 1;");
  assert.deepEqual(call.env, { SQLCMDPASSWORD: "Pw-1'x" });
  const argv = commandLine(call);
  assert.ok(!argv.some((a) => a.includes("Pw-1")), argv.join(" "));
  assert.deepEqual(argv.slice(0, 7), ["docker", "-H", TARGET.endpoint, "exec", "-i", "-e", "SQLCMDPASSWORD"]);
});

test("the container's own SQLCMD*/ODBC* variables (SQLCMDINI runs a script; SQLCMDSERVER picks the server) are cleared, except the password wts passes", () => {
  const argv = commandLine(sqlcmdCall(conn(), "/opt/mssql-tools18/bin/sqlcmd", "master", "SELECT 1;"));
  const at = argv.indexOf("dev-ms");
  assert.deepEqual(argv.slice(at, at + 8), ["dev-ms", "env", "-u", "SQLCMDINI", "-u", "SQLCMDSERVER", "-u", "ODBCSYSINI"]);
  assert.equal(argv[at + 8], "/opt/mssql-tools18/bin/sqlcmd");
});

test("dockerTarget lists the container's SQLCMD* and ODBC* names to clear (names only), and PG* as before", () => {
  const real = dockerSources.cli;
  const env = process.env.DOCKER_HOST;
  delete process.env.DOCKER_HOST;
  dockerSources.cli = (args) => {
    if (args[0] === "context") return "npipe:////./pipe/docker_engine\n";
    if (args[2] === "info") return "E1\n";
    return `${CID}\nPATH\nACCEPT_EULA\nMSSQL_SA_PASSWORD\nSQLCMDINI\nsqlcmduser\nODBCINI\nPGDATA\n`;
  };
  try {
    assert.deepEqual(dockerTarget("dev-ms", {}).unset, ["SQLCMDINI", "sqlcmduser", "ODBCINI", "PGDATA"]);
  } finally {
    dockerSources.cli = real;
    if (env !== undefined) process.env.DOCKER_HOST = env;
  }
});

test("host mode: the inherited SQLCMD*/ODBC* variables are dropped; and this version refuses host mode for mssql", async () => {
  const call = sqlcmdCall(conn(), "sqlcmd", "master", "SELECT 1;");
  const env = toolEnv({ ...call, docker: undefined }, { PATH: "p", SQLCMDINI: "/evil.sql", SQLCMDSERVER: "evil", odbcsysini: "/x" });
  assert.deepEqual(Object.keys(env).sort(), ["PATH", "SQLCMDPASSWORD"]);
  assert.throws(() => sqlcmdCall(conn({ docker: undefined, dockerTarget: undefined }), "sqlcmd", "master", "SELECT 1;"), /host mode is not supported by this version of wts/);
  await assert.rejects(mssql.checkTools(conn({ docker: undefined, dockerTarget: undefined })), /host mode is not supported/);
});

// ---- rows and the G1 probe -------------------------------------------------------------------------

test("rows: only wts|...|. lines are values (padding, prompts and messages are not)", () => {
  assert.deepEqual(rows("Changed language setting to us_english.\nwts|1|.   \n\n1> wts|x|.\nwts|a|b|.\r\n"), [["1"], ["a", "b"]]);
});

const SERVER_ROW = (over: Partial<Record<"session" | "login" | "tokens" | "perms" | "grants" | "owner", string>> = {}) =>
  `wts|${over.session ?? "wts_app"}|${over.login ?? "wts_app"}|${over.tokens ?? "SQL LOGIN:wts_app,SERVER ROLE:public"}|${over.perms ?? "CONNECT SQL,VIEW ANY DATABASE,CREATE ANY DATABASE"}|${over.grants ?? "0"}|${over.owner ?? "app"}|.`;
const DB_ROW = (over: Partial<Record<"user" | "tokens" | "perms" | "grants", string>> = {}) =>
  `wts|${over.user ?? "wts_app"}|${over.tokens ?? "SQL USER:wts_app,ROLE:public,ROLE:db_backupoperator"}|${over.perms ?? "CONNECT,BACKUP DATABASE,BACKUP LOG,CHECKPOINT"}|${over.grants ?? "0"}|.`;
const probe = (s = SERVER_ROW(), d = DB_ROW()) => probeVerdict(`${s}\n${d}\n`, "wts_app", "app");

test("G1 probe: the restricted login with exactly setup's rights cannot drop the source", () => {
  assert.equal(probe(), null);
  assert.equal(probe(SERVER_ROW({ perms: ALLOWED_SERVER.join(",") }), DB_ROW({ perms: ALLOWED_DATABASE.join(",") })), null);
  assert.equal(probeVerdict(`${SERVER_ROW({ session: "WTS_APP", login: "Wts_App" })}\n${DB_ROW()}`, "wts_app", "app"), null, "login names compare case-insensitively");
});

test("G1 probe: every right outside the allowed sets is a reason (deny by default)", () => {
  const cases: [string | null, RegExp][] = [
    [probe(SERVER_ROW({ tokens: "SQL LOGIN:wts_app,SERVER ROLE:public,SERVER ROLE:sysadmin" })), /member of server role sysadmin/],
    [probe(SERVER_ROW({ tokens: "SQL LOGIN:wts_app,SERVER ROLE:dbcreator" })), /member of server role dbcreator/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,CONTROL SERVER" })), /server right CONTROL SERVER/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,ALTER ANY DATABASE" })), /server right ALTER ANY DATABASE/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,ALTER ANY LOGIN" })), /server right ALTER ANY LOGIN/],
    [probe(SERVER_ROW({ grants: "1" })), /rights on other logins/],
    [probe(SERVER_ROW({ owner: "WTS_APP" })), /wts_app owns app/],
    [probe(undefined, DB_ROW({ tokens: "SQL USER:wts_app,ROLE:public,ROLE:db_owner" })), /member of db_owner in app/],
    [probe(undefined, DB_ROW({ tokens: "SQL USER:wts_app,ROLE:db_ddladmin" })), /member of db_ddladmin in app/],
    [probe(undefined, DB_ROW({ perms: "CONNECT,CONTROL" })), /right CONTROL in app/],
    [probe(undefined, DB_ROW({ perms: "CONNECT,ALTER" })), /right ALTER in app/],
    [probe(undefined, DB_ROW({ perms: "CONNECT,ALTER ANY ROLE" })), /right ALTER ANY ROLE in app/],
    [probe(undefined, DB_ROW({ grants: "2" })), /rights on other users in app/],
    [probe(undefined, DB_ROW({ user: "dbo", tokens: "SQL USER:dbo,SQL USER:wts_app" })), /not one database user/],
  ];
  for (const [why, re] of cases) assert.match(why ?? "null", re);
});

test("G1 probe (13d review B7): a session that is not the admin login, or an answer of another shape, never passes", () => {
  assert.match(probe(SERVER_ROW({ login: "app" })) ?? "", /the session runs as app/);
  assert.match(probe(SERVER_ROW({ session: "sa" })) ?? "", /logged in as sa/);
  for (const out of ["", SERVER_ROW(), `${SERVER_ROW()}\n${DB_ROW()}\n${DB_ROW()}`, `${SERVER_ROW().replace("|0|", "|x|")}\n${DB_ROW()}`, `wts|a|.\n${DB_ROW()}`]) {
    assert.match(probeVerdict(out, "wts_app", "app") ?? "", /answer wts cannot read/, out);
  }
  assert.match(probe(SERVER_ROW({ owner: "" })) ?? "", /not found on the server/);
});

// ---- snapshot pieces -------------------------------------------------------------------------------

test("RESTORE moves: the copy's own files next to the server's; never REPLACE; only data and log files", () => {
  const m = moves([["1", "ROWS", "app"], ["2", "LOG", "app_log"], ["3", "ROWS", "app's 2nd"]], "app_wt", "/var/opt/mssql/data", "/var/opt/mssql/log");
  assert.deepEqual(m, [
    { logical: "app", physical: "/var/opt/mssql/data/app_wt.mdf" },
    { logical: "app_log", physical: "/var/opt/mssql/log/app_wt_2.ldf" },
    { logical: "app's 2nd", physical: "/var/opt/mssql/data/app_wt_3.ndf" },
  ]);
  const r = sql.restore("app_wt", "/b/wts-snapshot-app_wt.bak", m);
  assert.match(r, /^RESTORE DATABASE \[app_wt\] FROM DISK = N'\/b\/wts-snapshot-app_wt\.bak' WITH MOVE N'app' TO N'\/var\/opt\/mssql\/data\/app_wt\.mdf', .*MOVE N'app''s 2nd' TO .*, RECOVERY;$/);
  assert.doesNotMatch(r, /REPLACE/);
  assert.match(sql.backup("app", "/b/x.bak"), /WITH COPY_ONLY, INIT, FORMAT;$/);
  assert.throws(() => moves([["1", "ROWS", "a"], ["3", "FILESTREAM", "fs"]], "x", "/d", "/l"), /FILESTREAM file/);
  assert.throws(() => moves([], "x", "/d", "/l"), /no files/);
});

test("drop: one batch that drops only while the marker is the one just checked; SINGLE_USER only with --force", () => {
  const d = sql.drop("app_wt", "wts-owner:v1:{}", false);
  assert.match(d, /^IF \(SELECT CAST\(e\.value AS nvarchar\(4000\)\) FROM \[app_wt\]\.sys\.extended_properties e WHERE e\.class = 0 AND e\.name = N'wts_owner'\) = N'wts-owner:v1:\{\}'\nBEGIN DROP DATABASE \[app_wt\]; END\nELSE RAISERROR/);
  assert.doesNotMatch(d, /SINGLE_USER/);
  assert.match(sql.drop("app_wt", "m", true), /BEGIN ALTER DATABASE \[app_wt\] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE \[app_wt\]; END/);
  assert.match(sql.writeMarker("app_wt", "m"), /IF EXISTS .* EXEC sys\.sp_updateextendedproperty .*\nELSE BEGIN EXEC sys\.sp_addextendedproperty/);
});

let realTools: ToolRunner;
let calls: ToolCall[];
beforeEach(() => {
  realTools = { ...tools };
  calls = [];
});
afterEach(() => Object.assign(tools, realTools));

test("dropDatabase without the checked marker does nothing; readMarker of a database that is not ONLINE (left RESTORING) is null", async () => {
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[0] === "test") return "";
    if (call.stdin?.includes("state_desc")) return "wts|RESTORING|.\n";
    return assert.fail(`unexpected: ${call.stdin}`);
  };
  await assert.rejects(mssql.dropDatabase(conn(), "app_wt", { force: false }), /only with the marker just checked/);
  assert.equal(calls.length, 0);
  assert.equal(await mssql.readMarker(conn(), "app_wt"), null);
  assert.ok(!calls.some((c) => c.stdin?.includes("extended_properties")), "no read of a database that cannot be opened");
});

test("snapshot: BACKUP to the server's backup directory, RESTORE with MOVE, the .bak deleted even when RESTORE fails", async () => {
  const lines: string[] = [];
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[0] === "test" || call.argv[0] === "rm") return "";
    const s = call.stdin ?? "";
    if (s.includes("InstanceDefaultBackupPath")) return "wts|/var/opt/mssql/data/|/var/opt/mssql/data/|/var/opt/mssql/log/|.\n";
    if (s.includes("HAS_PERMS_BY_NAME")) return "wts|1|.\n";
    if (s.includes("sys.database_files")) return "wts|1|ROWS|app|.\nwts|2|LOG|app_log|.\n";
    if (s.includes("BACKUP DATABASE")) return "";
    if (s.includes("RESTORE DATABASE")) throw new Error("sqlcmd failed: disk full");
    return assert.fail(s);
  };
  await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, (l) => lines.push(l)), /disk full/);
  const backup = calls.find((c) => c.stdin?.includes("BACKUP DATABASE"))!;
  assert.ok(backup.stdin!.includes("BACKUP DATABASE [app] TO DISK = N'/var/opt/mssql/data/wts-snapshot-app_wt.bak' WITH COPY_ONLY"));
  const restore = calls.find((c) => c.stdin?.includes("RESTORE DATABASE"))!;
  assert.ok(restore.stdin!.includes("MOVE N'app_log' TO N'/var/opt/mssql/log/app_wt_2.ldf'"));
  assert.deepEqual(calls.at(-1)!.argv, ["rm", "-f", "--", "/var/opt/mssql/data/wts-snapshot-app_wt.bak"]);
  assert.equal(calls.at(-1)!.docker, "dev-ms");
  assert.match(lines[0], /^BACKUP DATABASE app WITH COPY_ONLY to \/var\/opt\/mssql\/data\/wts-snapshot-app_wt\.bak/);
});

/** A server that answers every snapshot statement; `canAdopt` is the HAS_PERMS_BY_NAME answer. */
function snapshotServer(canAdopt: string) {
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[0] === "test" || call.argv[0] === "rm") return "";
    const s = call.stdin ?? "";
    if (s.includes("InstanceDefaultBackupPath")) return "wts|/var/opt/mssql/data/|/var/opt/mssql/data/|/var/opt/mssql/log/|.\n";
    if (s.includes("HAS_PERMS_BY_NAME")) return `wts|${canAdopt}|.\n`;
    if (s.includes("sys.database_files")) return "wts|1|ROWS|app|.\n";
    if (/BACKUP DATABASE|RESTORE DATABASE|EXEC \[master\]/.test(s)) return "";
    return assert.fail(s);
  };
}

test("decision 7o: after RESTORE the login runs the adopt procedure on its copy, then the .bak is deleted", async () => {
  snapshotServer("1");
  await mssql.snapshot(conn(), "app", "app_wt", 900, () => {});
  const step = /BACKUP DATABASE|RESTORE DATABASE|EXEC \[master\]\.\[dbo\]\.\[wts_adopt_v1\] @db = N'app_wt';|HAS_PERMS_BY_NAME/;
  const order = calls.map((c) => (c.argv[0] === "rm" ? "rm" : (step.exec(c.stdin ?? "")?.[0] ?? ""))).filter(Boolean);
  assert.deepEqual(order, ["HAS_PERMS_BY_NAME", "BACKUP DATABASE", "RESTORE DATABASE", "EXEC [master].[dbo].[wts_adopt_v1] @db = N'app_wt';", "rm"]);
});

test("decision 7o: a login that cannot run the adopt procedure is refused before BACKUP (no copy is left behind)", async () => {
  snapshotServer("0");
  await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, () => {}), /cannot run master\.dbo\.wts_adopt_v1.*run wts db setup/);
  assert.ok(!calls.some((c) => /BACKUP|RESTORE/.test(c.stdin ?? "")));
});

test("snapshot: a server directory that is not a plain Linux path is refused before BACKUP", async () => {
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[0] === "test") return "";
    return "wts|C:\\Program Files\\backup|/d|/l|.\n";
  };
  await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, () => {}), /not a plain Linux path/);
  assert.ok(!calls.some((c) => c.stdin?.includes("BACKUP")));
});

// ---- wts db setup (8b4, G8, 7n) ---------------------------------------------------------------------

const REQ = { role: "wts_app", password: "Pa55-word-1", source: "app", fromUser: "app", fromEnv: "MS_DEV_DB_URL", nameTemplate: "app_wt_{worktree}" };

/** A SQL Server password hash of `pw` (0x0200, salt, SHA-512 of UTF-16LE password + salt). */
function hashOf(pw: string): string {
  const salt = crypto.randomBytes(4);
  return `0x0200${salt.toString("hex")}${crypto.createHash("sha512").update(Buffer.concat([Buffer.from(pw, "utf16le"), salt])).digest("hex")}`.toUpperCase().replace(/^0X/, "0x");
}

const RIGHTS = "wts|sa|sa|1|16|.";
const FACTS = "wts|app|0|.\nwts||.";
/** The role query's answer: a login row (or none) and the source row. */
function roleRows(login: Partial<Record<"disabled" | "db" | "lang" | "hash" | "roles" | "createAny" | "marker", string>> | null, src: Partial<Record<"mapped" | "taken" | "roles", string>> = {}): string {
  const l = login && `wts|${login.disabled ?? "0"}|${login.db ?? "master"}|${login.lang ?? "us_english"}|${login.hash ?? hashOf(REQ.password)}|${login.roles ?? ""}|${login.createAny ?? "1"}|${login.marker ?? roleMarker("wts_app")}|.`;
  const s = `wts|${src.mapped ?? (login ? "wts_app" : "")}|${src.taken ?? "0"}|${src.roles ?? (login ? "db_backupoperator" : "")}|.`;
  return [l, s].filter(Boolean).join("\n");
}
/** The adopt query's answer (7o): exactly what setup creates, with EXECUTE granted, unless overridden. */
function adoptRow(a: Partial<Record<"proc" | "hash" | "signed" | "key" | "type" | "signers" | "rights" | "roles" | "granted", string>> = {}): string {
  return `wts|${a.proc ?? "1"}|${a.hash ?? ADOPT_HASH}|${a.signed ?? "1"}|${a.key ?? "NA"}|${a.type ?? "C"}|${a.signers ?? "1"}|${a.rights ?? "G:CONNECT SQL,G:CONTROL SERVER"}|${a.roles ?? ""}|${a.granted ?? "1"}|.`;
}
const ADOPT_NONE = "wts|0||0|||0|||0|.";
const plan = (role: string, facts = FACTS, adopt = adoptRow()) => msSetupPlan(msSetupState(RIGHTS, facts, role, adopt, "sa", "app"), REQ);

test("setup: a new login is created with its marker in one transaction, then CREATE ANY DATABASE, the user in the source, db_backupoperator", () => {
  const steps = plan(roleRows(null), FACTS, ADOPT_NONE);
  assert.deepEqual(steps.map((s) => `${s.status} ${s.text}`), [
    "created created login wts_app (and its wts login marker in master)",
    "granted granted CREATE ANY DATABASE to wts_app",
    "created created user wts_app in app",
    "granted granted db_backupoperator in app to wts_app",
    "created created procedure master.dbo.wts_adopt_v1, signed by certificate wts_adopt_v1 (private key removed) and its login wts_adopt_v1_signer",
    "granted granted EXECUTE on wts_adopt_v1 to wts_app",
  ]);
  assert.match(steps[0].sql!, /^BEGIN TRANSACTION;\nCREATE LOGIN \[wts_app\] WITH PASSWORD = N'Pa55-word-1', DEFAULT_DATABASE = \[master\], DEFAULT_LANGUAGE = \[us_english\], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;\nCREATE USER \[wts_app\] FOR LOGIN \[wts_app\];\nEXEC sys\.sp_addextendedproperty @name = N'wts_role', @value = N'wts-role:v1:\{"role":"wts_app","by":"wts db setup"\}', @level0type = N'USER', @level0name = N'wts_app';\nCOMMIT TRANSACTION;$/);
});

test("setup, second run: a marked login with the same password, defaults and grants is all unchanged", () => {
  const steps = plan(roleRows({}));
  assert.ok(steps.every((s) => s.status === "unchanged" && s.sql === undefined), steps.map((s) => s.text).join("\n"));
  assert.equal(steps.length, 6);
});

test("setup: a marked login is aligned (enabled, defaults, password) and its missing grants added; never revoked", () => {
  const steps = plan(roleRows({ disabled: "1", db: "app", lang: "Deutsch", hash: hashOf("other"), createAny: "0" }, { mapped: "", roles: "" }));
  assert.deepEqual(steps.filter((s) => s.sql).map((s) => s.sql!.split("\n").at(-1)), [
    "ALTER LOGIN [wts_app] ENABLE;",
    "ALTER LOGIN [wts_app] WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];",
    "ALTER LOGIN [wts_app] WITH PASSWORD = N'Pa55-word-1';",
    "GRANT CREATE ANY DATABASE TO [wts_app];",
    "CREATE USER [wts_app] FOR LOGIN [wts_app];",
    "ALTER ROLE [db_backupoperator] ADD MEMBER [wts_app];",
  ]);
});

test("decision 7n: an existing login without the wts login marker is refused by name, whatever its rights", () => {
  for (const marker of ["", "wts-role:v1:{\"role\":\"other\",\"by\":\"wts db setup\"}", `${roleMarker("wts_app")} `]) {
    assert.throws(() => plan(roleRows({ marker, roles: "", createAny: "0" })), (e: Error & { exitCode?: number }) => /login wts_app already exists and was not created by wts db setup/.test(e.message) && e.exitCode === 2, marker);
  }
  assert.throws(() => plan(roleRows(null, { taken: "1" })), /a user named wts_app already exists in app and is not mapped/);
});

test("G8 rule 4: a marked login that is in a server role, owns the source, or has another role there is refused, never changed", () => {
  assert.throws(() => plan(roleRows({ roles: "sysadmin" })), /is a member of server role sysadmin; setup never adopts/);
  assert.throws(() => plan(roleRows({}), "wts|wts_app|0|.\nwts||."), /login wts_app owns app/);
  assert.throws(() => plan(roleRows({}, { roles: "db_backupoperator,db_owner" })), /is a member of db_owner in app/);
  assert.throws(() => plan(roleRows({}, { mapped: "someone" })), /is mapped to user someone in app/);
});

test("setup refuses a superuser that is not sysadmin, a server older than 2019, or a session that is someone else", () => {
  assert.throws(() => msSetupState("wts|sa|sa|0|16|.", FACTS, roleRows(null), adoptRow(), "sa", "app"), /sa is not a sysadmin/);
  assert.throws(() => msSetupState("wts|sa|sa|1|14|.", FACTS, roleRows(null), adoptRow(), "sa", "app"), /SQL Server 14 is older than 2019/);
  assert.throws(() => msSetupState("wts|sa|other|1|16|.", FACTS, roleRows(null), adoptRow(), "sa", "app"), /runs as other/);
  assert.throws(() => msSetupState(RIGHTS, "", roleRows(null), adoptRow(), "sa", "app"), /source database app not found/);
});

test("G8: no setup statement contains DROP, REVOKE, ALTER DATABASE, OWNER, AUTHORIZATION, IMPERSONATE, CONTROL, sysadmin or db_owner", () => {
  const out: string[] = msPrintSql(REQ);
  const b = ["0", "1"];
  for (const d of b) for (const db of ["master", "app"]) for (const pw of [REQ.password, "x"]) for (const ca of b) for (const mapped of ["wts_app", ""]) for (const roles of ["db_backupoperator", ""]) {
    out.push(...plan(roleRows({ disabled: d, db, hash: hashOf(pw), createAny: ca }, { mapped, roles: mapped ? roles : "" })).map((s) => s.sql ?? ""));
  }
  out.push(...plan(roleRows(null)).map((s) => s.sql ?? ""));
  for (const adopt of [ADOPT_NONE, adoptRow({ granted: "0" })]) out.push(...plan(roleRows({}), FACTS, adopt).map((s) => s.sql ?? ""));
  // Decision 7o: the only statements besides rule 3's, each named exactly (the procedure is pinned by its own test).
  const adopt = [
    /^CREATE CERTIFICATE \[wts_adopt_v1\] ENCRYPTION BY PASSWORD = N'[^']*' WITH SUBJECT = N'[^']*', EXPIRY_DATE = N'99991231';$/,
    new RegExp(`^${`EXEC (${literal(ADOPT_PROC)});`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    /^ADD SIGNATURE TO \[dbo\]\.\[wts_adopt_v1\] BY CERTIFICATE \[wts_adopt_v1\] WITH PASSWORD = N'[^']*';$/,
    /^ALTER CERTIFICATE \[wts_adopt_v1\] REMOVE PRIVATE KEY;$/,
    /^CREATE LOGIN \[wts_adopt_v1_signer\] FROM CERTIFICATE \[wts_adopt_v1\];$/,
    /^GRANT CONTROL SERVER TO \[wts_adopt_v1_signer\];$/,
    /^GRANT EXECUTE ON OBJECT::\[dbo\]\.\[wts_adopt_v1\] TO \[wts_app\];$/,
  ];
  const seen = new Set<number>();
  const lines = out.flatMap((s) => s.split("\n")).filter((s) => s !== "" && !s.startsWith("--"));
  assert.ok(lines.length > 100);
  for (const s of lines) {
    const i = adopt.findIndex((r) => r.test(s));
    if (i >= 0) {
      seen.add(i);
      continue;
    }
    assert.doesNotMatch(code(s), /\bDROP\b|\bREVOKE\b|\bDENY\b|\bALTER\s+DATABASE\b|\bOWNER\b|\bAUTHORIZATION\b|\bIMPERSONATE\b|\bCONTROL\b|\bsysadmin\b|\bdb_owner\b|\bEXECUTE\s+AS\b|\bTRUSTWORTHY\b/i, s);
    assert.match(s, /^(SELECT |USE \[|BEGIN TRANSACTION;$|COMMIT TRANSACTION;$|CREATE LOGIN |CREATE USER |EXEC sys\.sp_addextendedproperty @name = N'wts_role'|ALTER LOGIN |GRANT CREATE ANY DATABASE TO |ALTER ROLE \[db_backupoperator\] ADD MEMBER )/, s);
  }
  assert.equal(seen.size, adopt.length, "every adopt statement was emitted");
});

test("decision 7o: the adopt procedure's text is pinned; changing it needs a new name (v2) and a new review", () => {
  assert.equal(ADOPT_HASH, "EE9245F0B838A1EA3DBCE30712EFDF3DEE84E9C57756EC1E55B8ECA7A14ABBBE");
  assert.match(ADOPT_PROC, /^CREATE PROCEDURE \[dbo\]\.\[wts_adopt_v1\] @db nvarchar\(256\) AS BEGIN /);
  assert.ok(!/[^\x20-\x7e]/.test(ADOPT_PROC), "one line of printable ASCII");
  // What it can change: only these two dynamic statements, nothing else.
  const changes = [...ADOPT_PROC.matchAll(/\b(DROP|ALTER|GRANT|REVOKE|DENY|CREATE|TRUNCATE|INSERT|UPDATE|DELETE|EXECUTE AS|IMPERSONATE|BACKUP|RESTORE)\b[^;']*/g)].map((m) => m[0]);
  assert.deepEqual(changes, ["CREATE PROCEDURE [dbo].[wts_adopt_v1] @db nvarchar(256) AS BEGIN SET NOCOUNT ON", "DROP USER ", "ALTER AUTHORIZATION ON DATABASE::"]);
  assert.equal(ADOPT_PROC.match(/EXEC \(@q\)/g)?.length, 2);
  // Every refusal and its condition.
  for (const r of [/LIKE N'%\[\^A-Za-z0-9_\$\.-\]%'/, /SUSER_SNAME\(\) <> @caller/, /d\.database_id > 4 AND d\.name NOT IN \(N'master', N'model', N'msdb', N'tempdb'\) AND d\.state = 0 AND d\.owner_sid = @sid/, /sys\.triggers WHERE parent_class = 0/]) assert.match(ADOPT_PROC, r);
  assert.match(ADOPT_PROC, /QUOTENAME\(@db\) \+ N' TO ' \+ QUOTENAME\(@caller\)/);
});

test("decision 7o: setup creates the adopt procedure only when none of its objects exists, leaves an exact one alone, refuses anything else", () => {
  const texts = (a: string) => plan(roleRows({}), FACTS, a).slice(4).map((s) => `${s.status} ${s.text}`);
  assert.deepEqual(texts(adoptRow()), ["unchanged unchanged procedure master.dbo.wts_adopt_v1 (same text, signed, no private key, wts_adopt_v1_signer holds only CONTROL SERVER)", "unchanged unchanged EXECUTE on wts_adopt_v1 of wts_app"]);
  assert.deepEqual(texts(adoptRow({ rights: "G:CONTROL SERVER", granted: "0" }))[1], "granted granted EXECUTE on wts_adopt_v1 to wts_app");
  const created = plan(roleRows({}), FACTS, ADOPT_NONE)[4].sql!;
  assert.match(created, /^BEGIN TRANSACTION;\nCREATE CERTIFICATE .*\nEXEC \(N'CREATE PROCEDURE .*'\);\nADD SIGNATURE .*\nALTER CERTIFICATE \[wts_adopt_v1\] REMOVE PRIVATE KEY;\nCREATE LOGIN \[wts_adopt_v1_signer\] FROM CERTIFICATE \[wts_adopt_v1\];\nGRANT CONTROL SERVER TO \[wts_adopt_v1_signer\];\nCOMMIT TRANSACTION;$/);
  assert.notEqual(created, plan(roleRows({}), FACTS, ADOPT_NONE)[4].sql, "a new certificate password every run");
  for (const [a, why] of [
    [adoptRow({ hash: "00" }), /its text differs/],
    [adoptRow({ signed: "0" }), /not signed by certificate/],
    [adoptRow({ key: "PW" }), /still has a private key/],
    [adoptRow({ type: "" }), /not the one made from certificate/],
    [adoptRow({ signers: "2" }), /not the one made from certificate/],
    [adoptRow({ roles: "sysadmin" }), /in server role sysadmin/],
    [adoptRow({ rights: "G:CONTROL SERVER,G:ALTER ANY LOGIN" }), /server rights G:CONTROL SERVER, G:ALTER ANY LOGIN/],
    [adoptRow({ rights: "G:CONNECT SQL" }), /server rights G:CONNECT SQL/],
    [adoptRow({ proc: "0", hash: "" }), /the procedure is missing/],
    ["wts|0||0|NA||0|||0|.", /the procedure is missing/],
    ["wts|0||0|||1|||0|.", /the procedure is missing/],
  ] as const) {
    assert.throws(() => plan(roleRows({}), FACTS, a), (e: Error & { exitCode?: number }) => why.test(e.message) && /setup does not change it/.test(e.message) && e.exitCode === 2, a);
    assert.throws(() => plan(roleRows(null), FACTS, a), why, "refused before the login is created too");
  }
  assert.throws(() => plan(roleRows({}), FACTS, "wts|1|x|.\n"), /cannot read \(adopt procedure\)/);
});

test("--print-sql shows a placeholder, never the password", () => {
  const text = msPrintSql(REQ).join("\n");
  assert.match(text, /CREATE LOGIN \[wts_app\] WITH PASSWORD = N'<password from the admin variable, or generated>'/);
  assert.ok(!text.includes(REQ.password));
});

test("the password hash check: the right password matches, any other or a hash of another form does not", () => {
  const h = hashOf("Pa55-word-1");
  assert.equal(mssqlHashMatches(h, "Pa55-word-1"), true);
  assert.equal(mssqlHashMatches(h.toLowerCase(), "Pa55-word-1"), true);
  assert.equal(mssqlHashMatches(h, "Pa55-word-2"), false);
  for (const bad of ["", "0x0100" + h.slice(6), h.slice(0, -2), "md5x"]) assert.equal(mssqlHashMatches(bad, "Pa55-word-1"), false, bad);
});

test("hardening warning (8b7): the from login is a sysadmin, owns the source, or is in db_owner there", async () => {
  const { msSetupWarnings } = await import("../src/db/mssql.js");
  const st = (facts: string) => msSetupState(RIGHTS, facts, roleRows(null), adoptRow(), "sa", "app");
  assert.deepEqual(msSetupWarnings(st("wts|app|0|.\nwts||."), REQ), ['login app owns app, so anything holding MS_DEV_DB_URL can drop it outside wts (README "Hardening")']);
  assert.match(msSetupWarnings(st("wts|sa|1|.\nwts||."), REQ)[0], /login app is a sysadmin/);
  assert.match(msSetupWarnings(st("wts|sa|0|.\nwts|db_datareader,db_owner|."), REQ)[0], /member of db_owner in app/);
  assert.deepEqual(msSetupWarnings(st("wts|sa|0|.\nwts|db_datareader|."), REQ), []);
});
