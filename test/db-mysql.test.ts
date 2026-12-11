// The mysql dialect without a server (slice 13g). Each attack the postgres slices met has its mysql
// case here, and each test fails when its guard is removed:
// - quoting that depends on settings: sql_mode NO_BACKSLASH_ESCAPES / ANSI_QUOTES and multibyte
//   client character sets (GBK, BIG5, SJIS) -> every value is a hex literal, every statement ASCII;
// - settings that change who wts runs as or where it connects: MYSQL_HOST, MYSQL_PWD, option files,
//   .mylogin.cnf, the container's own MYSQL* -> --defaults-file first, inherited and container
//   MYSQL* cleared, MYSQL_TEST_LOGIN_FILE pinned to a missing file, the password never on argv;
// - an admin that is too strong (decision 7m): the G1 probe passes only a full answer with the read
//   set on the source and no global right, role or grant option;
// - setup taking over a user (decision 7n): only a new user, or the '%' account carrying the marker;
// - a dump that carries client commands in its bodies (review B1): only mysqldump's own DEFINER
//   clauses are removed and the removal never changes how the client reads the rest; the mysql
//   client runs with its client commands off, and a client without the options is refused;
// - G8: setup's statements only create, align and grant; wts never sends trigger or event DDL.
// The real-server runs are in test/ci/mysql.sh and test/db-live-mysql.test.ts (CI db-mysql job).
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import fs from "node:fs";
import type { Conn, SetupRequest } from "../src/db/dialect.js";
import { dockerSources, dockerTarget } from "../src/db/docker.js";
import { formatMarker, roleMarker } from "../src/db/guards.js";
import {
  COMMANDS_OFF, COPY_PRIVILEGES, DOCKER_WRAPPER, countGap, missingCommandOptions, SOURCE_PRIVILEGES, clientVersion, copyPattern, definerStripper, grantMatches, literal, myPrintSql,
  mySetupPlan, mySetupState, mySetupWarnings, mysql, optionFile, probeVerdict, setupSql, snapshotCalls, sql, textString, toolCall, withOptionFile,
} from "../src/db/mysql.js";
import { commandLine, toolEnv } from "../src/db/run-tool.js";
import { HOSTILE_DUMP } from "./fixtures/my-hostile-dump.js";
import { PAYLOADS } from "./fixtures/pg-payloads.js";

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex").toUpperCase();
const host: Conn = { url: "", info: { host: "localhost", port: 3306, database: "app", user: "wts_app", password: "Pw-#;' $x" }, dockerPort: 3306 };
const target = { container: "dev-my", endpoint: "npipe:////./pipe/docker_engine", engineId: "E1", containerId: "c".repeat(64), unset: ["MYSQL_ROOT_PASSWORD", "MYSQL_HOST", "MYSQL_PWD"] };
const docker: Conn = { ...host, docker: "dev-my", dockerTarget: target };

/** Every statement the dialect builds for create, drop and the probe, with `value` where a value goes. */
const statements = (value: string) => [sql.exists("app_feat"), sql.create("app_feat"), sql.marker("app_feat", value), sql.markerExists("app_feat"), sql.readMarker("app_feat"), sql.drop("app_feat"), sql.probe("app"), sql.version()];

// ---- quoting ----------------------------------------------------------------------------------

const PAYLOADS_MY = [...PAYLOADS, '"; SELECT 4242; --', "`; SELECT 4242; --", "\\\\'\"`", "\0\x1a\n\r", "¿\\'; SELECT 4242; --"];

/**
 * Where a '...' literal starting at `start` ends, as mysql's lexer reads it: with backslash escapes
 * (the default) or without (NO_BACKSLASH_ESCAPES), in UTF-8 or GBK (whose second byte can be 0x5C).
 */
function scanQuoted(b: Buffer, start: number, backslash: boolean, gbk: boolean): number {
  let i = start + 1;
  while (i < b.length) {
    if (gbk && b[i] >= 0x81 && b[i] <= 0xfe) i += 2;
    else if (backslash && b[i] === 0x5c) i += 2;
    else if (b[i] === 0x27 && b[i + 1] === 0x27) i += 2;
    else if (b[i] === 0x27) return i;
    else i++;
  }
  return -1;
}

test("quoting: a value is a hex literal, so no sql_mode or client character set can end it early", () => {
  for (const p of PAYLOADS_MY) {
    const lit = literal(p);
    assert.equal(lit, `_utf8mb4 X'${hex(p)}' COLLATE utf8mb4_bin`);
    assert.match(lit, /^_utf8mb4 X'[0-9A-F]*' COLLATE utf8mb4_bin$/);
    for (const s of statements(formatMarker({ wts: "s1", worktree: p, database: "app_feat", source: "app", created: "t" }))) assert.match(s, /^[\x20-\x7e\n]*$/, "every statement is printable ASCII");
    // The literal's quotes enclose only hex digits: the lexer ends it at the same byte in every mode.
    const b = Buffer.from(lit, "latin1");
    for (const [bs, gbk] of [[true, false], [false, false], [true, true], [false, true]] as const) assert.equal(scanQuoted(b, lit.indexOf("'"), bs, gbk), lit.length - " COLLATE utf8mb4_bin".length - 1);
  }
});

test("quoting can say no: the usual '...' with \\ and ' escaped breaks under NO_BACKSLASH_ESCAPES and GBK", () => {
  const naive = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const p = String.raw`x\'; SELECT 4242; --`;
  const lit = Buffer.from(naive(p), "latin1");
  assert.equal(scanQuoted(lit, 0, true, false), lit.length - 1, "fine with backslash escapes");
  assert.notEqual(scanQuoted(lit, 0, false, false), lit.length - 1, "NO_BACKSLASH_ESCAPES ends it early");
  const cjk = Buffer.concat([Buffer.from("'"), Buffer.from([0xd5]), Buffer.from(String.raw`\\\'; SELECT 4242; --'`, "latin1")]);
  assert.notEqual(scanQuoted(cjk, 0, true, true), cjk.length - 1, "GBK swallows the first \\");
});

test("quoting: plain strings (COMMENT, IDENTIFIED BY) refuse ' \\ and anything but printable ASCII", () => {
  assert.equal(textString(roleMarker("wts_app")), `'${roleMarker("wts_app")}'`);
  for (const bad of ["a'b", "a\\b", "表", "a\nb"]) assert.throws(() => textString(bad));
  assert.throws(() => sql.create("x`; DROP DATABASE app; --"), /not a database name/);
  assert.throws(() => sql.create("-x"), /not starting with -/);
  assert.throws(() => snapshotCalls(host, "--all-databases", "app_feat", "f"), /not starting with -/);
});

// ---- isolation ----------------------------------------------------------------------------------

const INHERITED = { MYSQL_HOST: "192.0.2.1", MYSQL_PWD: "evil", MYSQL_TCP_PORT: "1", MYSQL_TEST_LOGIN_FILE: "/evil/.mylogin.cnf", MYSQL_GROUP_SUFFIX: "_evil", LIBMYSQL_ENABLE_CLEARTEXT_PLUGIN: "1", MYSQL_UNIX_PORT: "/evil.sock", PATH: "/bin" };

test("isolation, host mode: --defaults-file first, inherited MYSQL* dropped, no .mylogin.cnf, the password only in the option file", async () => {
  let seen = "";
  await withOptionFile(host, async (file) => {
    assert.ok(file);
    seen = file;
    assert.equal(fs.readFileSync(file, "utf8"), `[client]\npassword="${host.info.password}"\n`);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0, "only the user reads it");
    for (const c of [toolCall(host, "mysql", ["--batch"], file, "SELECT 1;"), ...Object.values(snapshotCalls(host, "app", "app_feat", file))]) {
      assert.equal(c.argv[1], `--defaults-file=${file}`, "first, so no other option file is read");
      assert.ok(c.argv.includes("--protocol=TCP") && c.argv.includes("--host=localhost") && c.argv.includes("--user=wts_app"));
      assert.ok(!c.argv.join(" ").includes(host.info.password!), "no password on argv");
      const env = toolEnv(c, INHERITED);
      for (const k of Object.keys(INHERITED).filter((k) => k !== "PATH" && k !== "MYSQL_TEST_LOGIN_FILE")) assert.equal(env[k], undefined, `${k} dropped`);
      assert.equal(env.MYSQL_TEST_LOGIN_FILE, `${file}.none`);
      assert.equal(env.PATH, "/bin");
    }
  });
  assert.equal(fs.existsSync(seen), false, "the option file is removed after the call");
});

test("isolation, docker mode: the container's MYSQL* cleared, the option file written inside from -e, never argv", () => {
  const c = toolCall(docker, "mysql", ["--batch"], undefined, "SELECT 1;");
  const line = commandLine(c);
  assert.deepEqual(line.slice(0, 6), ["docker", "-H", target.endpoint, "exec", "-i", "-e"]);
  assert.equal(line[6], "WTS_MYSQL_CNF");
  assert.deepEqual(line.slice(8, 15), ["env", "-u", "MYSQL_ROOT_PASSWORD", "-u", "MYSQL_HOST", "-u", "MYSQL_PWD"]);
  assert.deepEqual(line.slice(15, 20), ["sh", "-c", DOCKER_WRAPPER, "sh", "mysql"]);
  assert.ok(line.includes("--host=127.0.0.1") && line.includes("--port=3306"));
  assert.ok(!line.join(" ").includes(host.info.password!), "no password on argv");
  assert.equal(c.env!.WTS_MYSQL_CNF, optionFile(host.info.password));
  assert.equal(toolEnv(c, INHERITED).MYSQL_HOST, undefined, "nor in the docker client's environment");
  assert.match(DOCKER_WRAPPER, /umask 077; f=\$\(mktemp\).*trap 'rm -f "\$f"' EXIT.*unset WTS_MYSQL_CNF; MYSQL_TEST_LOGIN_FILE="\$f\.none".*"\$tool" --defaults-file="\$f" "\$@"$/);
});

test("isolation: dockerTarget lists the container's own MYSQL* and PG* variables to clear", () => {
  const real = dockerSources.cli;
  try {
    dockerSources.cli = (args) => {
      if (args[0] === "context") return "npipe:////./pipe/docker_engine\n";
      if (args[2] === "info") return "E1\n";
      return `${"c".repeat(64)}\nPATH\nMYSQL_ROOT_PASSWORD\nMYSQL_MAJOR\nmysql_pwd\nLIBMYSQL_PLUGIN_DIR\nPGDATA\nGOSU_VERSION\n`;
    };
    assert.deepEqual(dockerTarget("dev-my", {}).unset, ["MYSQL_ROOT_PASSWORD", "MYSQL_MAJOR", "mysql_pwd", "LIBMYSQL_PLUGIN_DIR", "PGDATA"]);
  } finally {
    dockerSources.cli = real;
  }
});

test("isolation: the option file takes only a password it cannot be broken out of", () => {
  assert.equal(optionFile(undefined), "[client]\n");
  for (const bad of ['a"\ninit-command=DROP DATABASE app', "a\\", "a\nhost=evil", "表"]) assert.throws(() => optionFile(bad), /printable ASCII without/);
});

// ---- G1 probe ------------------------------------------------------------------------------------

/** The probe's rows for a user with `grants` ([level, on, privilege, grantable?]). */
function probeRows(user: string, grants: [string, string, string, boolean?][], extra: string[][] = [], as = `${user}@%`): string[][] {
  const g = `'${user}'@'%'`;
  return [
    ["who", hex(as), hex(`${user}@172.17.0.1`), hex("8.4.3")],
    ["source", "1"],
    ["global", hex(g), hex("USAGE"), "NO"],
    ...grants.map(([level, on, p, opt]) => (level === "global" ? [level, hex(g), hex(p), opt ? "YES" : "NO"] : [level, hex(g), hex(on), hex(p), opt ? "YES" : "NO"])),
    ...extra,
    ["end"],
  ];
}
const WTS_APP: [string, string, string][] = [...SOURCE_PRIVILEGES.map((p) => ["schema", "app", p] as [string, string, string]), ...COPY_PRIVILEGES.map((p) => ["schema", "app\\_%", p] as [string, string, string])];

test("G1 probe: the user setup makes passes; every stronger grant is a reason (deny by default)", () => {
  assert.equal(probeVerdict(probeRows("wts_app", WTS_APP), "wts_app", "app"), null);
  assert.equal(probeVerdict(probeRows("wts_app", [...WTS_APP, ["global", "*", "SHOW_ROUTINE"]]), "wts_app", "app"), null, "SHOW_ROUTINE only reads definitions");
  const cases: [[string, string, string, boolean?][], RegExp][] = [
    [[["global", "*", "DROP"]], /global privileges \(DROP\)/],
    [[["global", "*", "SUPER"]], /global privileges \(SUPER\)/],
    [[["global", "*", "SELECT"]], /global privileges \(SELECT\)/],
    [[["schema", "app", "DROP"]], /DROP on app \(schema app\)/],
    [[["schema", "app", "ALTER"]], /ALTER on app/],
    [[["schema", "a%", "CREATE"]], /CREATE on app \(schema a%\)/],
    [[["schema", "AP_", "DELETE"]], /DELETE on app \(schema AP_\)/],
    [[["schema", "app", "SELECT", true]], /SELECT WITH GRANT OPTION on app/],
    [[["table", "app", "DROP"]], /DROP on app \(table app\)/],
    [[["column", "app", "UPDATE"]], /UPDATE on app \(column app\)/],
    // Review m2: a global grant option, even on the allowed USAGE / SHOW_ROUTINE.
    [[["global", "*", "SHOW_ROUTINE", true]], /global privileges \(SHOW_ROUTINE WITH GRANT OPTION\)/],
    [[["global", "*", "USAGE", true]], /global privileges \(USAGE WITH GRANT OPTION\)/],
    // Review m1: any right in the mysql system schema (the grant tables), by name or pattern.
    [[["schema", "mysql", "UPDATE"]], /UPDATE in the mysql system schema \(schema mysql\)/],
    [[["schema", "my%", "SELECT"]], /SELECT in the mysql system schema \(schema my%\)/],
    [[["table", "mysql", "INSERT"]], /INSERT in the mysql system schema \(table mysql\)/],
    [[["column", "MYSQL", "UPDATE"]], /UPDATE in the mysql system schema/],
  ];
  for (const [grants, re] of cases) assert.match(probeVerdict(probeRows("wts_app", [...WTS_APP, ...grants]), "wts_app", "app") ?? "passed", re);
  // A pattern that only looks like the source does not match it: \_ is a literal _.
  assert.equal(probeVerdict(probeRows("wts_app", [...WTS_APP, ["schema", "ap\\_", "DROP"]]), "wts_app", "app"), null);
});

test("G1 probe: roles, another session user, a malformed answer and an unseen source never pass", () => {
  assert.match(probeVerdict(probeRows("wts_app", WTS_APP, [["role", hex("wts_app"), hex("%"), hex("dba")]]), "wts_app", "app") ?? "", /has a role/);
  assert.match(probeVerdict(probeRows("wts_app", WTS_APP, [["role", hex("*"), hex("*"), hex("`dba`@`%`")]]), "wts_app", "app") ?? "", /has a role/);
  assert.match(probeVerdict(probeRows("wts_app", WTS_APP, [], "root@%"), "wts_app", "app") ?? "", /session runs as root@%/);
  const rows = probeRows("wts_app", WTS_APP);
  assert.match(probeVerdict(rows.slice(0, -1), "wts_app", "app") ?? "", /cannot read/, "no end row");
  assert.match(probeVerdict([...rows.slice(0, 3), ["schema", "zz"], ...rows.slice(3)], "wts_app", "app") ?? "", /cannot read/);
  assert.match(probeVerdict([rows[0], ["source", "1"], ["global", hex("'wts_app'@'%'"), hex("USAGE"), "MAYBE"], ["end"]], "wts_app", "app") ?? "", /cannot read/);
  assert.throws(() => probeVerdict([rows[0], ["source", "0"], ["end"]], "wts_app", "app"), /not found/);
  // Review M12, at drop: a source the user cannot see does not stop the verdict; every grant is still read.
  const unseen = (grants: [string, string, string, boolean?][]) => probeRows("wts_app", grants).map((r) => (r[0] === "source" ? ["source", "0"] : r));
  assert.throws(() => probeVerdict(unseen(WTS_APP), "wts_app", "app", { missingSource: "error" }), /not found/);
  assert.equal(probeVerdict(unseen(WTS_APP), "wts_app", "app", { missingSource: "pass" }), null);
  assert.match(probeVerdict(unseen([...WTS_APP, ["global", "*", "DROP"]]), "wts_app", "app", { missingSource: "pass" }) ?? "", /global privileges \(DROP\)/);
  assert.match(probeVerdict(unseen([...WTS_APP, ["schema", "a%", "DROP"]]), "wts_app", "app", { missingSource: "pass" }) ?? "", /DROP on app \(schema a%\)/);
  assert.match(probeVerdict(unseen(WTS_APP).map((r) => (r[0] === "who" ? ["who", hex("root@%"), r[2], r[3]] : r)), "wts_app", "app", { missingSource: "pass" }) ?? "", /session runs as root@%/);
  // A superuser's answer lists everyone's grants: only its own count, and root's are global.
  const root = [["who", hex("root@%"), hex("root@localhost"), hex("8.0.40")], ["source", "1"], ["global", hex("'root'@'%'"), hex("DROP"), "YES"], ...probeRows("wts_app", WTS_APP).slice(2)];
  assert.match(probeVerdict(root, "root", "app") ?? "", /root has global privileges \(DROP WITH GRANT OPTION\)/);
});

test("grant patterns: copies are granted by the template's escaped prefix, never one that covers the source", () => {
  assert.equal(copyPattern("app_{worktree}", "app"), "`app\\_%`");
  assert.ok(grantMatches("app\\_%", "app_feat_login") && !grantMatches("app\\_%", "app") && !grantMatches("app\\_%", "appxfeat"));
  assert.ok(grantMatches("a%", "app") && grantMatches("AP_", "app") && grantMatches("%", "app"));
  assert.throws(() => copyPattern("{worktree}_app", "app"), /has none/);
  assert.throws(() => copyPattern("app{worktree}", "app"), /would match the source app/);
  assert.throws(() => copyPattern("app_{worktree}", "app_main"), /would match the source app_main/);
  assert.equal(setupSql.grantSource("wts_app", "my_app"), "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON `my\\_app`.* TO 'wts_app'@'%';", "the source's _ is escaped too");
});

// ---- snapshot ----------------------------------------------------------------------------------

test("snapshot: one consistent dump with routines, triggers and events, the marker table skipped, into the copy only", () => {
  const { dump, restore } = snapshotCalls(host, "app", "app_feat", "f.cnf");
  for (const a of ["--single-transaction", "--routines", "--triggers", "--events", "--no-tablespaces", "--set-gtid-purged=OFF", "--hex-blob", "--ignore-table=app._wts_owner"]) assert.ok(dump.argv.includes(a), a);
  assert.equal(dump.argv.at(-1), "app");
  assert.ok(!dump.argv.includes("--databases") && !dump.argv.includes("--all-databases"), "no CREATE DATABASE / USE in the dump");
  assert.equal(restore.argv.at(-1), "--database=app_feat");
});

async function strip(chunks: string[]): Promise<string> {
  const out: Buffer[] = [];
  for await (const c of Readable.from(chunks.map((c) => Buffer.from(c, "latin1"))).pipe(definerStripper())) out.push(c as Buffer);
  return Buffer.concat(out).toString("latin1");
}

/**
 * How the mysql client reads piped input, as far as B1 needs it: where strings ('...' "..." with
 * backslash escapes), identifiers (`...`) and comments (/* ... *\/, not /*! which is code; -- and #
 * to the end of the line) start and end, and which client commands it sees outside them (a
 * backslash command anywhere, a named command at the start of a line). Returns the state at the
 * start of every line and the commands in order.
 */
function clientReading(input: string): { states: string[]; commands: string[] } {
  const NAMED = /^\s*(system|source|tee|notee|pager|nopager|connect|charset|warnings|nowarning|rehash|status|exit|quit|go|ego|print|prompt|edit|help|clear|resetconnection|query_attributes|delimiter|use)(\s|;|$)/i;
  let state = "code";
  const states: string[] = [];
  const commands: string[] = [];
  for (const line of input.split("\n")) {
    states.push(state);
    const named = state === "code" ? NAMED.exec(line) : null;
    if (named) commands.push(named[1].toLowerCase());
    for (let i = 0; i < line.length; i++) {
      const [c, n, m] = [line[i], line[i + 1], line[i + 2]];
      if (state === "code") {
        if (c === "'" || c === '"' || c === "`") state = c;
        else if (c === "/" && n === "*" && m !== "!" && m !== "+") (state = "/*"), i++;
        else if (c === "#" || (c === "-" && n === "-" && (m === undefined || /\s/.test(m)))) break;
        else if (c === "\\") commands.push(`\\${n ?? ""}`), i++;
      } else if (state === "/*") {
        if (c === "*" && n === "/") (state = "code"), i++;
      } else if (state === "`") {
        if (c === "`") state = "code";
      } else if (c === "\\") i++;
      else if (c === state) state = "code";
    }
  }
  return { states, commands };
}

/** The stripper of 7498f2d (review B1): every DEFINER=`..`@`..` outside INSERT lines. */
const oldStrip = (dump: string) => dump.split("\n").map((l) => (l.startsWith("INSERT INTO ") ? l : l.replace(/DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`/g, ""))).join("\n");

test("snapshot: only mysqldump's own DEFINER clauses are removed (views, triggers, routines, events), row data untouched", async () => {
  const dump = [
    "/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=`app`@`%` SQL SECURITY DEFINER */\n/*!50001 VIEW `v` AS select 1 */;\n",
    "/*!50003 CREATE*/ /*!50017 DEFINER=`app`@`%`*/ /*!50003 TRIGGER `t` BEFORE INSERT ON `items` FOR EACH ROW SET NEW.n = 1 */;;\n",
    "CREATE DEFINER=`wts-app.1`@`10.0.%` PROCEDURE `p`()\nBEGIN SELECT 1; END ;;\n",
    "/*!50106 CREATE*/ /*!50117 DEFINER=`app`@`::1`*/ /*!50106 EVENT `e` ON SCHEDULE EVERY 1 DAY DO SELECT 1 */ ;;\n",
    "INSERT INTO `items` VALUES (1,'DEFINER=`app`@`%` stays'),(2,'\xd5\\'');\n",
  ].join("");
  // Split at every byte position class: inside a DEFINER, inside a row, at a newline.
  for (const at of [5, 60, 77, dump.indexOf("INSERT") + 20, dump.length - 3]) {
    const out = await strip([dump.slice(0, at), dump.slice(at)]);
    assert.equal((out.match(/DEFINER=`/g) ?? []).length, 1, "only the one inside row data is left");
    assert.ok(out.includes("INSERT INTO `items` VALUES (1,'DEFINER=`app`@`%` stays'),(2,'\xd5\\'');\n"));
    assert.ok(out.includes("/*!50013 SQL SECURITY DEFINER */\n") && out.includes("\nCREATE PROCEDURE `p`()\n"));
    assert.ok(out.includes("/*!50003 CREATE*/ /*!50017 */ /*!50003 TRIGGER `t`") && out.includes("/*!50106 CREATE*/ /*!50117 */ /*!50106 EVENT `e`"));
  }
  // Anywhere else, or a name with a character outside DEFINER_NAME: left alone (the restore then
  // fails on SET_USER_ID; it never runs under another name).
  for (const line of [
    "CREATE DEFINER=`a``pp`@`%` PROCEDURE `p`()",
    "CREATE DEFINER=`o'x`@`%` PROCEDURE `p`()",
    "CREATE DEFINER=`a`@`%` TRIGGER `t`",
    " CREATE DEFINER=`a`@`%` PROCEDURE `p`()",
    "SET @a = 'x', @b = 'CREATE DEFINER=`a`@`%` PROCEDURE `p`()'",
    "/*!50013 DEFINER=`a`@`%` SQL SECURITY DEFINER */ \\! touch x",
    "/*!50003 CREATE*/ /*!50017 DEFINER=`a\\`@`%`*/ /*!50003 TRIGGER `t`",
  ]) {
    assert.equal(await strip([`${line}\n`]), `${line}\n`, line);
  }
});

test("snapshot, hostile bodies (review B1): a real dump with client commands hidden in trigger, event, routine and view bodies and comments reads the same after the strip", async () => {
  const before = clientReading(HOSTILE_DUMP);
  assert.deepEqual([...new Set(before.commands)], ["delimiter"], "the dump as mysqldump wrote it runs no client command but DELIMITER");
  for (const at of [100, HOSTILE_DUMP.indexOf("DEFINER=`root`") + 12, HOSTILE_DUMP.indexOf("\\! touch")]) {
    const out = await strip([HOSTILE_DUMP.slice(0, at), HOSTILE_DUMP.slice(at)]);
    assert.deepEqual(clientReading(out), before, "same states at every line start, same commands");
    assert.ok(!out.includes("`root`@`localhost`"), "every definer mysqldump wrote is gone");
    assert.equal(out.split("'DEFINER=`'").length, HOSTILE_DUMP.split("'DEFINER=`'").length, "the DEFINER text inside bodies stays");
  }
  // The model can say no: 7498f2d's stripper turns body text into client commands.
  const old = clientReading(oldStrip(HOSTILE_DUMP));
  assert.notDeepEqual(old.states, before.states);
  assert.ok(old.commands.includes("\\!"), old.commands.join(" "));
});

test("snapshot, hostile bodies (review B1): a line that looks like mysqldump's own, in a string, identifier or comment, does not change the reading of what follows", async () => {
  const places = [
    "/*!50013 DEFINER=`app`@`%` SQL SECURITY DEFINER */",
    "/*!50003 CREATE*/ /*!50017 DEFINER=`a-b`@`%`*/ /*!50003 TRIGGER `t` ",
    "/*!50106 CREATE*/ /*!50117 DEFINER=`app`@`localhost`*/ /*!50106 EVENT `e` ",
    "CREATE DEFINER=`app`@`::1` FUNCTION `f`() ",
  ];
  const contexts: [string, string][] = [["SELECT '", "'"], ['SELECT "', '"'], ["SELECT `", "`"], ["SELECT 1 /* ", " */"], ["SELECT '\\", "'"]];
  for (const place of places) {
    for (const [open, close] of contexts) {
      for (const tail of ["", "*/", "'", "`", "\\", "-- x"]) {
        const text = `${open}\n${place}${tail}\n\\! touch /tmp/x\nsource /tmp/x\n${close};\n`;
        const out = await strip([text]);
        if (tail === "" || !place.startsWith("/*!50013")) assert.notEqual(out, text, "the place was stripped"); // the view's is a whole line
        assert.deepEqual(clientReading(out), clientReading(text), JSON.stringify(text));
      }
    }
  }
});

test("restore: every mysql call runs with client commands off; a client without the options is refused", () => {
  assert.deepEqual(COMMANDS_OFF, ["--skip-commands", "--skip-system-command"]);
  const { dump, restore } = snapshotCalls(host, "app", "app_feat", "f.cnf");
  for (const c of [restore, toolCall(host, "mysql", ["--batch"], "f.cnf", "SELECT 1;"), toolCall(docker, "mysql", ["--batch"], undefined, "SELECT 1;")]) {
    for (const o of COMMANDS_OFF) assert.ok(c.argv.includes(o), `${o} in ${c.argv.join(" ")}`);
  }
  assert.ok(!dump.argv.includes("--skip-commands"), "mysqldump has no such option");
  const help = "  --commands          Enable or disable processing of local mysql commands.\n  --system-command    Enable (by default) or disable the system mysql command.\n";
  assert.deepEqual(missingCommandOptions(help), []);
  assert.deepEqual(missingCommandOptions("  --compress  Use compression.\n  --system-command    ...\n"), ["--commands"]);
  assert.deepEqual(missingCommandOptions("  -G, --named-commands  Enable named commands.\n"), ["--commands", "--system-command"]);
});

test("tools: client versions; MariaDB and pre-8 clients are not accepted", () => {
  assert.equal(clientVersion("mysql  Ver 8.4.3 for Linux on x86_64 (MySQL Community Server - GPL)"), "8.4.3");
  assert.equal(clientVersion("mysqldump  Ver 8.0.40-0ubuntu0.24.04.1 for Linux on x86_64 ((Ubuntu))"), "8.0.40");
  assert.equal(clientVersion("mysql  Ver 15.1 Distrib 10.11.6-MariaDB, for debian-linux-gnu"), undefined);
  assert.equal(mysql.parse("mysql://wts_app:p%40ss@localhost:3306/app").password, "p@ss");
  assert.equal(mysql.withDatabase("Server=localhost;Port=3306;Database=app;User ID=wts_app;Password=x", "app_feat"), "Server=localhost;Port=3306;Database=app_feat;User ID=wts_app;Password=x");
});

test("snapshot: a copy with fewer objects than the source is a failure (mysqldump skips what it may not see)", () => {
  assert.equal(countGap(["2", "1", "1", "2", "1"], ["2", "1", "1", "2", "1"]), null);
  assert.equal(countGap(["2", "1", "1", "2", "1"], ["2", "1", "1", "0", "1"]), "routines 0 of 2");
  assert.equal(countGap(["2", "1"], ["2", "1", "1", "0", "1"]), "the object counts could not be read");
  assert.match(sql.counts("app_feat"), /TABLE_NAME <> _utf8mb4 X'5F7774735F6F776E6572'/, "the marker table is not counted");
});

// ---- setup (8b4, G8, decision 7n) -----------------------------------------------------------------

const REQ: SetupRequest = { role: "wts_app", password: "generated-Pw_1", source: "app", fromUser: "app", fromEnv: "DEV_DB_URL", nameTemplate: "app_{worktree}" };
const ROOT_ROWS = [["who", hex("root@%"), hex("root@172.17.0.1"), hex("8.4.3")], ["source", "1"], ["global", hex("'root'@'%'"), hex("CREATE USER"), "YES"]];

function state(opts: { accounts?: [string, string][]; grants?: string[][]; loginOk?: boolean; version?: string; databases?: string[]; binlog?: string[] } = {}) {
  const rows = [
    ...ROOT_ROWS.map((r) => (r[0] === "who" && opts.version ? ["who", r[1], r[2], hex(opts.version)] : r)),
    ...(opts.grants ?? []),
    ...(opts.accounts ?? []).map(([h, attr]) => ["account", hex("wts_app"), hex(h), hex(attr)]),
    ...(opts.databases ?? ["app"]).map((d) => ["database", hex(d)]),
    ["binlog", ...(opts.binlog ?? ["1", "0"])],
    ["end"],
  ];
  return mySetupState(rows, "root", REQ, opts.loginOk ?? false);
}
const marked = (role = "wts_app") => JSON.stringify({ comment: roleMarker(role) });
const granted = (on: string, privs: readonly string[]) => privs.map((p) => ["schema", hex("'wts_app'@'%'"), hex(on), hex(p), "NO"]);

test("setup G8 (static): only CREATE USER, ALTER USER and GRANT; the source gets only the read set; no DROP, REVOKE, ALTER DATABASE or OWNER", () => {
  const all = [setupSql.createUser("wts_app", "pw"), setupSql.alignPassword("wts_app", "pw"), setupSql.grantSource("wts_app", "app"), setupSql.grantShowRoutine("wts_app"), setupSql.grantCopies("wts_app", copyPattern("app_{worktree}", "app"))];
  for (const s of all) {
    assert.match(s, /^(CREATE USER|ALTER USER|GRANT) /);
    assert.doesNotMatch(s, /\b(REVOKE|OWNER|ALTER DATABASE|DROP (DATABASE|TABLE|USER|SCHEMA|TRIGGER|EVENT))\b/i);
  }
  assert.match(setupSql.grantSource("wts_app", "app"), /^GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON `app`\.\* /);
  assert.match(setupSql.createUser("wts_app", "pw"), / COMMENT 'wts-role:v1:\{"role":"wts_app","by":"wts db setup"\}';$/, "marker in the same statement");
  for (const line of myPrintSql(REQ)) assert.ok(!line.includes(REQ.password), "print-sql shows no password");
});

test("wts never sends trigger or event DDL to the source (static: every statement it builds)", () => {
  const built = [...statements("x"), ...myPrintSql(REQ), setupSql.inspect("wts_app", "app")];
  for (const s of built) assert.doesNotMatch(s, /\b(CREATE|DROP|ALTER)\s+(DEFINER\s*=\s*\S+\s+)?(TRIGGER|EVENT)\b/i, s.slice(0, 80));
  // The only statements with a database are the copy's; the dump reads the source, the restore writes the copy.
  for (const s of [sql.create("app_feat"), sql.marker("app_feat", "m"), sql.drop("app_feat")]) assert.doesNotMatch(s, /`app`/);
  assert.equal(snapshotCalls(host, "app", "app_feat", "f").restore.argv.filter((a) => a.startsWith("--database") || a === "app").join(), "--database=app_feat");
});

test("setup plan: a new user is created with its marker and granted; a second run with everything in place is all unchanged", () => {
  const fresh = mySetupPlan(state(), REQ);
  assert.deepEqual(fresh.map((s) => s.status), ["created", "granted", "granted", "granted"]);
  assert.equal(fresh[0].sql, setupSql.createUser("wts_app", REQ.password));
  const again = mySetupPlan(state({ accounts: [["%", marked()]], loginOk: true, grants: [...granted("app", SOURCE_PRIVILEGES), ...granted("app\\_%", COPY_PRIVILEGES), ["global", hex("'wts_app'@'%'"), hex("SHOW_ROUTINE"), "NO"]] }), REQ);
  assert.deepEqual(again.map((s) => s.status), ["unchanged", "unchanged", "unchanged", "unchanged"]);
  const partial = mySetupPlan(state({ accounts: [["%", marked()]], loginOk: false, grants: granted("app", ["SELECT"]) }), REQ);
  assert.deepEqual(partial.map((s) => [s.status, s.sql?.split(" ").slice(0, 2).join(" ")]), [["aligned", "ALTER USER"], ["granted", "GRANT SELECT,"], ["granted", "GRANT SELECT,"], ["granted", "GRANT SHOW_ROUTINE"]]);
});

test("setup 7n: an existing user without the marker, with another account, or with the marker of another name is refused before any statement", () => {
  for (const attr of ["", JSON.stringify({ comment: "made by a person" }), marked("other_role"), "{not json"]) {
    assert.throws(() => mySetupPlan(state({ accounts: [["%", attr]] }), REQ), /already exists and was not created by wts db setup/);
  }
  assert.throws(() => mySetupPlan(state({ accounts: [["localhost", marked()], ["%", marked()]] }), REQ), /wts_app@localhost exists and setup does not manage it/);
  // Review M17: the advice for the default user names a new one in the admin variable, never "remove it" (that leads back here).
  const advice = "To go on, set DEV_ADMIN to a connection string for a user that does not exist yet (same server, its user and a password; setup creates it) and run setup again";
  for (const accounts of [[["%", ""]], [["localhost", marked()], ["%", marked()]]] as [string, string][][]) {
    assert.throws(() => mySetupPlan(state({ accounts }), { ...REQ, adminEnv: "DEV_ADMIN", defaultRole: "wts_app" }), (e: Error) => e.message.includes(advice) && !/remove/.test(e.message));
  }
  assert.throws(() => mySetupPlan(state({ accounts: [["%", ""]] }), { ...REQ, adminEnv: "DEV_ADMIN", defaultRole: "wts_other" }), /, or remove DEV_ADMIN so setup creates wts_other;/);
});

test("setup G8.4: a marked user with more rights on the source, a global right or a role is refused, never revoked", () => {
  const base = { accounts: [["%", marked()]] as [string, string][], loginOk: true };
  for (const extra of [granted("app", ["DROP"]), [["global", hex("'wts_app'@'%'"), hex("SUPER"), "NO"]], [["role", hex("wts_app"), hex("%"), hex("dba")]]]) {
    assert.throws(() => mySetupPlan(state({ ...base, grants: [...granted("app", SOURCE_PRIVILEGES), ...extra] }), REQ), /never adopts such a user and never revokes/);
  }
});

test("setup refusals: a password the tools cannot carry, an old server, a superuser without CREATE USER", () => {
  for (const pw of ["it's", "back\\slash", 'quo"te']) assert.throws(() => mySetupPlan(state(), { ...REQ, password: pw }));
  assert.throws(() => state({ version: "8.0.20" }), /below 8\.0\.21/);
  assert.throws(() => mySetupState([...ROOT_ROWS.slice(0, 2), ["global", hex("'root'@'%'"), hex("SELECT"), "NO"], ["binlog", "0", "0"], ["end"]], "root", REQ, false), /lacks CREATE USER or GRANT OPTION/);
});

test("setup warnings: the from user can drop the source, a database the copies' pattern covers, triggers and events, binary logging", () => {
  const s = state({ databases: ["app", "app_test", "app_wt_x"], grants: [["schema", hex("'app'@'%'"), hex("app"), hex("DROP"), "NO"]] });
  (s as unknown as { marked: string[] }).marked = ["app_wt_x"];
  const w = mySetupWarnings(s, REQ).join("\n");
  assert.match(w, /user 'app'@'%' can drop or change app .* anything holding DEV_DB_URL can drop it outside wts/);
  assert.match(w, /wts_app gets every right on app_test too/);
  assert.doesNotMatch(w, /app_wt_x/);
  assert.match(w, /can create and drop triggers and events in app/);
  assert.match(w, /log_bin_trust_function_creators is off/);
});
