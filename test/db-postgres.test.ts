// The postgres dialect without a server: statement builders, quoting, the G1 probe verdict, the
// connection-string parse and {db.url}, the tool argv (host and docker mode), and each method's
// use of the tool runner (stubbed). The real server run is in the 13d PR; CI runs it in 13f.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { DIALECTS, type Conn } from "../src/db/dialect.js";
import { clientMajor, ident, literal, postgres, probeVerdict, psqlCall, snapshotCalls, sql } from "../src/db/postgres.js";
import { commandLine, tools, type ToolCall, type ToolRunner } from "../src/db/run-tool.js";

const PW = "s3cr;et'@/pw";
const conn = (over: Partial<Conn> = {}): Conn => ({
  url: "postgresql://wts_app:x@localhost:5432/app",
  info: { host: "localhost", port: 5432, database: "app", user: "wts_app", password: PW },
  dockerPort: 5432,
  ...over,
});

const TARGET = { container: "dev-pg", endpoint: "npipe:////./pipe/docker_engine", engineId: "E1", containerId: "c".repeat(64), unset: [] };

let real: ToolRunner;
let calls: { call: ToolCall; timeoutSec: number }[];
let answers: (string | Error)[];
beforeEach(() => {
  real = { ...tools };
  calls = [];
  answers = [];
  tools.run = async (call, timeoutSec) => {
    calls.push({ call, timeoutSec });
    const a = answers.shift() ?? "";
    if (a instanceof Error) throw a;
    return a;
  };
  tools.pipe = async (from, to) => {
    calls.push({ call: from, timeoutSec: 0 }, { call: to, timeoutSec: 0 });
  };
});
afterEach(() => Object.assign(tools, real));

test("postgres is the registered dialect", () => {
  assert.equal(DIALECTS.postgres, postgres);
  assert.equal(postgres.maxNameLength, 63);
  assert.deepEqual(postgres.systemDatabases, ["postgres", "template0", "template1"]);
});

test("quoting (13d review M11): literals are E'...' with \\ and ' doubled; control characters and non-name identifiers are refused", () => {
  assert.equal(ident("app_feat.1$-x"), '"app_feat.1$-x"');
  for (const bad of ['a"b', "a\\b", "a b", "", "a;b"]) assert.throws(() => ident(bad), /not a database name wts accepts/, bad);
  assert.equal(literal(String.raw`it's C:\wt`), String.raw`E'it''s C:\\wt'`);
  // The reviewer's input: the backslash can no longer end the string early, whatever standard_conforming_strings is.
  assert.equal(literal(String.raw`x\'; SELECT 'INJECTED'; --`), String.raw`E'x\\''; SELECT ''INJECTED''; --'`);
  // Without quotes in the payload: d27e290 sent 'x\''; SELECT 4242 ..., which ran the SELECT with the setting off (PR #9 proof).
  assert.equal(literal(String.raw`x\'; SELECT 4242 AS injected; --`), String.raw`E'x\\''; SELECT 4242 AS injected; --'`);
  for (const bad of ["a\0b", "a\nb", "a\rb", "a\x1bb", "a\x7fb"]) assert.throws(() => literal(bad), /only printable ASCII/, JSON.stringify(bad));
});

test("statement builders: exact SQL for each step", () => {
  assert.equal(sql.exists("app_feat"), "SELECT 1 FROM pg_catalog.pg_database WHERE datname = E'app_feat';");
  assert.equal(sql.create("app_feat"), 'CREATE DATABASE "app_feat";');
  assert.equal(sql.comment("app_feat", 'wts-owner:v1:{"x":"o\'k"}'), 'COMMENT ON DATABASE "app_feat" IS E\'wts-owner:v1:{"x":"o\'\'k"}\';');
  assert.equal(sql.drop("app_feat", false), 'DROP DATABASE "app_feat";');
  assert.equal(sql.drop("app_feat", true), 'DROP DATABASE "app_feat" WITH (FORCE);');
  assert.match(sql.readComment("app_feat"), /shobj_description\(oid, 'pg_database'\).*WHERE datname = E'app_feat';$/);
  assert.match(sql.probe("app"), /rolsuper.*coalesce\(pg_catalog\.pg_has_role\(current_user, d\.datdba, 'MEMBER'\)::pg_catalog\.text, 'gone'\).*rolcreaterole.*FROM pg_catalog\.pg_roles r LEFT JOIN pg_catalog\.pg_database d ON d\.datname = E'app' WHERE r\.rolname = current_user;$/);
  // The dialect never alters, revokes or changes an owner; it drops only through sql.drop.
  for (const s of [sql.exists("x"), sql.create("x"), sql.comment("x", "m"), sql.readComment("x"), sql.probe("x"), sql.serverVersion()]) {
    assert.doesNotMatch(s, /\b(DROP|ALTER|REVOKE|OWNER)\b/i, s);
  }
});

test("G1 probe verdict: superuser, owner, member of the owner, CREATEROLE before 16 can drop; others cannot", () => {
  assert.equal(probeVerdict("wts_app|wts_app|true|true|false|postgres|160004", "wts_app", "app"), "wts_app is a superuser");
  assert.equal(probeVerdict("wts_app|wts_app|false|true|false|wts_app|160004", "wts_app", "app"), "wts_app owns app");
  assert.equal(probeVerdict("wts_app|wts_app|false|true|false|app_owner|160004", "wts_app", "app"), "wts_app is a member of app_owner, which owns app");
  assert.equal(probeVerdict("wts_app|wts_app|false|false|true|app_owner|150008", "wts_app", "app"), "wts_app has CREATEROLE, and before postgres 16 that lets it join app_owner, which owns app");
  assert.equal(probeVerdict("wts_app|wts_app|false|false|true|app_owner|160004", "wts_app", "app"), null);
  assert.equal(probeVerdict("wts_app|wts_app|false|false|false|app_owner|170000\n", "wts_app", "app"), null);
  assert.throws(() => probeVerdict("", "wts_app", "app"), /source database app not found/);
});

test("G1 probe verdict, review M12: a source that does not exist is an error at create, and at drop only the role checks run", () => {
  const gone = (sup: string, createrole: string, version: string) => `wts_app|wts_app|${sup}|gone|${createrole}||${version}`;
  assert.throws(() => probeVerdict(gone("false", "false", "160004"), "wts_app", "app"), /source database app not found/, "create and setup: unchanged");
  assert.throws(() => probeVerdict(gone("false", "false", "160004"), "wts_app", "app", { missingSource: "error" }), /source database app not found/);
  assert.equal(probeVerdict(gone("false", "false", "160004"), "wts_app", "app", { missingSource: "pass" }), null);
  assert.equal(probeVerdict(gone("true", "false", "160004"), "wts_app", "app", { missingSource: "pass" }), "wts_app is a superuser");
  assert.match(probeVerdict(gone("false", "true", "150008"), "wts_app", "app", { missingSource: "pass" }) ?? "", /CREATEROLE, and before postgres 16/);
  assert.match(probeVerdict("app|wts_app|false|gone|false||160004", "wts_app", "app", { missingSource: "pass" }) ?? "", /session runs as wts_app \(logged in as app\)/);
  // "gone" only with an empty owner, and only in the member column: any other shape is unreadable.
  for (const row of ["wts_app|wts_app|false|gone|false|app|160004", "wts_app|wts_app|false|maybe|false||160004", "wts_app|wts_app|gone|false|false||160004"]) {
    assert.match(probeVerdict(row, "wts_app", "app", { missingSource: "pass" }) ?? "", /answer wts cannot read/, row);
  }
  // A present source is judged as before, whatever the option.
  assert.equal(probeVerdict("wts_app|wts_app|false|true|false|app_owner|160004", "wts_app", "app", { missingSource: "pass" }), "wts_app is a member of app_owner, which owns app");
});

test("parse: URI and Key=Value, every field; an unreadable string is refused without showing it", () => {
  assert.deepEqual(postgres.parse("postgresql://wts_app:p%40ss%2Fw@127.0.0.1:5439/app_src?sslmode=disable"), { host: "127.0.0.1", port: 5439, database: "app_src", user: "wts_app", password: "p@ss/w" });
  assert.deepEqual(postgres.parse("postgres://u@localhost/app"), { host: "localhost", port: 5432, database: "app", user: "u" });
  assert.deepEqual(postgres.parse("Host=localhost;Port=5433;Database=app;Username=u;Password='a;b''c'"), { host: "localhost", port: 5433, database: "app", user: "u", password: "a;b'c" });
  for (const bad of ["postgresql://u:pa/ss@localhost/app", "Host=localhost;Database=app;Password=x;Password=y;Username=u", "host=localhost dbname=app user=u password=topsecret", "Host=localhost;Database=app;Password=topsecret"]) {
    assert.throws(() => postgres.parse(bad), (e: Error) => !e.message.includes("topsecret") && !e.message.includes("pa/ss"), bad);
  }
});

test("withDatabase ({db.url}): only the database changes, in the string's own format", () => {
  assert.equal(postgres.withDatabase("postgresql://wts_app:p%40ss@localhost:5432/app?sslmode=disable", "app_feat"), "postgresql://wts_app:p%40ss@localhost:5432/app_feat?sslmode=disable");
  assert.equal(postgres.withDatabase("postgresql://u:p@localhost:5432", "app_feat"), "postgresql://u:p@localhost:5432/app_feat");
  assert.equal(postgres.withDatabase("postgresql://u:p@localhost?sslmode=disable", "app_feat"), "postgresql://u:p@localhost/app_feat?sslmode=disable");
  assert.equal(postgres.withDatabase("Host=localhost;Database=app;Username=u;Password=\"x;Database=evil\"", "app_feat"), 'Host=localhost;Database=app_feat;Username=u;Password="x;Database=evil"');
  assert.equal(postgres.withDatabase("Host=localhost;Username=u;Password=p", "app_feat"), "Host=localhost;Username=u;Password=p;Database=app_feat");
});

test("tool argv: host mode connects to the server, docker mode to 127.0.0.1:dockerPort inside it; the password only in PGPASSWORD", () => {
  const h = psqlCall(conn(), "app", "SELECT 1;");
  assert.deepEqual(h.argv, ["psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", "localhost", "-p", "5432", "-U", "wts_app", "-d", "app", "-f", "-"]);
  assert.deepEqual(h.env, { PGCLIENTENCODING: "UTF8", PGOPTIONS: "-c search_path=pg_catalog -c role=none", PGPASSWORD: PW });
  assert.equal(h.stdin, "SELECT 1;");
  assert.deepEqual(commandLine(h), h.argv);

  const d = psqlCall(conn({ docker: "dev-pg", dockerPort: 5432, dockerTarget: TARGET, info: { ...conn().info, port: 15432 } }), "app", "SELECT 1;");
  assert.deepEqual(commandLine(d).slice(0, 13), ["docker", "-H", "npipe:////./pipe/docker_engine", "exec", "-i", "-e", "PGCLIENTENCODING", "-e", "PGOPTIONS", "-e", "PGPASSWORD", "dev-pg", "psql"]);
  assert.deepEqual(d.argv.slice(7, 11), ["-h", "127.0.0.1", "-p", "5432"]);

  const { dump, restore } = snapshotCalls(conn(), "app", "app_feat");
  assert.deepEqual(dump.argv, ["pg_dump", "-Fc", "--no-owner", "--no-privileges", "--lock-wait-timeout=30000", "-h", "localhost", "-p", "5432", "-U", "wts_app", "-d", "app"]);
  assert.deepEqual(restore.argv, ["pg_restore", "--no-owner", "--no-privileges", "--single-transaction", "--exit-on-error", "-h", "localhost", "-p", "5432", "-U", "wts_app", "-d", "app_feat"]);
  for (const c of [h, d, dump, restore]) assert.ok(!commandLine(c).some((a) => a.includes(PW)), commandLine(c).join(" "));
});

test("methods: each sends its statement on stdin; exists and readMarker read psql's output", async () => {
  answers = ["1\n", "", "", "wts-owner:v1:{\"a\":\"b|c\"}|false\n", "|true\n", "", ""];
  assert.equal(await postgres.exists(conn(), "app_feat"), true);
  assert.equal(await postgres.exists(conn(), "app_feat"), false);
  await postgres.createDatabase(conn(), "app_feat");
  assert.equal(await postgres.readMarker(conn(), "app_feat"), 'wts-owner:v1:{"a":"b|c"}');
  assert.equal(await postgres.readMarker(conn(), "app_feat"), null);
  assert.equal(await postgres.readMarker(conn(), "app_feat"), null); // no such database
  await postgres.dropDatabase(conn(), "app_feat", { force: true });
  assert.deepEqual(calls.map((c) => c.call.stdin), [sql.exists("app_feat"), sql.exists("app_feat"), sql.create("app_feat"), sql.readComment("app_feat"), sql.readComment("app_feat"), sql.readComment("app_feat"), sql.drop("app_feat", true)]);
  assert.ok(calls.every((c) => c.call.argv.includes("-d") && c.call.argv[c.call.argv.indexOf("-d") + 1] === "app"));
});

test("a statement about the admin string's own database connects to postgres instead (a database cannot drop itself)", async () => {
  await postgres.dropDatabase(conn({ info: { ...conn().info, database: "app_feat" } }), "app_feat", { force: false });
  assert.equal(calls[0].call.argv[calls[0].call.argv.indexOf("-d") + 1], "postgres");
});

test("canDropSource runs the probe as the admin role and returns its verdict", async () => {
  answers = ["wts_app|wts_app|false|true|false|app_owner|160004"];
  assert.equal(await postgres.canDropSource(conn(), "app"), "wts_app is a member of app_owner, which owns app");
  assert.equal(calls[0].call.stdin, sql.probe("app"));
  answers = ["wts_app|wts_app|false|false|false|app_owner|160004"];
  assert.equal(await postgres.canDropSource(conn(), "app"), null);
});

test("checkTools: missing tool names the fix; pg_dump older than the server is refused; matching versions pass", async () => {
  answers = [new Error("psql is not installed or not on PATH")];
  await assert.rejects(postgres.checkTools(conn()), /psql not found on PATH \(psql is not installed or not on PATH\)\. Install the PostgreSQL client tools, or set docker in wts.json/);
  answers = [new Error("docker exec failed")];
  await assert.rejects(postgres.checkTools(conn({ docker: "dev-pg", dockerTarget: TARGET })), /psql not found in container dev-pg .*Is container dev-pg running\?/);
  answers = ["psql (PostgreSQL) 16.4", "pg_dump (PostgreSQL) 16.4", "pg_restore (PostgreSQL) 16.4", "170002"];
  await assert.rejects(postgres.checkTools(conn()), { message: "pg_dump 16 cannot dump from server 17: install 17+ client tools or set docker" });
  answers = ["psql (PostgreSQL) 17.2", "pg_dump (PostgreSQL) 17.2", "pg_restore (PostgreSQL) 17.2", "160004"];
  await postgres.checkTools(conn());
  assert.equal(clientMajor("pg_dump (PostgreSQL) 18beta1"), 18);
});

test("snapshot pipes pg_dump of the source into pg_restore of the copy", async () => {
  const lines: string[] = [];
  await postgres.snapshot(conn(), "app", "app_feat", 900, (l) => lines.push(l));
  assert.deepEqual(calls.map((c) => c.call.argv[0]), ["pg_dump", "pg_restore"]);
  assert.deepEqual(lines, ["pg_dump app | pg_restore app_feat"]);
});
