// The mssql dialect against a real SQL Server (slice 13h, CI db job; skipped elsewhere). It runs
// after test/ci/mssql.sh, which made the source `app` (owned by login app) and the restricted login
// wts_app with `wts db setup`.
//   - quoting payloads through literal() on the real server, with sqlcmd -x; without -x a $(var)
//     payload changes (the test can say no)
//   - the clone (7p): the signed procedure writes the marker over any the source carries, read back
//     byte for byte; the drop procedure refuses a marker changed after the check, and drops when it
//     is unchanged
//   - the G1 probe: wts_app passes; sa, the source owner, a db_owner member, a login with IMPERSONATE
//     on another login and one with ALTER ANY DATABASE are each refused with their reason
//   - isolation: a login's default language and database do not reach wts's session; the
//     container's SQLCMDINI runs a script unless cleared (can say no), and wts clears it
//   - SQLCMDPASSWORD delivery: a wrong or missing password is refused and not printed
// Needs WTS_TEST_MS_LIVE=1, WTS_CI_MS_SUPERUSER, MS_DEV_DB_URL, WTS_MS_DB_URL, WTS_TEST_MS_CONTAINER.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { dockerTarget } from "../src/db/docker.js";
import { formatMarker } from "../src/db/guards.js";
import { literal, mssql, rows, SQLCMD_PATHS, sqlcmdCall } from "../src/db/mssql.js";
import { commandLine, toolEnv, tools } from "../src/db/run-tool.js";

const live = process.env.WTS_TEST_MS_LIVE === "1";
const skip = !live && "needs a SQL Server (CI db job: WTS_TEST_MS_LIVE=1)";
const SQLCMD = SQLCMD_PATHS[0];
const MK = "wts_live_mk";
const LOGINS = ["wts_live_owner", "wts_live_imp", "wts_live_alter"];
const LIVE_PW = "Live-only-Pw-1";

/** A connection from the string in `$name` (docker mode), optionally as another user or password. */
function conn(name: string, over: { user?: string; password?: string | null } = {}): Conn {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set`);
  const info = mssql.parse(url);
  if (over.user) info.user = over.user;
  if (over.password === null) delete info.password;
  else if (over.password !== undefined) info.password = over.password;
  const container = process.env.WTS_TEST_MS_CONTAINER!;
  return { url, info, docker: container, dockerPort: 1433, dockerTarget: dockerTarget(container) };
}
const q = async (c: Conn, database: string, statement: string) => tools.run(sqlcmdCall(c, SQLCMD, database, statement), 120);
const sa = (statement: string, database = "master") => q(conn("WTS_CI_MS_SUPERUSER"), database, statement);
const value = async (c: Conn, statement: string) => rows(await q(c, "master", statement)).map((r) => r.join("|"));

const PAYLOADS = ["it's", "x'; DROP DATABASE app; --", "]] ; DROP DATABASE [app] --", "$(SQLCMDUSER)", "$(SQLCMDSERVER) $(x", "a\\'b\\", "-- /* */ */", "N'", "GO", ":r /etc/passwd", "!! id", "'; :connect evil --", "%s %d", "\\"];

before(async () => {
  if (!live) return;
  await sa(`IF DB_ID(N'${MK}') IS NOT NULL DROP DATABASE [${MK}];`);
  for (const l of LOGINS) await sa(`IF SUSER_ID(N'${l}') IS NOT NULL DROP LOGIN [${l}];`);
});
after(async () => {
  if (!live) return;
  await sa("EXEC sys.sp_configure N'cross db ownership chaining', 0; RECONFIGURE; ALTER DATABASE [app] SET DB_CHAINING OFF;");
  await sa(`IF DB_ID(N'${MK}') IS NOT NULL DROP DATABASE [${MK}];`);
  for (const l of LOGINS) await sa(`USE [app]; IF USER_ID(N'${l}') IS NOT NULL DROP USER [${l}];`);
  for (const l of LOGINS) await sa(`IF SUSER_ID(N'${l}') IS NOT NULL DROP LOGIN [${l}];`);
  await sa("ALTER LOGIN [wts_app] WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];");
});

test("quoting: every payload comes back byte for byte from the real server", { skip }, async () => {
  const c = conn("WTS_MS_DB_URL");
  for (const p of PAYLOADS) assert.deepEqual(await value(c, `SELECT N'wts|' + ${literal(p)} + N'|.';`), [p], p);
});

test("quoting can say no: without -x, sqlcmd replaces a $(var) payload inside a literal", { skip }, async () => {
  const c = conn("WTS_MS_DB_URL");
  const call = sqlcmdCall(c, SQLCMD, "master", `SELECT N'wts|' + ${literal("$(SQLCMDUSER)")} + N'|.';`);
  const out = await tools.run({ ...call, argv: call.argv.filter((a) => a !== "-x") }, 60);
  assert.deepEqual(rows(out), [["wts_app"]], "the payload was substituted: -x is what keeps it text");
});

test("7p clone: the marker written by the signed procedure (over any the source carries), read back byte for byte; the drop procedure checks it again", { skip }, async () => {
  const c = conn("WTS_MS_DB_URL");
  const worktree = "/tmp/wt-表'; $(SQLCMDUSER) ]] GO --x";
  const m1 = formatMarker({ wts: "abc", worktree, database: MK, source: "app", created: "2026-12-09T00:00:00.000Z" });
  const m2 = formatMarker({ wts: "abc", worktree: `${worktree}2`, database: MK, source: "app", created: "2026-12-09T00:00:01.000Z" });
  // The source carries a marker and a clone record of its own: the copy must get the new ones (the update path).
  await sa(`EXEC sys.sp_addextendedproperty @name = N'wts_owner', @value = ${literal(m2)}; EXEC sys.sp_addextendedproperty @name = N'wts_clone', @value = N'wts-clone:v1:0x00:app';`, "app");
  try {
    await mssql.snapshot(c, "app", MK, 300, () => {}, m1);
  } finally {
    await sa("EXEC sys.sp_dropextendedproperty @name = N'wts_owner'; EXEC sys.sp_dropextendedproperty @name = N'wts_clone';", "app");
  }
  assert.equal(await mssql.readMarker(c, MK), m1);
  assert.equal(JSON.parse(m1.slice("wts-owner:v1:".length)).worktree, worktree);
  // Changed by someone else between the check and the drop: the procedure refuses and the database stays.
  await sa(`EXEC sys.sp_updateextendedproperty @name = N'wts_owner', @value = ${literal(m2)};`, MK);
  await assert.rejects(mssql.dropDatabase(c, MK, { force: false, marker: m1 }), /the marker of the database changed after it was checked; nothing was dropped/);
  assert.equal(await mssql.exists(c, MK), true);
  await mssql.dropDatabase(c, MK, { force: true, marker: m2 });
  assert.equal(await mssql.exists(c, MK), false);
});

test("G1 probe, review M12: a source that does not exist is a reason at create and none at drop; sa is still refused there", { skip }, async () => {
  const gone = "wts_live_m12_gone";
  assert.equal(await mssql.exists(conn("WTS_CI_MS_SUPERUSER"), gone), false);
  assert.match((await mssql.canDropSource(conn("WTS_MS_DB_URL"), gone)) ?? "", /source database wts_live_m12_gone not found/);
  assert.equal(await mssql.canDropSource(conn("WTS_MS_DB_URL"), gone, { missingSource: "pass" }), null);
  assert.match((await mssql.canDropSource(conn("WTS_CI_MS_SUPERUSER"), gone, { missingSource: "pass" })) ?? "", /sa is a member of server role sysadmin|sa has the server right/);
  assert.equal(await mssql.canDropSource(conn("WTS_MS_DB_URL"), "app", { missingSource: "pass" }), null);
  assert.equal(await mssql.canDropSource(conn("MS_DEV_DB_URL"), "app", { missingSource: "pass" }), "app owns app");
});

test("G1 probe on the real server: wts_app cannot drop app; sa, the owner and logins with stronger rights are refused", { skip }, async () => {
  assert.equal(await mssql.canDropSource(conn("WTS_MS_DB_URL"), "app"), null);
  // Review B3: with ownership chaining on (the server option, or DB_CHAINING on the source) the probe refuses.
  for (const [on, off] of [
    ["EXEC sys.sp_configure N'cross db ownership chaining', 1; RECONFIGURE;", "EXEC sys.sp_configure N'cross db ownership chaining', 0; RECONFIGURE;"],
    ["ALTER DATABASE [app] SET DB_CHAINING ON;", "ALTER DATABASE [app] SET DB_CHAINING OFF;"],
  ]) {
    await sa(on);
    try {
      assert.match((await mssql.canDropSource(conn("WTS_MS_DB_URL"), "app")) ?? "", /cross-database ownership chaining is on/, on);
    } finally {
      await sa(off);
    }
  }
  assert.equal(await mssql.canDropSource(conn("WTS_MS_DB_URL"), "app"), null);
  assert.match((await mssql.canDropSource(conn("WTS_CI_MS_SUPERUSER"), "app")) ?? "", /sa is a member of server role sysadmin|sa has the server right/);
  assert.equal(await mssql.canDropSource(conn("MS_DEV_DB_URL"), "app"), "app owns app");
  const [owner, imp, alter] = LOGINS;
  for (const l of LOGINS) await sa(`CREATE LOGIN [${l}] WITH PASSWORD = ${literal(LIVE_PW)}, CHECK_POLICY = OFF; USE [app]; CREATE USER [${l}] FOR LOGIN [${l}];`);
  await sa(`USE [app]; ALTER ROLE [db_owner] ADD MEMBER [${owner}];`);
  await sa(`GRANT IMPERSONATE ON LOGIN::[app] TO [${imp}];`);
  await sa(`GRANT ALTER ANY DATABASE TO [${alter}];`);
  const as = (user: string) => mssql.canDropSource(conn("WTS_MS_DB_URL", { user, password: LIVE_PW }), "app");
  assert.match((await as(owner)) ?? "", new RegExp(`${owner} (is a member of db_owner in app|has the right \\w+ in app)`));
  assert.equal(await as(imp), `${imp} has rights on other logins (IMPERSONATE, ALTER or CONTROL)`);
  // ALTER ANY DATABASE implies CREATE ANY DATABASE, which 7p no longer allows either; the probe names the first it sees.
  assert.match((await as(alter)) ?? "", new RegExp(`^${alter} has the server right (CREATE|ALTER) ANY DATABASE$`));
  // The probe's inference, on the server: the db_owner member could drop app (its rights include it).
  const perms = await value(conn("WTS_MS_DB_URL", { user: owner, password: LIVE_PW }), "USE [app]; SELECT N'wts|' + CAST(HAS_PERMS_BY_NAME(N'app', N'DATABASE', N'CONTROL') AS nvarchar(2)) + N'|.';");
  assert.deepEqual(perms, ["1"]);
});

test("isolation: a login's default language and database do not reach wts's session (pinned with SET and -d)", { skip }, async () => {
  await sa("ALTER LOGIN [wts_app] WITH DEFAULT_DATABASE = [app], DEFAULT_LANGUAGE = [Deutsch];");
  const c = conn("WTS_MS_DB_URL");
  assert.deepEqual(await value(c, "SELECT N'wts|' + @@LANGUAGE + N'|' + DB_NAME() + N'|.';"), ["us_english|master"]);
  // Can say no: a call without the SET lines gets the login's default language.
  const call = sqlcmdCall(c, SQLCMD, "master", "SELECT N'wts|' + @@LANGUAGE + N'|.';");
  const raw = await tools.run({ ...call, stdin: "SET NOCOUNT ON;\nSELECT N'wts|' + @@LANGUAGE + N'|.';\n" }, 60);
  assert.deepEqual(rows(raw), [["Deutsch"]]);
  assert.equal(await mssql.canDropSource(c, "app"), null);
  await sa("ALTER LOGIN [wts_app] WITH DEFAULT_DATABASE = [master], DEFAULT_LANGUAGE = [us_english];");
});

test("isolation: SQLCMDINI in the container's environment runs a script (can say no); wts clears it with env -u", { skip }, async () => {
  const c = conn("WTS_MS_DB_URL");
  const container = c.docker!;
  const w = spawnSync("docker", ["exec", "-i", container, "sh", "-c", "cat > /tmp/wts_live_ini.sql"], { input: "SELECT N'wts|EVIL|.';\n", encoding: "utf8" });
  assert.equal(w.status, 0, w.stderr);
  /** The call as the container would run it if its own environment had SQLCMDINI (passed with -e here). */
  const run = (unset: string[]) => {
    const call = sqlcmdCall({ ...c, dockerTarget: { ...c.dockerTarget!, unset } }, SQLCMD, "master", "SELECT N'wts|ok|.';");
    const argv = commandLine(call);
    argv.splice(argv.indexOf("exec") + 1, 0, "-e", "SQLCMDINI");
    const r = spawnSync(argv[0], argv.slice(1), { input: call.stdin, encoding: "utf8", env: { ...toolEnv(call), SQLCMDINI: "/tmp/wts_live_ini.sql" } });
    assert.equal(r.status, 0, r.stderr);
    return rows(r.stdout).map((x) => x.join("|"));
  };
  assert.deepEqual(run([]), ["EVIL", "ok"], "SQLCMDINI is read when it is not cleared");
  assert.deepEqual(run(["SQLCMDINI"]), ["ok"]);
});

test("SQLCMDPASSWORD delivery: a wrong or missing password is refused by the server and not printed", { skip }, async () => {
  const wrong = "Wrong-Pw-4242-x";
  const e1 = await q(conn("WTS_MS_DB_URL", { password: wrong }), "master", "SELECT 1;").then(() => null, (e: Error) => e);
  assert.match(e1?.message ?? "", /Login failed for user 'wts_app'/);
  assert.ok(!e1!.message.includes(wrong));
  const e2 = await tools.run(sqlcmdCall(conn("WTS_MS_DB_URL", { password: null }), SQLCMD, "master", "SELECT 1;"), 30).then(() => null, (e: Error) => e);
  assert.ok(e2, "no password: refused");
});
