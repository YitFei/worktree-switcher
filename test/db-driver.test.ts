// The database driver with a fake dialect (no real server): write-ahead phases, rollback, every
// guard (G1 probe answer, G2-G6), store id, redact(), prune --yes, the env:NAME resolver. Each
// refusal test asserts the exact reason, so removing the guard (another guard or none answers
// then) makes it fail. Real servers: slices 13d-13h.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { parseConfig } from "../src/config.js";
import type { CtxWithConfig } from "../src/context.js";
import { WtsError } from "../src/errors.js";
import { Store } from "../src/state.js";
import { readResourceMap, writeResourceMap, type ResourceRecord } from "../src/resources.js";
import { dropResources, ensureResources, prune, removeWorktree } from "../src/commands/resources.js";
import { DIALECTS, dockerSources, type Conn, type Dialect } from "../src/db/dialect.js";
import { envSources, resolveEnvRef } from "../src/db/env-ref.js";
import { formatMarker } from "../src/db/guards.js";
import { redact } from "../src/db/redact.js";

const PW_FROM = "from-Pa55word";
const PW_ADMIN = "admin-Pa55word";
const url = (user: string, pw: string, host: string, port: number, db: string) => `fake://${user}:${pw}@${host}:${port}/${db}`;
const FROM = url("app", PW_FROM, "localhost", 5432, "app");
const ADMIN = url("wts_app", PW_ADMIN, "localhost", 5432, "app");

/** An in-memory server. `calls` lists every call that would reach the server. */
class FakeServer {
  dbs = new Map<string, { marker: string | null }>([["app", { marker: null }], ["postgres", { marker: null }]]);
  calls: string[] = [];
  canDrop: string | null = null;
  fail: Partial<Record<"checkTools" | "exists" | "createDatabase" | "writeMarker" | "snapshot" | "dropDatabase", string>> = {};
  /** Every error message and log line carries the connection string (a tool that echoes it). */
  leaky = false;
  onSnapshot?: () => void;
}

function fakeDialect(s: FakeServer): Dialect {
  const call = (name: keyof FakeServer["fail"] | "canDropSource" | "readMarker", conn: Conn, detail = "") => {
    s.calls.push(`${name}${detail ? ` ${detail}` : ""}`);
    const msg = s.fail[name as keyof FakeServer["fail"]];
    if (msg) throw new Error(s.leaky ? `${msg} (connecting with ${conn.url}; password "${conn.info.password}" rejected)` : msg);
  };
  return {
    type: "postgres",
    maxNameLength: 63,
    systemDatabases: ["postgres", "template0", "template1"],
    localHosts: [],
    parse(u) {
      const m = /^fake:\/\/([^:]+):([^@]*)@([^:/]+):(\d+)\/(\w+)$/.exec(u);
      if (!m) throw new Error(`not a fake url: ${u}`);
      return { user: m[1], password: m[2], host: m[3], port: Number(m[4]), database: m[5] };
    },
    withDatabase: (u, db) => u.replace(/\/\w+$/, `/${db}`),
    async checkTools(conn) {
      call("checkTools", conn);
    },
    async canDropSource(conn, source) {
      call("canDropSource", conn, source);
      return s.canDrop;
    },
    async exists(conn, db) {
      call("exists", conn, db);
      return s.dbs.has(db);
    },
    async createDatabase(conn, db) {
      call("createDatabase", conn, db);
      s.dbs.set(db, { marker: null });
    },
    async writeMarker(conn, db, marker) {
      call("writeMarker", conn, db);
      s.dbs.get(db)!.marker = marker;
    },
    async readMarker(conn, db) {
      call("readMarker", conn, db);
      return s.dbs.get(db)?.marker ?? null;
    },
    async snapshot(conn, source, db, _t, log) {
      call("snapshot", conn, `${source}->${db}`);
      s.onSnapshot?.();
      log(s.leaky ? `pg_dump ${conn.url} | pg_restore` : "pg_dump | pg_restore");
    },
    async dropDatabase(conn, db) {
      call("dropDatabase", conn, db);
      s.dbs.delete(db);
    },
  };
}

const ENV_KEYS = ["WTS_T_FROM", "WTS_T_ADMIN", "DOCKER_HOST"];
let saved: Record<string, string | undefined> = {};
let server: FakeServer;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.WTS_T_FROM = FROM;
  process.env.WTS_T_ADMIN = ADMIN;
  delete process.env.DOCKER_HOST;
  envSources.userEnv = () => undefined;
  dockerSources.hostPorts = async () => [5432];
  server = new FakeServer();
  DIALECTS.postgres = fakeDialect(server);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete DIALECTS.postgres;
});

const DB = { type: "postgres", from: "env:WTS_T_FROM", admin: "env:WTS_T_ADMIN", name: "app_{worktree}" };

/** A repo store and two worktrees, feat-login and other-wt. */
function setup(db: object = DB, folders = ["feat-login", "other-wt"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wts-db-"));
  const [a, b] = folders.map((f) => path.join(root, f));
  for (const wt of [a, b]) fs.mkdirSync(wt);
  const store = new Store(path.join(root, "git-common"));
  const config = parseConfig(JSON.stringify({ resources: { db }, services: { api: { port: 47931, cmd: "x", env: { DATABASE_URL: "{db.url}", DB_NAME: "{db.name}" } } } }), "wts.json");
  const ctx = (current: string, worktrees = [a, b]): CtxWithConfig => ({ current, worktrees, store, config });
  return { root, a, b, store, ctx };
}

interface Run<T> {
  value?: T;
  error?: Error;
  out: string[];
  err: string[];
}
/** Run `fn` and keep what it printed and threw. */
async function run<T>(fn: () => Promise<T>): Promise<Run<T>> {
  const r: Run<T> = { out: [], err: [] };
  const keep = { log: console.log, error: console.error };
  console.log = (...a: unknown[]) => r.out.push(a.join(" "));
  console.error = (...a: unknown[]) => r.err.push(a.join(" "));
  try {
    r.value = await fn();
  } catch (e) {
    r.error = e as Error;
  } finally {
    Object.assign(console, keep);
  }
  return r;
}

const rec = (store: Store, wt: string) => readResourceMap(store.dir)[wt]?.db;

function forge(store: Store, wt: string, db: Partial<NonNullable<ResourceRecord["db"]>>, over: Partial<ResourceRecord> = {}): void {
  const map = readResourceMap(store.dir);
  map[wt] = {
    db: {
      kind: "database",
      phase: "ready",
      values: {},
      db: { type: "postgres", host: "localhost", port: 5432, database: "app_feat_login", source: "app", fromEnv: "WTS_T_FROM", adminEnv: "WTS_T_ADMIN", ...db },
      createdAt: "2026-12-08T00:00:00.000Z",
      ...over,
    },
  };
  writeResourceMap(store.dir, map);
}

/** A copy on the fake server with a marker that matches `wt`'s record. */
function copy(store: Store, wt: string, database: string, over: Record<string, string> = {}): void {
  server.dbs.set(database, { marker: formatMarker({ wts: store.id(), worktree: wt, database, source: "app", created: "x", ...over }) });
}

/** Drop the db of `wt` through the flow; returns what it printed and what it recorded after. */
async function dropOf(ctx: CtxWithConfig, wt: string) {
  server.calls = [];
  const r = await run(() => dropResources(ctx, wt, ["db"]));
  return { ...r, rec: readResourceMap(ctx.store.dir)[wt]?.db };
}

// ---- create: write-ahead, values, rollback -------------------------------------------------

test("create: write-ahead creating record before the server is changed, then ready; values computed, no secret stored", async () => {
  const { a, store, ctx } = setup();
  let during: ResourceRecord | undefined;
  server.onSnapshot = () => (during = readResourceMap(store.dir)[a]?.db);
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(during?.phase, "creating");
  assert.deepEqual(server.calls.slice(0, 4), ["checkTools", "canDropSource app", "exists app_feat_login", "createDatabase app_feat_login"]);
  const saved = readResourceMap(store.dir)[a].db;
  assert.equal(saved.phase, "ready");
  assert.equal(saved.kind, "database");
  assert.deepEqual(saved.db, { type: "postgres", host: "localhost", port: 5432, database: "app_feat_login", source: "app", fromEnv: "WTS_T_FROM", adminEnv: "WTS_T_ADMIN" });
  assert.deepEqual(r.value?.db, { name: "app_feat_login", host: "localhost", port: "5432", user: "wts_app", url: url("wts_app", PW_ADMIN, "localhost", 5432, "app_feat_login") });
  const file = fs.readFileSync(path.join(store.dir, "resources.json"), "utf8");
  assert.ok(!file.includes(PW_ADMIN) && !file.includes(PW_FROM) && !file.includes("fake://"), file);
  assert.ok(r.err.includes("created db (values: name, host, port, user, url)"), r.err.join("\n"));
  assert.match(server.dbs.get("app_feat_login")!.marker!, new RegExp(`^wts-owner:v1:\\{"wts":"${store.id()}"`));
});

test("create fails after the write-ahead record: the half copy is dropped and nothing stays recorded", async () => {
  const { a, store, ctx } = setup();
  server.fail.snapshot = "pg_restore: out of disk";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: create failed (pg_restore: out of disk); the half copy was dropped. Nothing was started.");
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

test("rollback drop fails: the record stays marked removing and the start waits for prune", async () => {
  const { a, store, ctx } = setup();
  server.fail.snapshot = "timeout";
  server.fail.dropDatabase = "database is in use";
  const r = await run(() => ensureResources(ctx(a)));
  assert.match(r.error!.message, /could not be dropped \(database is in use\), so it stays recorded for `wts prune`/);
  const saved = readResourceMap(store.dir)[a].db;
  assert.ok(saved.removing);
  assert.equal(saved.phase, "creating");
  const again = await run(() => ensureResources(ctx(a)));
  assert.match(again.error!.message, /waiting for `wts prune`/);
});

test("rollback refused (no marker yet): recorded refused; it blocks the start, prune lists it and never drops it", async () => {
  const { a, store, ctx } = setup();
  server.fail.writeMarker = "permission denied";
  const r = await run(() => ensureResources(ctx(a)));
  assert.match(r.error!.message, /could not be dropped \(no wts marker in it\)/);
  assert.equal(rec(store, a)?.phase, "refused");
  assert.equal(server.dbs.has("app_feat_login"), true);

  const start = await run(() => ensureResources(ctx(a)));
  assert.match(start.error!.message, /^db of this worktree: wts refused to drop it \(no wts marker in it\) and never will by itself; a person must look at db app_feat_login \(postgres, localhost:5432\)/);

  const list = await run(() => prune(ctx(a), { yes: false, dryRun: false }));
  assert.equal(list.error, undefined);
  assert.ok(list.out.includes(`refused db app_feat_login (postgres, localhost:5432) of ${a}: no wts marker in it (needs a person)`), list.out.join("\n"));

  server.calls = [];
  const yes = await run(() => prune(ctx(a), { yes: true, dryRun: false }));
  assert.match(yes.error!.message, /refused db of feat-login: kept for a person/);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.ok(!server.calls.some((c) => c.startsWith("dropDatabase")), server.calls.join(","));

  server.dbs.delete("app_feat_login"); // a person dropped it
  const after = await run(() => prune(ctx(a), { yes: true, dryRun: false }));
  assert.equal(after.error, undefined, after.error?.message);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

test("a refused record whose database is still there is never dropped, even when every guard passes now", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {}, { phase: "refused", dropError: "host x is not local" });
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.equal(d.rec?.phase, "refused");
  assert.ok(d.err.some((l) => l.includes("refused before (host x is not local); wts never turns a refusal into a drop")), d.err.join("\n"));
});

test("a creating record left by a dead wts counts as removing: the start refuses, prune lists and drops it", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {}, { phase: "creating" });
  copy(store, a, "app_feat_login");
  const start = await run(() => ensureResources(ctx(a)));
  assert.equal(start.error?.message, "db of this worktree was left half created by a wts that stopped; run `wts prune --yes` to drop it, then start again");
  const list = await run(() => prune(ctx(a), { yes: false, dryRun: false }));
  assert.ok(list.out.includes(`would drop db app_feat_login (postgres, localhost:5432) of ${a} (left half created)`), list.out.join("\n"));
  assert.equal(server.dbs.has("app_feat_login"), true);
  const yes = await run(() => prune(ctx(a), { yes: true, dryRun: false }));
  assert.equal(yes.error, undefined, yes.error?.message);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

// ---- 0f / G1 / G2: create refusals ---------------------------------------------------------

test("0f: the admin variable not set: the setup hint, nothing created or recorded", async () => {
  const { a, store, ctx } = setup();
  delete process.env.WTS_T_ADMIN;
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: WTS_T_ADMIN is not set. Run `wts db setup` once on this machine (it creates the restricted role and saves WTS_T_ADMIN)");
  assert.deepEqual(server.calls, []);
  assert.equal(readResourceMap(store.dir)[a], undefined);
  delete process.env.WTS_T_FROM;
  process.env.WTS_T_ADMIN = ADMIN;
  assert.equal((await run(() => ensureResources(ctx(a)))).error?.message, "resources.db: WTS_T_FROM is not set (resources.db.from: the connection string of the source database)");
});

test("G1 probe (0f): a role that can drop the source stops create before the write-ahead record; guard wts skips the probe", async () => {
  const { a, store, ctx } = setup();
  server.canDrop = "it owns it";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, 'resources.db: role wts_app can drop the source database app (it owns it). wts needs a role that cannot: run `wts db setup`, or set "guard": "wts" to accept wts-only checks');
  assert.ok(!server.calls.includes("createDatabase app_feat_login"));
  assert.equal(readResourceMap(store.dir)[a], undefined);

  const w = setup({ ...DB, guard: "wts" });
  const ok = await run(() => ensureResources(w.ctx(w.a)));
  assert.equal(ok.error, undefined, ok.error?.message);
});

test("G2 (0f): create refuses a name that already exists, records nothing, never takes it over", async () => {
  const { a, store, ctx } = setup();
  server.dbs.set("app_feat_login", { marker: null });
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: database app_feat_login already exists and wts did not create it; wts never takes over a database it finds by name");
  assert.ok(!server.calls.some((c) => /^(createDatabase|writeMarker|snapshot)/.test(c)), server.calls.join(","));
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

test("G2: remove of a worktree without a record drops nothing; prune never lists databases that are only on the server", async () => {
  const { a, store, ctx } = setup();
  server.dbs.set("app_feat_login", { marker: formatMarker({ wts: store.id(), worktree: a, database: "app_feat_login", source: "app", created: "x" }) });
  const rm = await run(() => removeWorktree(ctx(a), undefined, { force: false, deleteWorktree: false }));
  assert.equal(rm.error, undefined, rm.error?.message);
  const pr = await run(() => prune(ctx(a, []), { yes: true, dryRun: false }));
  assert.deepEqual(pr.out, ["nothing to prune"]);
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);
});

test("the database name is checked against the type's length limit at create (no truncation)", async () => {
  const { a, store, ctx } = setup(DB, ["f".repeat(60), "other-wt"]);
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, `resources.db.name: app_${"f".repeat(60)} is 64 characters; postgres allows 63. Shorten the name template or the worktree folder name (wts never truncates)`);
  assert.deepEqual(server.calls, []);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

// ---- G3: marker ----------------------------------------------------------------------------

test("G3: a marker that is missing, unreadable or names another store, worktree, database or source refuses; the database stays", async () => {
  const cases: [string, (store: Store, a: string) => string | null, string][] = [
    ["missing", () => null, "no wts marker in it"],
    ["unreadable", () => "wts-owner:v1:{broken", "its wts marker cannot be read"],
    ["store", (_s, a) => formatMarker({ wts: "0000000000000000", worktree: a, database: "app_feat_login", source: "app", created: "x" }), "its wts marker names another wts store (0000000000000000); a second clone of the repo has its own"],
    ["worktree", (s) => formatMarker({ wts: s.id(), worktree: "C:\\src\\app2\\feat", database: "app_feat_login", source: "app", created: "x" }), "its wts marker names another worktree (C:\\src\\app2\\feat)"],
    ["database", (s, a) => formatMarker({ wts: s.id(), worktree: a, database: "app_other", source: "app", created: "x" }), "its wts marker names another database (app_other)"],
    ["source", (s, a) => formatMarker({ wts: s.id(), worktree: a, database: "app_feat_login", source: "crm", created: "x" }), "its wts marker names another source (crm)"],
  ];
  for (const [what, marker, reason] of cases) {
    const { a, store, ctx } = setup();
    forge(store, a, {});
    server.dbs.set("app_feat_login", { marker: marker(store, a) });
    const d = await dropOf(ctx(a), a);
    assert.ok(d.err.includes(`refusing to drop app_feat_login of ${a}: ${reason}`), `${what}: ${d.err.join("\n")}`);
    assert.equal(server.dbs.has("app_feat_login"), true, what);
    assert.equal(d.rec?.phase, "refused", what);
    assert.equal(d.rec?.dropError, reason, what);
  }
});

test("G3: a matching marker drops the recorded database and forgets the record", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.equal(d.rec, undefined);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.ok(d.out.includes("dropped db"));
});

// ---- G4: hard refusals (no server call) ------------------------------------------------------

test("G4: each hard refusal at drop: refused, no command run, record kept", async () => {
  const cases: [string, Partial<NonNullable<ResourceRecord["db"]>>, string, string | undefined][] = [
    ["recorded source (0f)", { database: "app" }, "it is the source database (resources.db.from)", undefined],
    ["source in the current from", { database: "app_feat_login", source: "crm" }, "it is the source database (resources.db.from)", url("app", PW_FROM, "localhost", 5432, "app_feat_login")],
    ["system database", { database: "postgres" }, "it is a system database of the server", undefined],
    ["no worktree part", { database: "app_other_wt" }, 'its name does not contain the worktree part "feat_login"', undefined],
    ["not the template", { database: "x_feat_login" }, "its name is not resources.db.name for that worktree (app_feat_login)", undefined],
    ["admin on another server", { port: 5433 }, "resources.db.admin and resources.db.from point at different servers", undefined],
  ];
  for (const [what, db, reason, from] of cases) {
    const { a, store, ctx } = setup();
    if (from) process.env.WTS_T_FROM = from;
    forge(store, a, db);
    // The target exists with a matching marker: without the guard it would be dropped.
    for (const name of [db.database ?? "app_feat_login"]) copy(store, a, name, { source: db.source ?? "app" });
    const d = await dropOf(ctx(a), a);
    assert.ok(d.err.includes(`refusing to drop ${db.database ?? "app_feat_login"} of ${a}: ${reason}`), `${what}: ${d.err.join("\n")}`);
    assert.deepEqual(server.calls, [], what);
    assert.equal(d.rec?.phase, "refused", what);
    process.env.WTS_T_FROM = FROM;
  }
});

test("G4 at create: admin and from on different servers are refused before anything runs", async () => {
  const { a, store, ctx } = setup();
  process.env.WTS_T_ADMIN = url("wts_app", PW_ADMIN, "localhost", 5433, "app");
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: refusing to create app_feat_login: resources.db.admin and resources.db.from point at different servers");
  assert.deepEqual(server.calls, []);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

// ---- G5: local servers only ----------------------------------------------------------------

test("G5: a remote host is refused at create and at drop; allowHosts lets a named one through", async () => {
  const { a, store, ctx } = setup();
  process.env.WTS_T_FROM = url("app", PW_FROM, "db.example.com", 5432, "app");
  process.env.WTS_T_ADMIN = url("wts_app", PW_ADMIN, "db.example.com", 5432, "app");
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: refusing to create app_feat_login: host db.example.com is not local; wts creates and drops databases only on localhost, 127.0.0.1, ::1 or a host in resources.db.allowHosts");
  assert.deepEqual(server.calls, []);

  forge(store, a, { host: "db.example.com" });
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.ok(d.err.some((l) => l.endsWith("host db.example.com is not local; wts creates and drops databases only on localhost, 127.0.0.1, ::1 or a host in resources.db.allowHosts")), d.err.join("\n"));
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);

  server.dbs.delete("app_feat_login");
  const w = setup({ ...DB, allowHosts: ["db.example.com"] });
  assert.equal((await run(() => ensureResources(w.ctx(w.a)))).error, undefined);
});

test("G5: docker mode refuses a DOCKER_HOST that is not local and a container that does not publish the from port", async () => {
  const { a, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  process.env.DOCKER_HOST = "tcp://10.0.0.5:2375";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: refusing to create app_feat_login: DOCKER_HOST is not a local Docker endpoint (tcp://...); wts uses only npipe:// or unix://");
  assert.deepEqual(server.calls, []);

  process.env.DOCKER_HOST = "npipe:////./pipe/docker_engine";
  dockerSources.hostPorts = async () => [5433];
  const p = await run(() => ensureResources(ctx(a)));
  assert.equal(p.error?.message, "resources.db: refusing to create app_feat_login: container dev-pg does not publish port 5432 of resources.db.from (its 5432/tcp is published on 5433)");
  assert.deepEqual(server.calls, []);

  forge(store, a, { docker: "dev-pg", dockerPort: 5432 });
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.ok(d.err.some((l) => l.endsWith("container dev-pg does not publish port 5432 of resources.db.from (its 5432/tcp is published on 5433)")), d.err.join("\n"));
  assert.equal(server.dbs.has("app_feat_login"), true);

  dockerSources.hostPorts = async () => [5432];
  const ok = await run(() => dropResources(ctx(a), a, ["db"]));
  assert.equal(ok.value?.refused.length, 1, "a refused record stays refused");
});

// ---- G6: prune lists, --yes drops; remove stays in its worktree ------------------------------

test("G6 (0e): prune without --yes lists and drops nothing; --yes drops only the recorded databases", async () => {
  const { a, b, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  server.dbs.set("app_stray", { marker: null }); // only on the server
  const live = [b];
  const list = await run(() => prune(ctx(b, live), { yes: false, dryRun: false }));
  assert.equal(list.error, undefined);
  assert.deepEqual(list.out, [`would drop db app_feat_login (postgres, localhost:5432) of ${a} (worktree no longer exists)`, "nothing was dropped; run `wts prune --yes` to drop the 1 listed above"]);
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);

  const dry = await run(() => prune(ctx(b, live), { yes: true, dryRun: true }));
  assert.equal(dry.out.at(-1), "nothing was dropped; run `wts prune --yes` to drop the 1 listed above");
  assert.equal(server.dbs.has("app_feat_login"), true);

  const yes = await run(() => prune(ctx(b, live), { yes: true, dryRun: false }));
  assert.equal(yes.error, undefined, yes.error?.message);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.equal(server.dbs.has("app_stray"), true);
  assert.deepEqual(readResourceMap(store.dir), {});
});

test("G6: remove X never touches Y's records or databases", async () => {
  const { a, b, store, ctx } = setup();
  forge(store, a, {});
  const map = readResourceMap(store.dir);
  map[b] = { db: { ...map[a].db, db: { ...map[a].db.db!, database: "app_other_wt" } } };
  writeResourceMap(store.dir, map);
  copy(store, a, "app_feat_login");
  copy(store, b, "app_other_wt");
  const r = await run(() => removeWorktree(ctx(a), a, { force: false, deleteWorktree: false }));
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.equal(server.dbs.has("app_other_wt"), true);
  assert.deepEqual(Object.keys(readResourceMap(store.dir)), [b]);
});

// ---- redact, env resolver, store id ----------------------------------------------------------

test("redact: URI passwords, Password= / Pwd= values and known secrets are masked", () => {
  assert.equal(redact("postgresql://app:pw@localhost:5432/app"), "postgresql://app:***@localhost:5432/app");
  assert.equal(redact("Host=x;Username=app;Password=p;w;Database=app"), "Host=x;Username=app;Password=***;w;Database=app");
  assert.equal(redact('Server=.;Pwd="a b";User Id=sa'), "Server=.;Pwd=***;User Id=sa");
  assert.equal(redact("login failed for hunter22 at x", ["hunter22"]), "login failed for *** at x");
  assert.equal(redact("mysql://root@localhost/app"), "mysql://root@localhost/app");
});

test("no output path carries a password: errors, tool lines, resources.json, prune and remove", async () => {
  const { a, b, store, ctx } = setup();
  server.leaky = true;
  const texts: string[] = [];
  const keep = (r: Run<unknown>) => texts.push(...r.out, ...r.err, r.error?.message ?? "");
  const file = () => (fs.existsSync(path.join(store.dir, "resources.json")) ? fs.readFileSync(path.join(store.dir, "resources.json"), "utf8") : "");

  for (const step of ["checkTools", "exists"] as const) {
    server.fail = { [step]: `${step} failed` };
    keep(await run(() => ensureResources(ctx(a))));
  }
  server.fail = { snapshot: "restore failed", dropDatabase: "drop failed" }; // rollback fails: dropError recorded
  keep(await run(() => ensureResources(ctx(a))));
  texts.push(file());
  keep(await run(() => prune(ctx(a), { yes: false, dryRun: false })));
  keep(await run(() => prune(ctx(a), { yes: true, dryRun: false })));
  keep(await run(() => removeWorktree(ctx(a), a, { force: false, deleteWorktree: false })));
  server.fail = {};
  keep(await run(() => ensureResources(ctx(b)))); // snapshot log line carries the url
  process.env.WTS_T_ADMIN = "not a url " + PW_ADMIN; // a parse error that echoes the string
  keep(await run(() => ensureResources(ctx(a, [a]))));
  texts.push(file());

  const all = texts.join("\n");
  assert.ok(all.includes("checkTools failed") && all.includes("drop failed") && all.includes("pg_dump"), "the paths were exercised");
  for (const secret of [PW_ADMIN, PW_FROM]) assert.ok(!all.includes(secret), `a password leaked:\n${all}`);
});

test("env:NAME: the process environment first, then the saved user environment", async () => {
  envSources.userEnv = (n) => (n === "WTS_T_SAVED" ? "from-user-env" : undefined);
  process.env.WTS_T_SAVED = "from-process";
  assert.equal(resolveEnvRef("env:WTS_T_SAVED"), "from-process");
  delete process.env.WTS_T_SAVED;
  assert.equal(resolveEnvRef("env:WTS_T_SAVED"), "from-user-env");
  assert.equal(resolveEnvRef("env:WTS_T_NOPE"), undefined);

  const { a, ctx } = setup();
  delete process.env.WTS_T_ADMIN;
  envSources.userEnv = (n) => (n === "WTS_T_ADMIN" ? ADMIN : undefined); // saved by wts db setup after this editor started
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(r.value?.db.user, "wts_app");
});

test("store id: created once, the same for every Store of the repo; a damaged file is an error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wts-id-"));
  const one = new Store(dir).id();
  assert.match(one, /^[0-9a-f]{16}$/);
  assert.equal(new Store(dir).id(), one);
  assert.notEqual(new Store(fs.mkdtempSync(path.join(os.tmpdir(), "wts-id-"))).id(), one);
  fs.writeFileSync(path.join(dir, "wts", "id"), "nope");
  assert.throws(() => new Store(dir).id(), (e: unknown) => e instanceof WtsError && /is damaged/.test(e.message));
});
