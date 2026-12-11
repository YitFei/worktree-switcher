// The mysql dialect against a real server (slice 13g, CI db-mysql job on 8.0 and 8.4; skipped
// elsewhere). It runs after test/ci/mysql.sh, which made the source `app` (user app) and the
// restricted user wts_app with `wts db setup`.
//   - quoting: the payloads through literal() under every sql_mode that changes quoting and each
//     multibyte client character set; the usual escaped '...' must break (the test can say no)
//   - server-wide hostile settings (global sql_mode, init_connect SET NAMES gbk): the whole create
//     cycle as wts_app, marker read back byte for byte
//   - option files and MYSQL* variables (host, password, init-command): wts's call ignores them; a
//     plain mysql call obeys them (can say no); the container's own MYSQL* names are cleared
//   - the G1 probe against real grants: wts_app passes; root, ALL on the source, a pattern covering
//     it, and a role each give a reason, and such a user really can change the source
//   - password delivery: right works (with # ; space $), wrong or missing refused and not printed
//   - hostile bodies (review B1): client commands in trigger, event, routine and view bodies and
//     comments do not run during a create (host and docker), and the bodies copy byte for byte
// Needs WTS_TEST_MY_LIVE=1, WTS_CI_SUPERUSER, DEV_DB_URL, WTS_DB_URL, WTS_TEST_MY_CONTAINER.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { dockerTarget } from "../src/db/docker.js";
import { formatMarker, markerRefusal } from "../src/db/guards.js";
import { literal, mysql, parseProbe, sql, toolCall, withOptionFile } from "../src/db/mysql.js";
import { tools, type ToolCall } from "../src/db/run-tool.js";
import { PAYLOADS } from "./fixtures/pg-payloads.js";

const live = process.env.WTS_TEST_MY_LIVE === "1";
const skip = !live && "needs a mysql server (CI db-mysql job: WTS_TEST_MY_LIVE=1)";

const PAYLOADS_MY = [...PAYLOADS, '"; SELECT 4242; --', "`; SELECT 4242; --", "\\\\'\"`"];
const MODES = ["", "NO_BACKSLASH_ESCAPES", "ANSI_QUOTES", "ANSI_QUOTES,NO_BACKSLASH_ESCAPES"];
const CHARSETS = ["utf8mb4", "gbk", "big5", "sjis"];
const PROBE_USERS = ["wts_live_all", "wts_live_pattern", "wts_live_role", "wts_live_dyn"];
const ISO = "wts_live_iso";

function conn(name: string, opts: { docker?: boolean; password?: string | null; user?: string } = {}): Conn {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set`);
  const info = mysql.parse(url);
  if (opts.user) info.user = opts.user;
  if (opts.password === null) delete info.password;
  else if (opts.password !== undefined) info.password = opts.password;
  const c: Conn = { url, info, dockerPort: 3306 };
  if (opts.docker) {
    const container = process.env.WTS_TEST_MY_CONTAINER!;
    return { ...c, docker: container, dockerTarget: dockerTarget(container) };
  }
  return c;
}

/** Statements through wts's own mysql call (option file first, MYSQL* cleared). */
const q = (c: Conn, statement: string) => withOptionFile(c, (file) => tools.run(toolCall(c, "mysql", ["--batch", "--skip-column-names"], file, statement + "\n"), 300));
const su = (statement: string) => q(conn("WTS_CI_SUPERUSER"), statement);
const hex = (s: string) => Buffer.from(s, "utf8").toString("hex").toUpperCase();

before(async () => {
  if (!live) return;
  await su(`DROP DATABASE IF EXISTS ${ISO}; ${PROBE_USERS.map((u) => `DROP USER IF EXISTS '${u}'@'%';`).join(" ")} DROP ROLE IF EXISTS 'wts_live_r';`);
});

after(async () => {
  if (!live) return;
  await su(`SET GLOBAL sql_mode = DEFAULT; SET GLOBAL init_connect = ''; DROP DATABASE IF EXISTS app_wt_live; DROP DATABASE IF EXISTS ${ISO}; ${PROBE_USERS.map((u) => `DROP USER IF EXISTS '${u}'@'%';`).join(" ")} DROP ROLE IF EXISTS 'wts_live_r';`);
});

test("quoting: every payload comes back byte for byte under each sql_mode and client character set", { skip }, async () => {
  const c = conn("WTS_DB_URL");
  for (const mode of MODES) {
    for (const cs of CHARSETS) {
      const out = await q(c, `SET SESSION sql_mode = '${mode}'; SET NAMES ${cs};\n${PAYLOADS_MY.map((p) => `SELECT HEX(${literal(p)});`).join("\n")}`);
      assert.deepEqual(out.trim().split("\n"), PAYLOADS_MY.map(hex), `sql_mode '${mode}', ${cs}`);
    }
  }
});

test("quoting can say no: the usual escaped '...' gives another value or runs a second statement under NO_BACKSLASH_ESCAPES", { skip }, async () => {
  const p = String.raw`x\'; SELECT 4242; --`;
  const naive = `'${p.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const c = conn("WTS_DB_URL");
  assert.equal((await q(c, `SET SESSION sql_mode = ''; SELECT HEX(${naive});`)).trim(), hex(p), "fine with the default sql_mode");
  let out: string;
  try {
    out = await q(c, `SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT HEX(${naive});`);
  } catch (e) {
    out = `error: ${(e as Error).message}`;
  }
  assert.notEqual(out.trim(), hex(p), out);
});

test("hostile server settings (global sql_mode, init_connect SET NAMES gbk): the create cycle as wts_app keeps the marker byte for byte", { skip }, async () => {
  await su("SET GLOBAL sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES'; SET GLOBAL init_connect = 'SET NAMES gbk';");
  try {
    for (const docker of [false, true]) {
      const c = conn("WTS_DB_URL", { docker });
      assert.equal((await q(c, "SELECT @@SESSION.character_set_client, @@SESSION.sql_mode;")).trim(), "gbk\tANSI_QUOTES,NO_BACKSLASH_ESCAPES", "the settings reach wts_app's session");
      const want = { wts: "s1", worktree: String.raw`C:\wt\表\'; SELECT 4242 AS injected; --"x"`, database: "app_wt_live", source: "app" };
      assert.equal(await mysql.canDropSource(c, "app"), null);
      assert.equal(await mysql.exists(c, "app_wt_live"), false);
      await mysql.createDatabase(c, "app_wt_live");
      await mysql.writeMarker(c, "app_wt_live", formatMarker({ ...want, created: "t" }));
      await mysql.snapshot(c, "app", "app_wt_live", 300, () => {});
      assert.equal(markerRefusal(await mysql.readMarker(c, "app_wt_live"), want), null, `marker (${docker ? "docker" : "host"})`);
      assert.equal(await mysql.exists(c, "app_wt_live"), true);
      await mysql.dropDatabase(c, "app_wt_live", { force: false });
      assert.equal(await mysql.exists(c, "app_wt_live"), false);
    }
  } finally {
    await su("SET GLOBAL sql_mode = DEFAULT; SET GLOBAL init_connect = '';");
  }
});

test("isolation: ~/.my.cnf and MYSQL_HOST / MYSQL_PWD / MYSQL_TCP_PORT do not reach wts's call; a plain mysql call obeys them", { skip }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wts-my-home-"));
  fs.writeFileSync(path.join(home, ".my.cnf"), "[client]\nhost=192.0.2.1\nport=1\nuser=root\npassword=wrong\nconnect-timeout=3\ninit-command=\"SET @wts_pwned = 1\"\ndefault-character-set=gbk\n", { mode: 0o600 });
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, MYSQL_HOST: "192.0.2.1", MYSQL_PWD: "wrong", MYSQL_TCP_PORT: "1" });
  try {
    for (const docker of [false, true]) {
      const out = (await q(conn("WTS_DB_URL", { docker }), "SELECT CURRENT_USER(), COALESCE(@wts_pwned, 'none'), @@SESSION.character_set_client;")).trim();
      assert.equal(out, "wts_app@%\tnone\tutf8mb4", docker ? "docker" : "host");
    }
    const c = conn("WTS_DB_URL");
    const plain: ToolCall = { argv: ["mysql", "--batch", "--skip-column-names", `--user=${c.info.user}`, "-e", "SELECT CURRENT_USER(), COALESCE(@wts_pwned, 'none')"] };
    let got: string;
    try {
      got = (await tools.run(plain, 60)).trim();
    } catch (e) {
      got = `error: ${(e as Error).message}`;
    }
    assert.notEqual(got, "wts_app@%\tnone", `a plain call is steered by them (${got})`);
  } finally {
    for (const k of ["HOME", "MYSQL_HOST", "MYSQL_PWD", "MYSQL_TCP_PORT"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("isolation, docker mode: the container's own MYSQL* variables are read (names only) and cleared", { skip }, () => {
  const t = dockerTarget(process.env.WTS_TEST_MY_CONTAINER!);
  assert.ok(t.unset.includes("MYSQL_ROOT_PASSWORD"), t.unset.join(","));
  assert.ok(t.unset.every((n) => /^(PG|MYSQL|LIBMYSQL_)/i.test(n)));
});

test("G1 probe, review M12: a source that does not exist is an error at create and no reason at drop; root is still refused there", { skip }, async () => {
  const gone = "wts_live_m12_gone";
  assert.equal(await mysql.exists(conn("WTS_CI_SUPERUSER"), gone), false);
  await assert.rejects(mysql.canDropSource(conn("WTS_DB_URL"), gone), /source database wts_live_m12_gone not found/);
  assert.equal(await mysql.canDropSource(conn("WTS_DB_URL"), gone, { missingSource: "pass" }), null);
  assert.match((await mysql.canDropSource(conn("WTS_CI_SUPERUSER"), gone, { missingSource: "pass" })) ?? "", /root has global privileges/);
  assert.equal(await mysql.canDropSource(conn("WTS_DB_URL"), "app", { missingSource: "pass" }), null);
  assert.notEqual(await mysql.canDropSource(conn("DEV_DB_URL"), "app", { missingSource: "pass" }), null, "the source owner is still refused");
});

test("G1 probe against real grants: wts_app passes; root, ALL on the source, a covering pattern and a role do not, and such users really can change the source", { skip }, async () => {
  assert.equal(await mysql.canDropSource(conn("WTS_DB_URL"), "app"), null);
  assert.equal(await mysql.canDropSource(conn("WTS_DB_URL", { docker: true }), "app"), null);
  assert.match((await mysql.canDropSource(conn("WTS_CI_SUPERUSER"), "app")) ?? "", /root has global privileges/);
  const pw = "Live-pw #1; $x =y";
  await su(
    [
      `CREATE USER 'wts_live_all'@'%' IDENTIFIED BY '${pw}'; GRANT SELECT ON app.* TO 'wts_live_all'@'%'; GRANT DROP ON app.* TO 'wts_live_all'@'%';`,
      `CREATE USER 'wts_live_pattern'@'%' IDENTIFIED BY '${pw}'; GRANT ALL ON \`a%\`.* TO 'wts_live_pattern'@'%';`,
      `CREATE ROLE 'wts_live_r'; GRANT SELECT ON app.* TO 'wts_live_r'; CREATE USER 'wts_live_role'@'%' IDENTIFIED BY '${pw}' DEFAULT ROLE 'wts_live_r';`,
      `CREATE USER 'wts_live_dyn'@'%' IDENTIFIED BY '${pw}'; GRANT SELECT ON app.* TO 'wts_live_dyn'@'%'; GRANT SYSTEM_VARIABLES_ADMIN ON *.* TO 'wts_live_dyn'@'%';`,
      `CREATE DATABASE ${ISO}; CREATE TABLE ${ISO}.t (x INT);`,
    ].join("\n"),
  );
  const as = (user: string, docker = false) => conn("WTS_DB_URL", { user, password: pw, docker });
  assert.match((await mysql.canDropSource(as("wts_live_all"), "app")) ?? "", /DROP on app/);
  assert.match((await mysql.canDropSource(as("wts_live_pattern"), "app")) ?? "", /on app \(schema a%\)/);
  assert.match((await mysql.canDropSource(as("wts_live_role", true), "app")) ?? "", /has a role/);
  // Dynamic privileges are in the user's own answer too, so deny by default covers them.
  assert.match((await mysql.canDropSource(as("wts_live_dyn"), "app")) ?? "", /global privileges \(SYSTEM_VARIABLES_ADMIN\)/);
  const own = parseProbe((await q(conn("WTS_DB_URL"), sql.probe("app"))).trim().split("\n").map((l) => l.split("\t")));
  assert.ok(own.grants.some((g) => g.level === "global" && g.privilege === "SHOW_ROUTINE"), "wts_app sees its own SHOW_ROUTINE");
  // The probe's inference holds on the server: the pattern really covers app.
  await q(as("wts_live_pattern"), "CREATE TABLE app.wts_live_pwn (x INT); DROP TABLE app.wts_live_pwn;");
  // The password went through the option file with # ; space $ = in it (host and docker).
  assert.equal((await q(as("wts_live_all", true), "SELECT CURRENT_USER();")).trim(), "wts_live_all@%");
});

test("password delivery: a wrong or missing password is refused and not printed, host and docker mode", { skip }, async () => {
  for (const docker of [false, true]) {
    const wrong = `wrong-${Date.now()}-pw`;
    for (const password of [wrong, null]) {
      await assert.rejects(q(conn("WTS_DB_URL", { docker, password }), "SELECT 1;"), (e: Error) => {
        assert.match(e.message, /Access denied for user 'wts_app'/);
        assert.ok(!e.message.includes(wrong));
        return true;
      });
    }
  }
});

// Review B1: bodies that hide client commands behind DEFINER text. The trigger and event are made by
// wts_app itself (it holds TRIGGER and EVENT on the source); the routines and view by the source's
// owner. On 7498f2d the trigger's `\!` ran as root inside the DB container during the next create.
const B1_FILES = ["/tmp/wts-b1-trigger", "/tmp/wts-b1-event", "/tmp/wts-b1-tee", "/tmp/wts-b1-tee2", "/tmp/wts-b1-proc", "/tmp/wts-b1-view"];
const B1_SOURCED = "/tmp/wts-b1.sql";
const GADGET = "@a = 'DEFINER=`', @`@` = 1, @`x` = '";
const B1_AS_WTS_APP = [
  `CREATE TRIGGER app.wts_b1_t BEFORE INSERT ON app.items FOR EACH ROW SET ${GADGET}\n\\! touch /tmp/wts-b1-trigger\n';`,
  `CREATE EVENT app.wts_b1_e ON SCHEDULE EVERY 1 DAY DISABLE DO SET ${GADGET}\nsystem touch /tmp/wts-b1-event\n';`,
].join("\n");
const B1_AS_OWNER = [
  "DELIMITER ;;",
  `CREATE PROCEDURE app.wts_b1_p() BEGIN SET ${GADGET}\ntee /tmp/wts-b1-tee\n\\T /tmp/wts-b1-tee2\n'; /* *DEFINER=\`a\`@\`b\`/\n\\. ${B1_SOURCED}\n\\! touch /tmp/wts-b1-proc\n*/ SELECT 1; END;;`,
  `CREATE FUNCTION app.wts_b1_f() RETURNS INT DETERMINISTIC BEGIN SET ${GADGET}\nsource ${B1_SOURCED}\n'; RETURN 1; END;;`,
  "DELIMITER ;",
  "CREATE VIEW app.wts_b1_v AS SELECT 'DEFINER=`' AS `@`, 1 AS `x`, '\\! touch /tmp/wts-b1-view' AS `y`;",
].join("\n");
const B1_DROP = "DROP TRIGGER IF EXISTS app.wts_b1_t; DROP EVENT IF EXISTS app.wts_b1_e; DROP PROCEDURE IF EXISTS app.wts_b1_p; DROP FUNCTION IF EXISTS app.wts_b1_f; DROP VIEW IF EXISTS app.wts_b1_v; DROP DATABASE IF EXISTS app_wt_b1;";
/** Each hostile object's body and definer in `db`, as hex. */
const b1Bodies = (db: string) =>
  su(
    [
      `SELECT 'trigger', HEX(ACTION_STATEMENT), HEX(DEFINER) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '${db}' AND TRIGGER_NAME = 'wts_b1_t';`,
      `SELECT 'event', HEX(EVENT_DEFINITION), HEX(DEFINER) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = '${db}' AND EVENT_NAME = 'wts_b1_e';`,
      `SELECT 'routine', HEX(ROUTINE_DEFINITION), HEX(DEFINER) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = '${db}' AND ROUTINE_NAME LIKE 'wts\\_b1\\_%' ORDER BY ROUTINE_NAME;`,
      `SELECT 'view', HEX(VIEW_DEFINITION), HEX(DEFINER) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = '${db}' AND TABLE_NAME = 'wts_b1_v';`,
    ].join("\n"),
  ).then((out) => out.trim().split("\n").map((l) => l.replace(/\r$/, "").split("\t")));
const inContainer = (script: string) => execFileSync("docker", ["exec", process.env.WTS_TEST_MY_CONTAINER!, "sh", "-c", script], { encoding: "utf8" });

test("hostile bodies (review B1): client commands hidden in trigger, event, routine and view bodies and comments do not run in the create, host or docker mode; the bodies copy byte for byte", { skip }, async () => {
  const sourced = "CREATE TABLE wts_b1_sourced (i INT);\n";
  try {
    await su(B1_DROP);
    await q(conn("WTS_DB_URL"), B1_AS_WTS_APP);
    await su(B1_AS_OWNER);
    const source = await b1Bodies("app");
    assert.deepEqual(source.map((r) => r[0]), ["trigger", "event", "routine", "routine", "view"], "the hostile objects exist on the source");
    // What `source` and `\.` would read, on the host and in the container.
    fs.writeFileSync(B1_SOURCED, sourced);
    inContainer(`printf '%s' '${sourced}' > ${B1_SOURCED}; rm -f ${B1_FILES.join(" ")}`);
    for (const f of B1_FILES) fs.rmSync(f, { force: true });
    for (const docker of [false, true]) {
      const mode = docker ? "docker" : "host";
      const c = conn("WTS_DB_URL", { docker });
      await mysql.createDatabase(c, "app_wt_b1");
      await mysql.writeMarker(c, "app_wt_b1", formatMarker({ wts: "s1", worktree: "b1", database: "app_wt_b1", source: "app", created: "t" }));
      let failure: Error | undefined;
      try {
        await mysql.snapshot(c, "app", "app_wt_b1", 300, () => {});
      } catch (e) {
        failure = e as Error;
      }
      // First what ran (on 7498f2d the trigger's \! ran, then the restore failed on line 50).
      assert.deepEqual(B1_FILES.filter((f) => fs.existsSync(f)), [], `${mode}: no client command ran on the host`);
      assert.equal(inContainer(`for f in ${B1_FILES.join(" ")}; do [ -e "$f" ] && echo "$f"; done; true`).trim(), "", `${mode}: no client command ran in the container`);
      assert.equal((await su("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_NAME = 'wts_b1_sourced';")).trim(), "0", `${mode}: no file was sourced`);
      assert.equal(failure, undefined, `${mode}: ${failure?.message}`);
      const copy = await b1Bodies("app_wt_b1");
      assert.deepEqual(copy.map((r) => r.slice(0, 2)), source.map((r) => r.slice(0, 2)), `${mode}: every body byte for byte`);
      assert.deepEqual(copy.map((r) => Buffer.from(r[2], "hex").toString()), copy.map(() => "wts_app@%"), `${mode}: the copy's objects are wts_app's`);
      await mysql.dropDatabase(c, "app_wt_b1", { force: false });
    }
  } finally {
    await su(B1_DROP);
    fs.rmSync(B1_SOURCED, { force: true });
    inContainer(`rm -f ${B1_SOURCED} ${B1_FILES.join(" ")}`);
  }
});
