// The mssql dialect without a server (slice 13h): quoting that depends on no setting, the sqlcmd
// call (no shell, no password on argv, no $(var) substitution, no container SQLCMD*/ODBC* variable),
// the G1 probe's verdict (deny by default), the clone and drop procedures of decision 7p, and
// `wts db setup`'s builder: the G8 static test, decision 7n (only a login setup created is changed)
// and G8 rule 4. Each guard test fails when its guard is removed. The real server runs in the CI db job (test/ci/mssql.sh and
// test/db-live-mssql.test.ts).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { dockerSources, dockerTarget } from "../src/db/docker.js";
import { formatMarker, roleMarker } from "../src/db/guards.js";
import { ALLOWED_DATABASE, ALLOWED_SERVER, CLONE_HASH, CLONE_PROC, cloneBackupFile, DROP_HASH, DROP_PROC, ident, literal, mssql, mssqlHashMatches, msPrintSql, msSetupPlan, msSetupState, msSetupWarnings, probeVerdict, rows, SESSION, sql, sqlcmdCall } from "../src/db/mssql.js";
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
  for (const s of [sql.clone("app", "app_wt", marker), sql.drop("app_wt", marker, false)]) {
    assert.ok(s.includes(literal(marker)), s);
    assert.ok(/^[\x20-\x7e\n]*$/.test(s), "plain ASCII");
  }
});

/** Every statement the dialect and setup can send, with payloads where values go. */
function statements(): string[] {
  const marker = formatMarker({ wts: "abc", worktree: "C:\\x\\wt'$(a)", database: "app_wt", source: "app", created: "c" });
  const req = { role: "wts_app", source: "app", fromUser: "app", fromEnv: "DEV", nameTemplate: "app_wt_{worktree}" };
  return [
    sql.version(), sql.exists("app_wt"), sql.state("app_wt"), sql.readMarker("app_wt"), sql.canClone(), sql.clone("app", "app_wt", marker), sql.drop("app_wt", marker, true), sql.drop("app_wt", marker, false),
    sql.probe("app"), ...msPrintSql(req).filter((s) => !s.startsWith("--")), SESSION,
  ];
}
const code = (s: string) => s.replace(/N'(?:[^']|'')*'/g, "N''"); // literals carry values, not syntax
const SYS = /\b(sp_\w+|xp_\w+|fn_\w+|extended_properties|databases|database_files|server_permissions|database_permissions|login_token|user_token|server_principals|database_principals|sql_logins|server_role_members|database_role_members|certificates|triggers)\b/g;

test("no statement uses \"...\" (QUOTED_IDENTIFIER), and every system object is written sys.x", () => {
  for (const s of [...statements(), CLONE_PROC, DROP_PROC]) {
    assert.ok(!code(s).includes('"'), s);
    for (const m of code(s).matchAll(SYS)) assert.ok(/sys\.$/.test(code(s).slice(0, m.index)), `${m[0]} is not sys.-qualified in: ${s.slice(0, 200)}`);
  }
});

test("every quote in the procedures is part of an N'...' literal (a stray ' ends a message early and the rest parses as code; CI Msg 132)", () => {
  const stray = (p: string) => code(p).replace(/N''/g, "").includes("'");
  for (const p of [CLONE_PROC, DROP_PROC]) assert.equal(stray(p), false);
  assert.equal(stray(CLONE_PROC.replace("of the copies is missing", "of the copies' is missing")), true, "the check can say no");
});

test("no line of a statement starts with a value: a payload can never become GO or a :command", () => {
  for (const s of statements()) {
    for (const line of s.split("\n")) assert.match(line, /^(SET |SELECT |USE \[|IF |BEGIN |ELSE |EXEC |CREATE |ALTER |GRANT |COMMIT |ADD SIGNATURE |DECLARE @n sysname = N'wts_source:' )/, line);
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

const SERVER_ROW = (over: Partial<Record<"session" | "login" | "tokens" | "perms" | "grants" | "owner" | "chaining", string>> = {}) =>
  `wts|${over.session ?? "wts_app"}|${over.login ?? "wts_app"}|${over.tokens ?? "SQL LOGIN:wts_app,SERVER ROLE:public"}|${over.perms ?? "CONNECT SQL,VIEW ANY DATABASE"}|${over.grants ?? "0"}|${over.owner ?? "app"}|${over.chaining ?? "0"}|.`;
const NO_ACCESS = "wts|0||||0|.";
const DB_ROW = (over: Partial<Record<"user" | "tokens" | "perms" | "grants", string>> = {}) =>
  `wts|1|${over.user ?? "guest"}|${over.tokens ?? "SQL USER:guest,ROLE:public"}|${over.perms ?? "CONNECT"}|${over.grants ?? "0"}|.`;
const probe = (s = SERVER_ROW(), d = NO_ACCESS) => probeVerdict(`${s}\n${d}\n`, "wts_app", "app");

test("G1 probe: the restricted login with exactly setup's rights (none in the source) cannot drop the source", () => {
  assert.equal(probe(), null);
  assert.equal(probe(SERVER_ROW({ perms: ALLOWED_SERVER.join(",") }), DB_ROW({ perms: ALLOWED_DATABASE.join(",") })), null, "the source's guest user only");
  assert.equal(probeVerdict(`${SERVER_ROW({ session: "WTS_APP", login: "Wts_App" })}\n${NO_ACCESS}`, "wts_app", "app"), null, "login names compare case-insensitively");
});

test("G1 probe: every right outside the allowed sets is a reason (deny by default); CREATE ANY DATABASE and BACKUP are no longer allowed (7p)", () => {
  const cases: [string | null, RegExp][] = [
    [probe(SERVER_ROW({ tokens: "SQL LOGIN:wts_app,SERVER ROLE:public,SERVER ROLE:sysadmin" })), /member of server role sysadmin/],
    [probe(SERVER_ROW({ tokens: "SQL LOGIN:wts_app,SERVER ROLE:dbcreator" })), /member of server role dbcreator/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,CREATE ANY DATABASE" })), /server right CREATE ANY DATABASE/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,CONTROL SERVER" })), /server right CONTROL SERVER/],
    [probe(SERVER_ROW({ perms: "CONNECT SQL,ALTER ANY DATABASE" })), /server right ALTER ANY DATABASE/],
    [probe(SERVER_ROW({ grants: "1" })), /rights on other logins/],
    [probe(SERVER_ROW({ owner: "WTS_APP" })), /wts_app owns app/],
    // Review B3: with ownership chaining on, a procedure in a copy could change the source, whatever the rights.
    [probe(SERVER_ROW({ chaining: "1" })), /cross-database ownership chaining is on .*could change app/],
    [probe(undefined, DB_ROW({ user: "wts_app", tokens: "SQL USER:wts_app,ROLE:public,ROLE:db_backupoperator", perms: "CONNECT" })), /member of db_backupoperator in app/],
    [probe(undefined, DB_ROW({ perms: "CONNECT,BACKUP DATABASE" })), /right BACKUP DATABASE in app/],
    [probe(undefined, DB_ROW({ tokens: "SQL USER:wts_app,ROLE:public,ROLE:db_owner" })), /member of db_owner in app/],
    [probe(undefined, DB_ROW({ perms: "CONNECT,CONTROL" })), /right CONTROL in app/],
    [probe(undefined, DB_ROW({ grants: "2" })), /rights on other users in app/],
    [probe(undefined, DB_ROW({ user: "dbo", tokens: "SQL USER:dbo,SQL USER:wts_app" })), /not one database user/],
  ];
  for (const [why, re] of cases) assert.match(why ?? "null", re);
});

test("G1 probe (13d review B7): a session that is not the admin login, or an answer of another shape, never passes", () => {
  assert.match(probe(SERVER_ROW({ login: "app" })) ?? "", /the session runs as app/);
  assert.match(probe(SERVER_ROW({ session: "sa" })) ?? "", /logged in as sa/);
  for (const out of ["", SERVER_ROW(), `${SERVER_ROW()}\n${NO_ACCESS}\n${NO_ACCESS}`, `${SERVER_ROW().replace("|0|", "|x|")}\n${NO_ACCESS}`, `${SERVER_ROW({ chaining: "" })}\n${NO_ACCESS}`, `${SERVER_ROW().replace("|0|.", "|.")}\n${NO_ACCESS}`, `wts|a|.\n${NO_ACCESS}`, `${SERVER_ROW()}\nwts|0|x|||0|.`, `${SERVER_ROW()}\nwts|2||||0|.`]) {
    assert.match(probeVerdict(out, "wts_app", "app") ?? "", /answer wts cannot read/, out);
  }
  assert.match(probe(SERVER_ROW({ owner: "" })) ?? "", /not found on the server/);
});

test("G1 probe, review M12: at drop a source that is not found is no reason by itself; the server rights, chaining and the session are still checked", () => {
  const atDrop = (s: string, d = NO_ACCESS) => probeVerdict(`${s}
${d}
`, "wts_app", "app", { missingSource: "pass" });
  assert.match(probeVerdict(`${SERVER_ROW({ owner: "" })}
${NO_ACCESS}
`, "wts_app", "app", { missingSource: "error" }) ?? "", /not found on the server/);
  assert.equal(atDrop(SERVER_ROW({ owner: "" })), null);
  assert.match(atDrop(SERVER_ROW({ owner: "", tokens: "SQL LOGIN:wts_app,SERVER ROLE:sysadmin" })) ?? "", /member of server role sysadmin/);
  assert.match(atDrop(SERVER_ROW({ owner: "", perms: "CONNECT SQL,ALTER ANY DATABASE" })) ?? "", /server right ALTER ANY DATABASE/);
  assert.match(atDrop(SERVER_ROW({ owner: "", grants: "1" })) ?? "", /rights on other logins/);
  assert.match(atDrop(SERVER_ROW({ owner: "", chaining: "1" })) ?? "", /ownership chaining is on/);
  assert.match(atDrop(SERVER_ROW({ owner: "", session: "sa" })) ?? "", /logged in as sa/);
  // Can open the source but not see it in sys.databases: its rights there are still checked.
  assert.match(atDrop(SERVER_ROW({ owner: "" }), DB_ROW({ tokens: "SQL USER:wts_app,ROLE:public,ROLE:db_owner" })) ?? "", /member of db_owner in app/);
  assert.match(atDrop(SERVER_ROW({ owner: "" }).replace("|0|.", "|x|.")) ?? "", /answer wts cannot read/);
});

test("the probe opens the source only when the login can (HAS_DBACCESS), so a login without a user there gets a row, not an error", () => {
  const p = sql.probe("app");
  assert.match(p, /\nIF HAS_DBACCESS\(N'app'\) = 1 EXEC \(N'USE \[app\]; SELECT N''wts\|'' \+ \(N''1''\)/);
  assert.match(p, /\nELSE SELECT N'wts\|' \+ \(N'0'\)/);
});

// ---- decision 7p: clone and drop through the signed procedures --------------------------------------

test("7p: the clone and the drop are one procedure call each; no path, no BACKUP or RESTORE from wts", () => {
  assert.equal(sql.clone("app", "app_wt", "m'1"), "EXEC [master].[dbo].[wts_clone_v1] @source = N'app', @copy = N'app_wt', @marker = N'm''1';");
  assert.equal(sql.drop("app_wt", "m", false), "EXEC [master].[dbo].[wts_drop_v1] @db = N'app_wt', @marker = N'm', @force = 0;");
  assert.equal(sql.drop("app_wt", "m", true), "EXEC [master].[dbo].[wts_drop_v1] @db = N'app_wt', @marker = N'm', @force = 1;");
  for (const s of statements()) assert.doesNotMatch(code(s), /\b(BACKUP|RESTORE)\b|FOR ATTACH|TO DISK/, s);
});

test("the clone's backup file is accepted only in the shape the procedure names it", () => {
  const ok = "/var/opt/mssql/data/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak";
  assert.equal(cloneBackupFile(`wts|${ok}|1|.`, "app_wt"), ok);
  for (const bad of [
    "/var/opt/mssql/data/wts-clone-other-0f8fad5b-d9cb-469f-a165-70867728950e.bak",
    "/var/opt/mssql/../etc/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak",
    "relative/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak",
    "/var/opt/mssql/data/wts-clone-app_wt-x.bak",
    "/var/opt/mssql/data/app.mdf",
    "/var/opt/mssql/data/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak; rm -rf /",
  ]) assert.equal(cloneBackupFile(`wts|${bad}|1|.`, "app_wt"), null, bad);
  assert.equal(cloneBackupFile("", "app_wt"), null);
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
  await assert.rejects(mssql.writeMarker(conn(), "app_wt", "m"), /the clone procedure writes the marker/);
});

/** A server that answers the snapshot's statements; `can` is the HAS_PERMS_BY_NAME row, `bak` the clone's answer. */
function cloneServer(can: string, bak: string) {
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[0] === "test" || call.argv[0] === "rm") return "";
    const s = call.stdin ?? "";
    if (s.includes("HAS_PERMS_BY_NAME")) return `wts|${can}|.\n`;
    if (s.includes("EXEC [master].[dbo].[wts_clone_v1]")) return `Processed 504 pages for database 'app'\nwts|${bak}|1|.\n`;
    return assert.fail(s);
  };
}

test("7p: the snapshot checks EXECUTE, runs the clone with the marker, then removes the named backup file in the container", async () => {
  const bak = "/var/opt/mssql/data/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak";
  cloneServer("1|1", bak);
  const lines: string[] = [];
  await mssql.snapshot(conn(), "app", "app_wt", 900, (l) => lines.push(l), "wts-owner:v1:{}");
  const steps = calls.map((c) => (c.argv[0] === "rm" ? c.argv.join(" ") : /HAS_PERMS_BY_NAME|EXEC \[master\]\.\[dbo\]\.\[wts_clone_v1\][^\n]*/.exec(c.stdin ?? "")?.[0])).filter(Boolean);
  assert.deepEqual(steps, ["HAS_PERMS_BY_NAME", "EXEC [master].[dbo].[wts_clone_v1] @source = N'app', @copy = N'app_wt', @marker = N'wts-owner:v1:{}';", `rm -f -- ${bak}`]);
  assert.equal(calls.at(-1)!.docker, "dev-ms");
  assert.match(lines[0], /^EXEC master\.dbo\.wts_clone_v1 @source = app, @copy = app_wt/);
});

test("7p: a login that cannot run both procedures is refused before anything is copied; a clone answer of another shape deletes nothing", async () => {
  for (const can of ["0|1", "1|0", "0|0"]) {
    calls = [];
    cloneServer(can, "x");
    await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, () => {}, "m"), /cannot run master\.dbo\.wts_clone_v1 and master\.dbo\.wts_drop_v1.*run wts db setup/);
    assert.ok(!calls.some((c) => c.stdin?.includes("wts_clone_v1]")), can);
  }
  calls = [];
  cloneServer("1|1", "/etc/passwd");
  const lines: string[] = [];
  await mssql.snapshot(conn(), "app", "app_wt", 900, (l) => lines.push(l), "m");
  assert.ok(!calls.some((c) => c.argv[0] === "rm"));
  assert.match(lines.at(-1)!, /did not name its backup file in the expected form; nothing deleted/);
  await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, () => {}), /needs the marker/);
});

test("7p: a clone that fails after BACKUP names its backup file before the error; wts removes it and rethrows", async () => {
  const bak = "/var/opt/mssql/data/wts-clone-app_wt-0f8fad5b-d9cb-469f-a165-70867728950e.bak";
  for (const [text, removed] of [[`Processed 440 pages / wts|${bak}|0|. / Msg 3156, Level 16 / RESTORE DATABASE is terminating abnormally.`, true], ["Msg 50000 / wts|/etc/passwd|0|. / x", false], ["Msg 50000, Level 16 / wts_clone_v1: refused", false]] as const) {
    calls = [];
    tools.run = async (call) => {
      calls.push(call);
      if (call.argv[0] === "test" || call.argv[0] === "rm") return "";
      if (call.stdin?.includes("HAS_PERMS_BY_NAME")) return "wts|1|1|.\n";
      throw new Error(`sqlcmd failed (exit code 1): ${text}`);
    };
    await assert.rejects(mssql.snapshot(conn(), "app", "app_wt", 900, () => {}, "m"), /exit code 1/);
    assert.deepEqual(calls.filter((c) => c.argv[0] === "rm").map((c) => c.argv.join(" ")), removed ? [`rm -f -- ${bak}`] : [], text);
  }
});

test("7p: the clone procedure's text is pinned; it takes no path, refuses odd names, other sources, taken copies, and never makes the caller dbo", () => {
  assert.equal(CLONE_HASH, "4D491101118547A96A79623B376FAE5AAE33F3017C9F464C339DC3B9D96DB29D");
  assert.ok(!/[^\x20-\x7e]/.test(CLONE_PROC), "one line of printable ASCII");
  assert.match(CLONE_PROC, /^CREATE PROCEDURE \[dbo\]\.\[wts_clone_v1\] @source nvarchar\(256\), @copy nvarchar\(256\), @marker nvarchar\(4000\) AS BEGIN /);
  for (const r of [
    /@source COLLATE Latin1_General_100_BIN2 LIKE N'%\[\^A-Za-z0-9_\$\.-\]%'/,
    /@copy COLLATE Latin1_General_100_BIN2 LIKE N'%\[\^A-Za-z0-9_\$\.-\]%'/,
    /@marker COLLATE Latin1_General_100_BIN2 LIKE N'%\[\^ -~\]%'/,
    /SUSER_SNAME\(\) <> @caller/,
    /FROM sys\.extended_properties e WHERE e\.class = 1 AND e\.major_id = @@PROCID AND e\.minor_id = 0 AND e\.name = N'wts_source:' \+ CONVERT\(nvarchar\(200\), @sid, 1\); IF @rec IS NULL OR @rec COLLATE Latin1_General_100_BIN2 <> @source COLLATE Latin1_General_100_BIN2/,
    /d\.database_id > 4 AND d\.name NOT IN \(N'master', N'model', N'msdb', N'tempdb'\) AND d\.state = 0 AND d\.source_database_id IS NULL/,
    /IF DB_ID\(@copy\) IS NOT NULL OR @copy IN \(N'master', N'model', N'msdb', N'tempdb'\) OR @copy = @source/,
    /SET @bak = @dir \+ N'wts-clone-' \+ @copy \+ N'-' \+ LOWER\(CONVERT\(nvarchar\(36\), NEWID\(\)\)\) \+ N'\.bak';/,
    /kind NOT IN \(N'ROWS', N'LOG'\)/,
    /BACKUP DATABASE @source TO DISK = @bak WITH COPY_ONLY, INIT, FORMAT;/,
    /N' WITH ' \+ @moves \+ N', RECOVERY;'/,
    /END TRY BEGIN CATCH SELECT N'wts\|' \+ @bak \+ N'\|0\|\.'; THROW; END CATCH;/,
    /SELECT N'wts\|' \+ @bak \+ N'\|1\|\.'; RETURN 0; END$/,
  ]) assert.match(CLONE_PROC, r);
  assert.doesNotMatch(CLONE_PROC, /\bxp_/, "only the server's sysadmin may run xp_delete_file (verified in CI); wts removes the file");
  // The caller's rights in the copy: these roles and grants, never dbo, db_owner, ownership or BACKUP.
  // They run as the copy's dbo (a fixed role's members are changed only by db_owner), then REVERT.
  assert.match(CLONE_PROC, /WITH DEFAULT_SCHEMA = \[dbo\]; EXECUTE AS USER = N''dbo''; ALTER ROLE \[db_datareader\] ADD MEMBER ' \+ QUOTENAME\(@caller\) \+ N'; ALTER ROLE \[db_datawriter\] ADD MEMBER ' \+ QUOTENAME\(@caller\) \+ N'; ALTER ROLE \[db_ddladmin\] ADD MEMBER ' \+ QUOTENAME\(@caller\) \+ N'; GRANT EXECUTE, REFERENCES, VIEW DEFINITION TO ' \+ QUOTENAME\(@caller\) \+ N'; REVERT;'/);
  assert.equal(CLONE_PROC.match(/EXECUTE AS/g)?.length, 1, "the only impersonation: dbo of the new copy, for the roles");
  assert.doesNotMatch(CLONE_PROC, /db_owner|db_backupoperator|REPLACE,|WITH REPLACE|TRUSTWORTHY|IMPERSONATE/);
  // The only ownership change: the copy gets the source's owner (RESTORE names the caller), checked before the backup.
  // Review B3: the copy is owned by the disabled login wts_clone_v1_owner, never the source's owner (no ownership chain).
  assert.deepEqual([...CLONE_PROC.matchAll(/AUTHORIZATION[^;]*;/g)].map((m) => m[0]), ["AUTHORIZATION ON DATABASE::' + QUOTENAME(@copy) + N' TO [wts_clone_v1_owner];"]);
  assert.match(CLONE_PROC, /IF SUSER_ID\(N'wts_clone_v1_owner'\) IS NULL OR @owner = N'wts_clone_v1_owner' BEGIN RAISERROR/);
  assert.match(CLONE_PROC, /IF CASE WHEN EXISTS \(SELECT 1 FROM sys\.configurations c WHERE c\.name = N'cross db ownership chaining' AND CAST\(c\.value_in_use AS int\) = 1\) OR EXISTS \(SELECT 1 FROM sys\.databases d WHERE d\.name = @source AND d\.is_db_chaining_on = 1\) THEN 1 ELSE 0 END = 1 BEGIN RAISERROR\(N'wts_clone_v1: refused: cross-database ownership chaining is on.*BACKUP DATABASE/);
  assert.match(CLONE_PROC, /SELECT @owner = SUSER_SNAME\(d\.owner_sid\) FROM sys\.databases d WHERE d\.name = @source; IF @owner IS NULL .*IF @u = N'dbo' OR @owner = @caller BEGIN RAISERROR\(N'wts_clone_v1: refused: the caller owns the source'.*BACKUP DATABASE/);
  // No REPLACE option on RESTORE (the string function REPLACE quotes values).
  assert.doesNotMatch(CLONE_PROC.replace(/REPLACE\(/g, ""), /\bREPLACE\b/);
});

test("7p: the drop procedure's text is pinned; it drops only a copy cloned for the caller, never a source, with the marker unchanged", () => {
  assert.equal(DROP_HASH, "FB321213608A1815239974F104641F3C0EDFB664DF739839D4EA77F0481F99F4");
  assert.ok(!/[^\x20-\x7e]/.test(DROP_PROC));
  for (const r of [
    /^CREATE PROCEDURE \[dbo\]\.\[wts_drop_v1\] @db nvarchar\(256\), @marker nvarchar\(4000\), @force bit AS BEGIN /,
    /@db COLLATE Latin1_General_100_BIN2 LIKE N'%\[\^A-Za-z0-9_\$\.-\]%'/,
    /SUSER_SNAME\(\) <> @caller/,
    /e\.class = 1 AND e\.major_id = OBJECT_ID\(N'dbo\.wts_clone_v1'\) AND e\.minor_id = 0 AND e\.name LIKE N'wts_source\[:\]%' AND CAST\(e\.value AS nvarchar\(256\)\) = @db\) BEGIN RAISERROR\(N'wts_drop_v1: refused: it is a source database'/,
    /d\.database_id > 4 AND d\.name NOT IN \(N'master', N'model', N'msdb', N'tempdb'\) AND d\.state = 0 AND d\.source_database_id IS NULL/,
    /SET @p = N'wts-clone:v1:' \+ CONVERT\(nvarchar\(200\), @sid, 1\) \+ N':'; IF @c IS NULL OR LEFT\(@c, LEN\(@p\)\) COLLATE Latin1_General_100_BIN2 <> @p COLLATE Latin1_General_100_BIN2/,
    /IF @o IS NULL OR @o COLLATE Latin1_General_100_BIN2 <> @marker COLLATE Latin1_General_100_BIN2 BEGIN RAISERROR\(N'wts: the marker of the database changed after it was checked; nothing was dropped'/,
    /IF @force = 1 BEGIN SET @q = N'ALTER DATABASE ' \+ QUOTENAME\(@db\) \+ N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE;'/,
  ]) assert.match(DROP_PROC, r);
  // What it can change: only the drop (and SINGLE_USER with --force).
  const changes = [...code(DROP_PROC).matchAll(/\b(DROP|ALTER|GRANT|REVOKE|DENY|CREATE|BACKUP|RESTORE|INSERT|UPDATE|DELETE)\b/g)].map((m) => m[0]);
  assert.deepEqual(changes, ["CREATE"], "everything else it runs is in dynamic SQL built from fixed text and QUOTENAME");
});

// ---- wts db setup (8b4, G8, 7n, 7p) ------------------------------------------------------------------

/** The recorded source (7p): a property of wts_clone_v1 named by the login's SID, which the login cannot change. */
const REC = "DECLARE @n sysname = N'wts_source:' + CONVERT(nvarchar(200), SUSER_SID(N'wts_app'), 1); EXEC sys.sp_addextendedproperty @name = @n, @value = N'app', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'PROCEDURE', @level1name = N'wts_clone_v1';";
const REQ = { role: "wts_app", password: "Pa55-word-1", source: "app", fromUser: "app", fromEnv: "MS_DEV_DB_URL", nameTemplate: "app_wt_{worktree}" };

/** A SQL Server password hash of `pw` (0x0200, salt, SHA-512 of UTF-16LE password + salt). */
function hashOf(pw: string): string {
  const salt = crypto.randomBytes(4);
  return `0x0200${salt.toString("hex")}${crypto.createHash("sha512").update(Buffer.concat([Buffer.from(pw, "utf16le"), salt])).digest("hex")}`.toUpperCase().replace(/^0X/, "0x");
}

const RIGHTS = "wts|sa|sa|1|16|.";
const FACTS = "wts|app|0|0|.\nwts||.";
/** The role query's answer: a login row (or none) and the source row (the user mapped to it there). */
function roleRows(login: Partial<Record<"disabled" | "db" | "lang" | "hash" | "roles" | "rights" | "marker" | "source", string>> | null, mapped = ""): string {
  const l = login && `wts|${login.disabled ?? "0"}|${login.db ?? "master"}|${login.lang ?? "us_english"}|${login.hash ?? hashOf(REQ.password)}|${login.roles ?? ""}|${login.rights ?? ""}|${login.marker ?? roleMarker("wts_app")}|${login.source ?? "app"}|.`;
  return [l, `wts|${mapped}|.`].filter(Boolean).join("\n");
}
/** The procedures query's answer: exactly what setup creates, with both EXECUTE grants, unless overridden. */
function procRow(a: Partial<Record<"cExists" | "cHash" | "cSigned" | "dExists" | "dHash" | "dSigned" | "key" | "type" | "signers" | "rights" | "roles" | "cGranted" | "dGranted" | "owner" | "ownerExtra", string>> = {}): string {
  return `wts|${a.cExists ?? "1"}|${a.cHash ?? CLONE_HASH}|${a.cSigned ?? "1"}|${a.dExists ?? "1"}|${a.dHash ?? DROP_HASH}|${a.dSigned ?? "1"}|${a.key ?? "NA"}|${a.type ?? "C"}|${a.signers ?? "1"}|${a.rights ?? "G:CONNECT SQL,G:CONTROL SERVER"}|${a.roles ?? ""}|${a.cGranted ?? "1"}|${a.dGranted ?? "1"}|${a.owner ?? "1"}|${a.ownerExtra ?? ""}|.`;
}
const PROCS_NONE = "wts|0||0|0||0|||0|||0|0|||.";
const plan = (role: string, facts = FACTS, procs = procRow()) => msSetupPlan(msSetupState(RIGHTS, facts, role, procs, "sa", "app"), REQ);
const texts = (steps: { status: string; text: string }[]) => steps.map((s) => `${s.status} ${s.text}`);

test("setup (7p): a new login gets its marker in one transaction, no server right and no user in the source; then the procedures, EXECUTE, and its source recorded on wts_clone_v1", () => {
  const steps = plan(roleRows(null), FACTS, PROCS_NONE);
  assert.deepEqual(texts(steps), [
    "created created login wts_app (its wts login marker in master)",
    "created created procedures master.dbo.wts_clone_v1 and wts_drop_v1, signed by certificate wts_clone_v1 (private key removed) and its login wts_clone_v1_signer; the disabled login wts_clone_v1_owner that owns the copies",
    "granted granted EXECUTE on wts_clone_v1 to wts_app",
    "granted granted EXECUTE on wts_drop_v1 to wts_app",
    "aligned recorded source app for wts_app on master.dbo.wts_clone_v1",
  ]);
  assert.equal(steps[4].sql, REC);
  assert.equal(
    steps[0].sql,
    [
      "BEGIN TRANSACTION;",
      "CREATE LOGIN [wts_app] WITH PASSWORD = N'Pa55-word-1', DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;",
      "CREATE USER [wts_app] FOR LOGIN [wts_app];",
      `EXEC sys.sp_addextendedproperty @name = N'wts_role', @value = ${literal(roleMarker("wts_app"))}, @level0type = N'USER', @level0name = N'wts_app';`,
      "COMMIT TRANSACTION;",
    ].join("\n"),
  );
  assert.match(steps[1].sql!, /^BEGIN TRANSACTION;\nCREATE CERTIFICATE .*\nEXEC \(N'CREATE PROCEDURE \[dbo\]\.\[wts_clone_v1\].*'\);\nEXEC \(N'CREATE PROCEDURE \[dbo\]\.\[wts_drop_v1\].*'\);\nADD SIGNATURE TO \[dbo\]\.\[wts_clone_v1\] .*\nADD SIGNATURE TO \[dbo\]\.\[wts_drop_v1\] .*\nALTER CERTIFICATE \[wts_clone_v1\] REMOVE PRIVATE KEY;\nCREATE LOGIN \[wts_clone_v1_signer\] FROM CERTIFICATE \[wts_clone_v1\];\nGRANT CONTROL SERVER TO \[wts_clone_v1_signer\];\nCREATE LOGIN \[wts_clone_v1_owner\] WITH PASSWORD = N'Aa1-[0-9a-f]{48}', CHECK_POLICY = ON;\nALTER LOGIN \[wts_clone_v1_owner\] DISABLE;\nCOMMIT TRANSACTION;$/);
  assert.notEqual(steps[1].sql, plan(roleRows(null), FACTS, PROCS_NONE)[1].sql, "a new certificate password every run");
});

test("setup, second run: a marked login with the same password, defaults, source, procedures and grants is all unchanged", () => {
  const steps = plan(roleRows({}));
  assert.ok(steps.every((s) => s.status === "unchanged" && s.sql === undefined), texts(steps).join("\n"));
  assert.equal(steps.length, 5);
  assert.equal(steps[4].text, "unchanged source app of wts_app on master.dbo.wts_clone_v1");
});

test("setup: a marked login is aligned (source recorded, enabled, defaults, password) and missing grants added; never revoked", () => {
  const steps = plan(roleRows({ disabled: "1", db: "app", lang: "Deutsch", hash: hashOf("other"), source: "" }), FACTS, procRow({ dGranted: "0" }));
  assert.deepEqual(steps.filter((s) => s.sql).map((s) => s.sql), [
    "ALTER LOGIN [wts_app] ENABLE;",
    "ALTER LOGIN [wts_app] WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];",
    "ALTER LOGIN [wts_app] WITH PASSWORD = N'Pa55-word-1';",
    "GRANT EXECUTE ON OBJECT::[dbo].[wts_drop_v1] TO [wts_app];",
    REC,
  ]);
});

test("decision 7n: an existing login without the wts login marker is refused by name, whatever its rights", () => {
  for (const marker of ["", "wts-role:v1:{\"role\":\"other\",\"by\":\"wts db setup\"}", `${roleMarker("wts_app")} `]) {
    assert.throws(() => plan(roleRows({ marker })), (e: Error & { exitCode?: number }) => /login wts_app already exists and was not created by wts db setup/.test(e.message) && e.exitCode === 2, marker);
  }
  // Review M17: wts_app is the default login for source app, so removing the variable is not offered.
  assert.throws(() => plan(roleRows({ marker: "" })), (e: Error) => e.message.includes("To go on, set the admin variable to a connection string for a login that does not exist yet") && !/remove/.test(e.message));
  assert.throws(() => plan(roleRows({ roles: "sysadmin" })), (e: Error) => e.message.endsWith("Use another login: set the admin variable to a connection string for a login that does not exist yet (same server, its user and a password; setup creates it) and run setup again"));
});

test("G8 rule 4 (7p): a marked login that could copy, back up or drop by itself, or serves another source, is refused, never changed", () => {
  const refused = (state: string, re: RegExp, facts = FACTS) => assert.throws(() => plan(state, facts), (e: Error & { exitCode?: number }) => re.test(e.message) && e.exitCode === 2, re.source);
  refused(roleRows({ roles: "sysadmin" }), /is a member of server role sysadmin; setup never adopts/);
  refused(roleRows({}), /login wts_app owns app/, "wts|wts_app|0|0|.\nwts||.");
  refused(roleRows({ rights: "CREATE ANY DATABASE" }), /has the server right CREATE ANY DATABASE \(with CREATE ANY DATABASE it could RESTORE or ATTACH/);
  refused(roleRows({ rights: "ALTER ANY LOGIN" }), /has the server right ALTER ANY LOGIN/);
  refused(roleRows({}, "wts_app"), /has user wts_app in app \(db_backupoperator there writes files anywhere/);
  refused(roleRows({ source: "other" }), /is set up for source other; one login copies one source/);
});

test("review B3: setup refuses, before any statement, when ownership chaining is on for the server or the source", () => {
  for (const login of [null, {}]) {
    assert.throws(() => plan(roleRows(login), "wts|app|0|1|.\nwts||.", PROCS_NONE), (e: Error & { exitCode?: number }) => /cross-database ownership chaining is on .*turn it off/.test(e.message) && e.exitCode === 2);
  }
  assert.throws(() => plan(roleRows(null), "wts|app|0|x|.\nwts||."), /cannot read \(facts\)/);
});

test("setup refuses a superuser that is not sysadmin, a server older than 2019, or a session that is someone else", () => {
  assert.throws(() => msSetupState("wts|sa|sa|0|16|.", FACTS, roleRows(null), procRow(), "sa", "app"), /sa is not a sysadmin/);
  assert.throws(() => msSetupState("wts|sa|sa|1|14|.", FACTS, roleRows(null), procRow(), "sa", "app"), /SQL Server 14 is older than 2019/);
  assert.throws(() => msSetupState("wts|sa|other|1|16|.", FACTS, roleRows(null), procRow(), "sa", "app"), /runs as other/);
  assert.throws(() => msSetupState(RIGHTS, "", roleRows(null), procRow(), "sa", "app"), /source database app not found/);
  assert.throws(() => msSetupState(RIGHTS, FACTS, roleRows(null), "wts|1|x|.", "sa", "app"), /cannot read \(procedures\)/);
});

test("decision 7p: setup creates the procedures only when none of their objects exists, leaves exact ones alone, refuses anything else before any statement", () => {
  assert.deepEqual(texts(plan(roleRows({})).slice(1)), [
    "unchanged unchanged procedures master.dbo.wts_clone_v1 and wts_drop_v1 (same text, signed, no private key, wts_clone_v1_signer holds only CONTROL SERVER, wts_clone_v1_owner disabled)",
    "unchanged unchanged EXECUTE on wts_clone_v1 of wts_app",
    "unchanged unchanged EXECUTE on wts_drop_v1 of wts_app",
    "unchanged unchanged source app of wts_app on master.dbo.wts_clone_v1",
  ]);
  for (const [procs, why] of [
    [procRow({ cHash: "00" }), /the text of wts_clone_v1 differs/],
    [procRow({ dHash: "00" }), /the text of wts_drop_v1 differs/],
    [procRow({ cSigned: "0" }), /wts_clone_v1 is not signed by certificate/],
    [procRow({ dSigned: "0" }), /wts_drop_v1 is not signed by certificate/],
    [procRow({ dExists: "0", dHash: "" }), /procedure wts_drop_v1 is missing/],
    [procRow({ key: "PW" }), /still has a private key/],
    [procRow({ type: "" }), /not the one made from certificate/],
    [procRow({ signers: "2" }), /not the one made from certificate/],
    [procRow({ roles: "sysadmin" }), /in server role sysadmin/],
    [procRow({ rights: "G:CONTROL SERVER,G:ALTER ANY LOGIN" }), /server rights G:CONTROL SERVER, G:ALTER ANY LOGIN/],
    [procRow({ rights: "G:CONNECT SQL" }), /server rights G:CONNECT SQL/],
    ["wts|0||0|0||0|NA||0|||0|0|||.", /procedure wts_clone_v1 is missing/],
    ["wts|0||0|0||0|||1|||0|0|||.", /procedure wts_clone_v1 is missing/],
    ["wts|0||0|0||0|||0|||0|0|1||.", /procedure wts_clone_v1 is missing/],
    [procRow({ owner: "" }), /login wts_clone_v1_owner is missing/],
    [procRow({ owner: "0" }), /login wts_clone_v1_owner is enabled/],
    [procRow({ ownerExtra: "sysadmin" }), /login wts_clone_v1_owner is in server roles or has rights: sysadmin/],
  ] as const) {
    assert.throws(() => plan(roleRows({}), FACTS, procs), (e: Error & { exitCode?: number }) => why.test(e.message) && /setup does not change them/.test(e.message) && e.exitCode === 2, procs);
    assert.throws(() => plan(roleRows(null), FACTS, procs), why, "refused before the login is created too");
  }
});

test("G8 (7p): setup emits only rule 3's statements and exactly the 7p statements; no DROP, REVOKE, ALTER DATABASE, OWNER, AUTHORIZATION, BACKUP, RESTORE", () => {
  const out: string[] = msPrintSql(REQ);
  const b = ["0", "1"];
  for (const d of b) for (const db of ["master", "app"]) for (const pw of [REQ.password, "x"]) for (const src of ["app", ""]) for (const g of b) {
    out.push(...plan(roleRows({ disabled: d, db, hash: hashOf(pw), source: src }), FACTS, procRow({ cGranted: g, dGranted: g })).map((s) => s.sql ?? ""));
  }
  out.push(...plan(roleRows(null), FACTS, PROCS_NONE).map((s) => s.sql ?? ""));
  const lines = out.flatMap((s) => s.split("\n")).filter((s) => s !== "" && !s.startsWith("--"));
  assert.ok(lines.length > 100);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Decision 7p: the only statements besides rule 3's, each named exactly (the procedures are pinned by their own tests).
  const sevenP = [
    /^CREATE CERTIFICATE \[wts_clone_v1\] ENCRYPTION BY PASSWORD = N'[^']*' WITH SUBJECT = N'[^']*', EXPIRY_DATE = N'99991231';$/,
    new RegExp(`^${esc(`EXEC (${literal(CLONE_PROC)});`)}$`),
    new RegExp(`^${esc(`EXEC (${literal(DROP_PROC)});`)}$`),
    /^ADD SIGNATURE TO \[dbo\]\.\[wts_clone_v1\] BY CERTIFICATE \[wts_clone_v1\] WITH PASSWORD = N'[^']*';$/,
    /^ADD SIGNATURE TO \[dbo\]\.\[wts_drop_v1\] BY CERTIFICATE \[wts_clone_v1\] WITH PASSWORD = N'[^']*';$/,
    /^ALTER CERTIFICATE \[wts_clone_v1\] REMOVE PRIVATE KEY;$/,
    /^CREATE LOGIN \[wts_clone_v1_signer\] FROM CERTIFICATE \[wts_clone_v1\];$/,
    /^GRANT CONTROL SERVER TO \[wts_clone_v1_signer\];$/,
    /^CREATE LOGIN \[wts_clone_v1_owner\] WITH PASSWORD = N'[^']*', CHECK_POLICY = ON;$/,
    /^ALTER LOGIN \[wts_clone_v1_owner\] DISABLE;$/,
    new RegExp(`^${esc(REC)}$`),
    /^GRANT EXECUTE ON OBJECT::\[dbo\]\.\[wts_clone_v1\] TO \[wts_app\];$/,
    /^GRANT EXECUTE ON OBJECT::\[dbo\]\.\[wts_drop_v1\] TO \[wts_app\];$/,
  ];
  const seen = new Set<number>();
  for (const s of lines) {
    const i = sevenP.findIndex((r) => r.test(s));
    if (i >= 0) {
      seen.add(i);
      continue;
    }
    assert.doesNotMatch(code(s), /\bDROP\b|\bREVOKE\b|\bDENY\b|\bALTER\s+DATABASE\b|\bOWNER\b|\bAUTHORIZATION\b|\bIMPERSONATE\b|\bCONTROL\b|\bsysadmin\b|\bdb_owner\b|\bEXECUTE\s+AS\b|\bTRUSTWORTHY\b|\bBACKUP\b|\bRESTORE\b|\bdb_backupoperator\b|\bCREATE ANY DATABASE\b/i, s);
    assert.match(s, /^(SELECT |USE \[|IF HAS_DBACCESS\(|ELSE SELECT |BEGIN TRANSACTION;$|COMMIT TRANSACTION;$|CREATE LOGIN \[wts_app\] WITH PASSWORD |CREATE USER \[wts_app\] FOR LOGIN \[wts_app\];$|EXEC sys\.sp_addextendedproperty @name = N'wts_role'|ALTER LOGIN \[wts_app\] (ENABLE;|WITH ))/, s);
  }
  assert.equal(seen.size, sevenP.length, "every 7p statement was emitted");
});

test("--print-sql shows placeholders, never the password", () => {
  const text = msPrintSql(REQ).join("\n");
  assert.match(text, /CREATE LOGIN \[wts_app\] WITH PASSWORD = N'<password from the admin variable, or generated>'/);
  assert.match(text, /ENCRYPTION BY PASSWORD = N'<one-time password, generated, used only in this statement>'/);
  assert.ok(!text.includes(REQ.password));
});

test("the password hash check: the right password matches, any other or a hash of another form does not", () => {
  const h = hashOf("Pa55-word-1");
  assert.equal(mssqlHashMatches(h, "Pa55-word-1"), true);
  assert.equal(mssqlHashMatches(h.toLowerCase(), "Pa55-word-1"), true);
  assert.equal(mssqlHashMatches(h, "Pa55-word-2"), false);
  for (const bad of ["", "0x0100" + h.slice(6), h.slice(0, -2), "md5x"]) assert.equal(mssqlHashMatches(bad, "Pa55-word-1"), false, bad);
});

test("hardening warning (8b7): the from login is a sysadmin, owns the source, or is in db_owner there", () => {
  const st = (facts: string) => msSetupState(RIGHTS, facts, roleRows(null), procRow(), "sa", "app");
  assert.deepEqual(msSetupWarnings(st("wts|app|0|0|.\nwts||."), REQ), ['login app owns app, so anything holding MS_DEV_DB_URL can drop it outside wts (README "Hardening")']);
  assert.match(msSetupWarnings(st("wts|sa|1|0|.\nwts||."), REQ)[0], /login app is a sysadmin/);
  assert.match(msSetupWarnings(st("wts|sa|0|0|.\nwts|db_datareader,db_owner|."), REQ)[0], /member of db_owner in app/);
  assert.deepEqual(msSetupWarnings(st("wts|sa|0|0|.\nwts|db_datareader|."), REQ), []);
});
