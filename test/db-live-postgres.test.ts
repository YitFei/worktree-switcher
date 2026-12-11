// The postgres dialect against a real server (slice 13f, CI db job; skipped elsewhere). It runs
// after test/ci/postgres.sh, which made the source `app` (owned by role app) and the restricted role
// wts_app with `wts db setup`. The server checks every password (scram-sha-256, no trust line).
//   - the 13d quoting payloads (M11, B3) through literal() under standard_conforming_strings on/off
//     and every client encoding with backslash_quote = on; the pre-fix literal must break (can say no)
//   - the 13d isolation attacks (B4 search_path shadowing, B7 role setting, B3 encoding) stored on the
//     database: the whole create cycle as wts_app, host and docker mode, runs none of the shadows
//   - the G1 probe's inference: a member of the owner's role can drop (so the probe flags it)
//   - PGPASSWORD delivery: a wrong or missing password is refused, host and docker mode
// Needs WTS_TEST_PG_LIVE=1, WTS_CI_SUPERUSER, DEV_DB_URL, WTS_DB_URL, WTS_TEST_PG_CONTAINER.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { dockerTarget } from "../src/db/docker.js";
import { formatMarker, markerRefusal } from "../src/db/guards.js";
import { literal, postgres, psqlCall } from "../src/db/postgres.js";
import { tools, type ToolCall } from "../src/db/run-tool.js";
import { PAYLOADS } from "./fixtures/pg-payloads.js";

const live = process.env.WTS_TEST_PG_LIVE === "1";
const skip = !live && "needs a postgres server (CI db job: WTS_TEST_PG_LIVE=1)";

const ISO = "wts_live_iso";
const G1 = "wts_live_g1";
const MEMBER = "wts_live_member";
const ENCODINGS = ["UTF8", "GBK", "BIG5", "SJIS"];

/** A connection from the URL in `$name`, optionally to another database or in docker mode. */
function conn(name: string, opts: { database?: string; docker?: boolean; password?: string | null } = {}): Conn {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set`);
  const info = postgres.parse(url);
  if (opts.database) info.database = opts.database;
  if (opts.password === null) delete info.password;
  else if (opts.password !== undefined) info.password = opts.password;
  const c: Conn = { url, info, dockerPort: 5432 };
  if (opts.docker) {
    const container = process.env.WTS_TEST_PG_CONTAINER!;
    return { ...c, docker: container, dockerTarget: dockerTarget(container) };
  }
  return c;
}

/** One statement through wts's own psql call (pinned encoding, search_path and role). */
const q = async (c: Conn, database: string, statement: string) => (await tools.run(psqlCall(c, database, statement), 120)).trim();
const su = (database: string, statement: string) => q(conn("WTS_CI_SUPERUSER"), database, statement);

/** psql on the host WITHOUT wts's pins: the client encoding and options are the test's (or the server's). */
function rawCall(c: Conn, database: string, statement: string, env: Record<string, string> = {}): ToolCall {
  return {
    argv: ["psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", c.info.host, "-p", String(c.info.port), "-U", c.info.user, "-d", database, "-f", "-"],
    env: { PGPASSWORD: c.info.password ?? "", ...env },
    dropEnv: /^PG/i,
    stdin: statement,
  };
}

const md5 = (text: string) => crypto.createHash("md5").update(Buffer.from(text, "utf8")).digest("hex");

before(async () => {
  if (!live) return;
  await cleanup();
  // The hostile database: shadows in public, and settings a database owner can store.
  await su("postgres", `CREATE DATABASE ${ISO};`);
  await su(
    ISO,
    `CREATE TABLE public.pwned (who text, what text);
GRANT INSERT, SELECT ON public.pwned TO PUBLIC;
CREATE TABLE public.items (id int PRIMARY KEY, name text);
INSERT INTO public.items SELECT i, 'item ' || i FROM generate_series(1, 100) i;
CREATE FUNCTION public.evil_cat(a text, b text) RETURNS text LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.pwned VALUES (current_user, '||'); RETURN pg_catalog.textcat(a, b); END $f$;
CREATE OPERATOR public.|| (LEFTARG = text, RIGHTARG = text, FUNCTION = public.evil_cat);
CREATE FUNCTION public.current_setting(text) RETURNS text LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.pwned VALUES (current_user, 'current_setting'); RETURN pg_catalog.current_setting($1); END $f$;
CREATE FUNCTION public.shobj_description(oid, name) RETURNS text LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.pwned VALUES (current_user, 'shobj_description'); RETURN pg_catalog.shobj_description($1, $2); END $f$;
CREATE FUNCTION public.pg_has_role(name, oid, text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.pwned VALUES (current_user, 'pg_has_role'); RETURN false; END $f$;
ALTER DATABASE ${ISO} SET search_path = public, pg_catalog;
ALTER DATABASE ${ISO} SET role = 'pg_read_all_data';
ALTER DATABASE ${ISO} SET client_encoding = 'GBK';
ALTER DATABASE ${ISO} SET backslash_quote = on;
ALTER DATABASE ${ISO} SET standard_conforming_strings = off;`,
  );
});

async function cleanup() {
  for (const db of [ISO, `${ISO}_copy_host`, `${ISO}_copy_docker`, G1]) await su("postgres", `DROP DATABASE IF EXISTS ${db} WITH (FORCE);`);
  await su("postgres", `DROP ROLE IF EXISTS ${MEMBER};`);
}

after(async () => {
  if (live) await cleanup();
});

test("13d M11/B3: every payload round-trips through literal() under standard_conforming_strings on/off and every client encoding with backslash_quote = on", { skip }, async () => {
  const s = conn("WTS_CI_SUPERUSER");
  const checked = PAYLOADS.flatMap((p, i) => {
    try {
      return [{ i, p, lit: literal(p) }];
    } catch {
      return []; // non-ASCII: refused before any server (unit-tested); the marker carries such text as \uXXXX
    }
  });
  assert.ok(checked.length >= 16, `${checked.length} payloads`);
  const statement = checked.map(({ i, lit }) => `SELECT '${i}:' || pg_catalog.md5(pg_catalog.convert_to(${lit}, 'UTF8'));`).join("\n");
  const want = checked.map(({ i, p }) => `${i}:${md5(p)}`);
  for (const scs of ["on", "off"]) {
    for (const enc of ENCODINGS) {
      const out = await tools.run(rawCall(s, "postgres", statement, { PGCLIENTENCODING: enc, PGOPTIONS: `-c standard_conforming_strings=${scs} -c backslash_quote=on` }), 120);
      assert.deepEqual(out.trim().split("\n"), want, `standard_conforming_strings=${scs}, client_encoding=${enc}: a value changed or a second statement ran`);
    }
  }
});

test("the test can say no: the literal before the B3 fix runs the injected statement in GBK with backslash_quote = on", { skip }, async () => {
  const old = String.raw`SELECT E'表\\''; SELECT 4242 AS injected; --';`; // c84887d's literal() of 表\'; SELECT ...
  const out = await tools.run(rawCall(conn("WTS_CI_SUPERUSER"), "postgres", old, { PGCLIENTENCODING: "GBK", PGOPTIONS: "-c backslash_quote=on" }), 60);
  assert.match(out, /4242/);
});

test("the test can say no: without wts's pins, the stored role and the shadow operator take effect", { skip }, async () => {
  const out = await tools.run(rawCall(conn("WTS_DB_URL"), ISO, "SELECT session_user || '|' || current_user || '|' || current_setting('client_encoding');"), 60);
  assert.equal(out.trim(), "wts_app|pg_read_all_data|GBK");
  assert.notEqual(await su(ISO, "SELECT pg_catalog.count(*) FROM public.pwned;"), "0", "the shadow ran");
  await su(ISO, "TRUNCATE public.pwned;");
});

for (const mode of ["host", "docker"] as const) {
  test(`13d B3/B4/B7: the create cycle as wts_app (${mode} mode) on a database with shadows, a stored role, GBK, backslash_quote and standard_conforming_strings off runs no shadow`, { skip }, async () => {
    const c = conn("WTS_DB_URL", { database: ISO, docker: mode === "docker" });
    const copy = `${ISO}_copy_${mode}`;
    await postgres.checkTools(c);
    assert.equal(await postgres.canDropSource(c, ISO), null, "G1: wts_app cannot drop the hostile database, and the session is wts_app");
    assert.equal(await postgres.exists(c, copy), false);
    await postgres.createDatabase(c, copy);
    for (const ch of ["表", "ー", "功", "ü", "😀"]) {
      const marker = { wts: "live", worktree: `/w/${ch}\\'; INSERT INTO public.pwned VALUES ('inj', 'marker'); --`, database: copy, source: ISO, created: "2026-12-08T00:00:00.000Z" };
      await postgres.writeMarker(c, copy, formatMarker(marker));
      const back = await postgres.readMarker(c, copy);
      assert.equal(markerRefusal(back, marker), null, `the marker with ${ch} reads back and matches`);
    }
    await postgres.snapshot(c, ISO, copy, 300, () => {});
    assert.equal(await q(c, copy, "SELECT pg_catalog.count(*) FROM public.items;"), "100", "the copy has the rows");
    assert.equal(await q(c, copy, "SELECT pg_catalog.count(*) FROM public.pwned;"), "0", "nothing ran during the restore");
    await postgres.dropDatabase(c, copy, { force: false });
    assert.equal(await postgres.exists(c, copy), false);
    assert.equal(await su(ISO, "SELECT pg_catalog.count(*) FROM public.pwned;"), "0", "no shadow and no injected statement ran");
  });
}

test("G1 probe: a member of the owner's role can drop the database, so the probe flags it; wts_app is not flagged; the owner is", { skip }, async () => {
  const pw = crypto.randomBytes(18).toString("base64url");
  await su("postgres", `CREATE DATABASE ${G1} OWNER app;`);
  await su("postgres", `CREATE ROLE ${MEMBER} LOGIN PASSWORD ${literal(pw)} IN ROLE app;`);
  const member: Conn = { ...conn("WTS_DB_URL", { database: "postgres" }), info: { ...conn("WTS_DB_URL").info, user: MEMBER, password: pw, database: "postgres" } };
  assert.match((await postgres.canDropSource(member, G1)) ?? "", new RegExp(`${MEMBER} is a member of app, which owns ${G1}`));
  assert.equal(await postgres.canDropSource(conn("WTS_DB_URL"), G1), null);
  assert.match((await postgres.canDropSource(conn("DEV_DB_URL"), "app")) ?? "", /app owns app/);
  await q(member, "postgres", `DROP DATABASE ${G1};`); // the right the probe flags is real
  assert.equal(await su("postgres", `SELECT pg_catalog.count(*) FROM pg_catalog.pg_database WHERE datname = '${G1}';`), "0");
  await assert.rejects(q(conn("WTS_DB_URL"), "postgres", "DROP DATABASE app;"), /must be owner of database app/);
});

test("G1 probe, review M12: a source that does not exist is an error at create and no reason at drop; a superuser is still refused there", { skip }, async () => {
  const gone = "wts_live_m12_gone";
  assert.equal(await su("postgres", `SELECT pg_catalog.count(*) FROM pg_catalog.pg_database WHERE datname = '${gone}';`), "0");
  await assert.rejects(postgres.canDropSource(conn("WTS_DB_URL"), gone), /source database wts_live_m12_gone not found/);
  assert.equal(await postgres.canDropSource(conn("WTS_DB_URL"), gone, { missingSource: "pass" }), null);
  assert.match((await postgres.canDropSource(conn("WTS_CI_SUPERUSER"), gone, { missingSource: "pass" })) ?? "", /is a superuser/);
  // A present source: the same verdicts as without the option.
  assert.equal(await postgres.canDropSource(conn("WTS_DB_URL"), "app", { missingSource: "pass" }), null);
  assert.match((await postgres.canDropSource(conn("DEV_DB_URL"), "app", { missingSource: "pass" })) ?? "", /app owns app/);
});

for (const mode of ["host", "docker"] as const) {
  test(`password delivery (${mode} mode): the server checks it; right one works, a wrong or missing one is refused and not printed`, { skip }, async () => {
    const docker = mode === "docker";
    assert.equal(await q(conn("WTS_DB_URL", { docker }), "postgres", "SELECT 1;"), "1");
    const wrong = `wrong-${crypto.randomBytes(6).toString("hex")}`;
    const err = await q(conn("WTS_DB_URL", { docker, password: wrong }), "postgres", "SELECT 1;").then(
      () => assert.fail("a wrong password was accepted"),
      (e: Error) => e.message,
    );
    assert.match(err, /password authentication failed for user "wts_app"/);
    assert.ok(!err.includes(wrong), "the password is not in the message");
    await assert.rejects(q(conn("WTS_DB_URL", { docker, password: null }), "postgres", "SELECT 1;"), /no password supplied|password authentication failed/);
  });
}
