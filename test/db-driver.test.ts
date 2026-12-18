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
import { g1Sources } from "../src/db/driver.js";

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
  /** Per-source answers of the G1 probe (else `canDrop`). */
  canDropBy = new Map<string, string>();
  /** The `missingSource` of each G1 probe that got an answer. */
  probeModes: string[] = [];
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
    async canDropSource(conn, source, opts) {
      call("canDropSource", conn, source);
      // As the real dialects: a source that is not there is an error unless the caller says "pass" (review M12).
      if (!s.dbs.has(source) && opts?.missingSource !== "pass") throw new Error(`source database ${source} not found on the server (or the probe could not read it)`);
      s.probeModes.push(opts?.missingSource ?? "error");
      return s.canDropBy.get(source) ?? s.canDrop;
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

const ENV_KEYS = ["WTS_T_FROM", "WTS_T_ADMIN", "DOCKER_HOST", "DOCKER_CONTEXT"];
/**
 * A docker CLI that resolves the endpoint the way `docker context inspect` does (verified on docker
 * 29.0.1 in the 13d B5 fix): DOCKER_HOST first, then DOCKER_CONTEXT, then the current context.
 */
const REMOTE_CONTEXT = "tcp://10.0.0.5:2376";
/** The engine and container the fake docker answers with; a test changes them to play another daemon. */
const ENGINE = "ff200dda-d1d4-4e9c-ab5d-dde00aaaa554";
const CID = "79cf4d446736".padEnd(64, "0");
let engineNow = ENGINE;
let cidNow = CID;
const fakeDockerCli: typeof dockerSources.cli = (args, env) => {
  if (args[0] === "context") return `${env.DOCKER_HOST ?? (env.DOCKER_CONTEXT === "remote" ? REMOTE_CONTEXT : "npipe:////./pipe/docker_engine")}\n`;
  if (args[2] === "info") return `${engineNow}\n`;
  if (args[2] === "inspect") return `${cidNow}\nPATH\nPGDATA\n`;
  throw new Error(`unexpected docker call: ${args.join(" ")}`);
};
let saved: Record<string, string | undefined> = {};
let server: FakeServer;
const realPostgres = DIALECTS.postgres;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.WTS_T_FROM = FROM;
  process.env.WTS_T_ADMIN = ADMIN;
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
  dockerSources.cli = fakeDockerCli;
  engineNow = ENGINE;
  cidNow = CID;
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
  DIALECTS.postgres = realPostgres;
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
  assert.deepEqual(r.value?.db, { name: "app_feat_login", host: "localhost", port: "5432", user: "wts_app", url: url("wts_app", PW_ADMIN, "localhost", 5432, "app_feat_login"), dotnet: `Host=localhost;Port=5432;Database=app_feat_login;Username=wts_app;Password=${PW_ADMIN}` });
  const file = fs.readFileSync(path.join(store.dir, "resources.json"), "utf8");
  assert.ok(!file.includes(PW_ADMIN) && !file.includes(PW_FROM) && !file.includes("fake://"), file);
  assert.ok(r.err.includes("created db (values: name, host, port, user, url, dotnet)"), r.err.join("\n"));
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
  assert.ok(list.out.includes(`refused db app_feat_login (postgres, localhost:5432) of ${a}: no wts marker in it (needs a person; once it is gone, \`wts prune --forget-refused\` forgets the record)`), list.out.join("\n"));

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
});

test("the from variable not set: create names it, nothing created or recorded", async () => {
  const { a, store, ctx } = setup();
  delete process.env.WTS_T_FROM;
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: WTS_T_FROM is not set (resources.db.from: the connection string of the source database)");
  assert.deepEqual(server.calls, []);
  assert.equal(readResourceMap(store.dir)[a], undefined);
});

test("G1 probe (0f, review B6): a role that can drop or alter the source stops create before the write-ahead record, under guard wts too", async () => {
  const { a, store, ctx } = setup();
  server.canDrop = "it owns it";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: role wts_app can drop or alter the source database app (it owns it). wts creates and restores copies only as a role that cannot, because the source's own functions run as that role while copying: run `wts db setup`");
  assert.ok(!server.calls.includes("createDatabase app_feat_login"));
  assert.equal(readResourceMap(store.dir)[a], undefined);

  // Review B6 (owner's decision): guard "wts" no longer skips the probe at create; a superuser
  // admin is refused before anything is recorded or restored. On 229a1c0 this create went ahead.
  const w = setup({ ...DB, guard: "wts" });
  server.canDrop = "wts_app is a superuser";
  server.calls = [];
  const su = await run(() => ensureResources(w.ctx(w.a)));
  assert.equal(su.error?.message, "resources.db: role wts_app can drop or alter the source database app (wts_app is a superuser). wts creates and restores copies only as a role that cannot, because the source's own functions run as that role while copying: run `wts db setup`");
  assert.ok(!server.calls.some((c) => /^(createDatabase|writeMarker|snapshot)/.test(c)), server.calls.join(","));
  assert.equal(readResourceMap(w.store.dir)[w.a], undefined);

  server.canDrop = null;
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

const G3_CASES: [string, (store: Store, a: string) => string | null, string][] = [
  ["missing", () => null, "no wts marker in it"],
  ["unreadable", () => "wts-owner:v1:{broken", "its wts marker cannot be read"],
  ["store", (_s, a) => formatMarker({ wts: "0000000000000000", worktree: a, database: "app_feat_login", source: "app", created: "x" }), "its wts marker names another wts store (0000000000000000); a second clone of the repo has its own"],
  ["worktree", (s) => formatMarker({ wts: s.id(), worktree: "C:\\src\\app2\\feat", database: "app_feat_login", source: "app", created: "x" }), "its wts marker names another worktree (C:\\src\\app2\\feat)"],
  ["database", (s, a) => formatMarker({ wts: s.id(), worktree: a, database: "app_other", source: "app", created: "x" }), "its wts marker names another database (app_other)"],
  ["source", (s, a) => formatMarker({ wts: s.id(), worktree: a, database: "app_feat_login", source: "crm", created: "x" }), "its wts marker names another source (crm)"],
];
for (const [what, marker, reason] of G3_CASES) {
  test(`G3 (marker ${what}): refused at drop, the database stays, the record is kept as refused`, async () => {
    const { a, store, ctx } = setup();
    forge(store, a, {});
    server.dbs.set("app_feat_login", { marker: marker(store, a) });
    const d = await dropOf(ctx(a), a);
    assert.ok(d.err.includes(`refusing to drop app_feat_login of ${a}: ${reason}`), d.err.join("\n"));
    assert.ok(!server.calls.some((c) => c.startsWith("dropDatabase")), server.calls.join(","));
    assert.equal(server.dbs.has("app_feat_login"), true);
    assert.equal(d.rec?.phase, "refused");
    assert.equal(d.rec?.dropError, reason);
  });
}

test("G3: a matching marker drops the recorded database and forgets the record", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.equal(d.rec, undefined);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.ok(d.out.includes("dropped db"));
});

test("G1 at drop (13b review M7): a role that can drop the source drops nothing; the record waits for prune; guard wts skips the probe", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  server.canDrop = "wts_app is a member of app, which owns app";
  const d = await dropOf(ctx(a), a);
  assert.ok(server.calls.includes("canDropSource app"), server.calls.join(","));
  assert.ok(!server.calls.some((c) => /^(readMarker|dropDatabase)/.test(c)), server.calls.join(","));
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.ok(d.rec?.removing);
  assert.notEqual(d.rec?.phase, "refused");
  assert.equal(d.rec?.dropError, 'role wts_app can drop the source database app (wts_app is a member of app, which owns app); wts drops only as a role that cannot. Run `wts db setup`, or set "guard": "wts"');

  const w = setup({ ...DB, guard: "wts" });
  forge(w.store, w.a, {});
  copy(w.store, w.a, "app_feat_login");
  const dw = await dropOf(w.ctx(w.a), w.a);
  assert.ok(!server.calls.includes("canDropSource app"), server.calls.join(","));
  assert.equal(dw.rec, undefined);
  assert.equal(server.dbs.has("app_feat_login"), false);
});

test("G1 at drop, review M12: the copy of a source that no longer exists is dropped after the marker check; the role is still probed", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  server.dbs.delete("app"); // the developer dropped the source
  server.calls = [];
  const d = await dropOf(ctx(a), a);
  assert.equal(d.rec, undefined, d.rec?.dropError);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.deepEqual(server.calls, ["exists app_feat_login", "canDropSource app", "readMarker app_feat_login", "dropDatabase app_feat_login"]);
  assert.deepEqual(server.probeModes, ["pass"]);

  // The probe still decides: a role it flags drops nothing, source or no source.
  const f = setup();
  forge(f.store, f.a, {});
  copy(f.store, f.a, "app_feat_login");
  server.dbs.delete("app");
  server.canDrop = "wts_app is a superuser";
  const df = await dropOf(f.ctx(f.a), f.a);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.match(df.rec?.dropError ?? "", /^role wts_app can drop the source database app \(wts_app is a superuser\)/);
  assert.ok(!server.calls.some((c) => /^(readMarker|dropDatabase)/.test(c)), server.calls.join(","));

  // The marker check still runs: a copy without the marker is refused, not dropped.
  const m = setup();
  forge(m.store, m.a, {});
  server.dbs.set("app_feat_login", { marker: null });
  server.dbs.delete("app");
  server.canDrop = null;
  const dm = await dropOf(m.ctx(m.a), m.a);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.equal(dm.rec?.phase, "refused");
});

for (const type of ["postgres", "mysql", "mssql"] as const) {
  test(`G1 at drop, PR #18 review B1 (${type}): the source wts.json names now is probed too, so a renamed or replaced source never passes on the gone recorded name`, async () => {
    const real = DIALECTS[type];
    DIALECTS[type] = { ...fakeDialect(server), type };
    try {
      const fresh = () => {
        const t = setup({ ...DB, type });
        forge(t.store, t.a, { type });
        copy(t.store, t.a, "app_feat_login");
        return t;
      };
      // The reviewer's case: app renamed (or replaced) to app2, wts.json's from now names app2, the admin role owns app2.
      server.dbs.delete("app");
      server.dbs.set("app2", { marker: null });
      process.env.WTS_T_FROM = url("app", PW_FROM, "localhost", 5432, "app2");
      server.canDropBy.set("app2", "wts_app owns app2");
      const t = fresh();
      const d = await dropOf(t.ctx(t.a), t.a);
      assert.equal(server.dbs.has("app_feat_login"), true, "not dropped");
      assert.match(d.rec?.dropError ?? "", /^role wts_app can drop the source database app2 \(wts_app owns app2\)/);
      assert.deepEqual(server.calls, ["exists app_feat_login", "canDropSource app2"]);

      // The same with a role that cannot: both are probed (the current one must exist, the recorded one may be gone), then the marker, then the drop.
      server.canDropBy.clear();
      server.probeModes = [];
      const ok = await dropOf(t.ctx(t.a), t.a);
      assert.equal(ok.rec, undefined, ok.rec?.dropError);
      assert.deepEqual(server.calls, ["exists app_feat_login", "canDropSource app2", "canDropSource app", "readMarker app_feat_login", "dropDatabase app_feat_login"]);
      assert.deepEqual(server.probeModes, ["error", "pass"]);

      // The current source must exist: a from that names a missing database fails the drop, as before M12.
      server.dbs.delete("app2");
      const gone = fresh();
      const dg = await dropOf(gone.ctx(gone.a), gone.a);
      assert.equal(server.dbs.has("app_feat_login"), true);
      assert.match(dg.rec?.dropError ?? "", /source database app2 not found/);

      // Without a readable from, the recorded source must exist (main's behaviour): nothing is dropped.
      delete process.env.WTS_T_FROM;
      const unset = fresh();
      const du = await dropOf(unset.ctx(unset.a), unset.a);
      assert.equal(server.dbs.has("app_feat_login"), true);
      assert.match(du.rec?.dropError ?? "", /source database app not found/);
    } finally {
      DIALECTS[type] = real;
    }
  });
}

test("g1Sources: the current source first and required; the recorded one may be gone only when the current one is known", () => {
  assert.deepEqual(g1Sources("app", undefined), [{ source: "app", missingSource: "error" }]);
  assert.deepEqual(g1Sources("app", "app"), [{ source: "app", missingSource: "pass" }]);
  assert.deepEqual(g1Sources("app", "app2"), [{ source: "app2", missingSource: "error" }, { source: "app", missingSource: "pass" }]);
});

test("G1 at drop, review M12: a source that exists is probed as before; create still stops on a missing source", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  server.canDrop = null;
  const d = await dropOf(ctx(a), a);
  assert.equal(d.rec, undefined);
  assert.ok(server.calls.includes("canDropSource app"), server.calls.join(","));
  assert.deepEqual(server.probeModes, ["pass"], "the probe ran and answered for the present source");

  const c = setup();
  server.dbs.delete("app");
  server.calls = [];
  const r = await run(() => ensureResources(c.ctx(c.a)));
  assert.match(r.error?.message ?? "", /source database app not found/);
  assert.equal(readResourceMap(c.store.dir)[c.a], undefined);
  assert.ok(!server.calls.some((x) => /^(createDatabase|snapshot)/.test(x)), server.calls.join(","));
});

// ---- G4: hard refusals (no server call)------------------------------------------------------

/** The 13d review's M11 input: with standard_conforming_strings off, the old literal() ran the second statement. */
const M11_SOURCE = String.raw`x\'; SELECT 'INJECTED'; --`;
const G4_CASES: [string, Partial<NonNullable<ResourceRecord["db"]>>, string, string | undefined][] = [
  ["rule 0 (13d review M11), record source with SQL in it", { source: M11_SOURCE }, `its source name ${JSON.stringify(M11_SOURCE)} is not one wts accepts (a-z, 0-9, _ $ . -)`, undefined],
  ["rule 0, record database with a quote in it", { database: 'app_feat_login"x' }, `its database name ${JSON.stringify('app_feat_login"x')} is not one wts accepts (a-z, 0-9, _ $ . -)`, undefined],
  ["rule 1, recorded source (0f): the current from names another database", { database: "app" }, "it is the source database (resources.db.from)", url("app", PW_FROM, "localhost", 5432, "crm")],
  ["rule 1, source in the current from", { database: "app_feat_login", source: "crm" }, "it is the source database (resources.db.from)", url("app", PW_FROM, "localhost", 5432, "app_feat_login")],
  ["rule 2, system database", { database: "postgres" }, "it is a system database of the server", undefined],
  ["rule 3, no worktree part", { database: "app_other_wt" }, 'its name does not contain the worktree part "feat_login"', undefined],
  ["rule 4, not the template", { database: "x_feat_login" }, "its name is not resources.db.name for that worktree (app_feat_login)", undefined],
  ["rule 5, admin on another server", { port: 5433 }, "resources.db.admin and resources.db.from point at different servers", undefined],
];
for (const [what, db, reason, from] of G4_CASES) {
  test(`G4 ${what}: refused at drop, no command run, record kept`, async () => {
    const { a, store, ctx } = setup();
    if (from) process.env.WTS_T_FROM = from;
    forge(store, a, db);
    // The target exists with a matching marker: without the guard it would be dropped.
    copy(store, a, db.database ?? "app_feat_login", { source: db.source ?? "app" });
    const d = await dropOf(ctx(a), a);
    assert.ok(d.err.includes(`refusing to drop ${db.database ?? "app_feat_login"} of ${a}: ${reason}`), d.err.join("\n"));
    assert.deepEqual(server.calls, []);
    assert.equal(d.rec?.phase, "refused");
  });
}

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

test("G5: docker mode refuses a Docker endpoint that is not local (DOCKER_HOST, DOCKER_CONTEXT) and a container that does not publish the from port", async () => {
  const { a, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  const notLocal = "resources.db: refusing to create app_feat_login: the Docker endpoint is not local (tcp://..., from DOCKER_HOST, DOCKER_CONTEXT or the current docker context); wts uses only npipe:////./pipe/... or unix:///...";
  process.env.DOCKER_HOST = "tcp://10.0.0.5:2375";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, notLocal);
  assert.deepEqual(server.calls, []);

  // Review B5: DOCKER_CONTEXT picks the endpoint too; on b7fd6d0 only DOCKER_HOST was checked.
  delete process.env.DOCKER_HOST;
  process.env.DOCKER_CONTEXT = "remote";
  const c = await run(() => ensureResources(ctx(a)));
  assert.equal(c.error?.message, notLocal);
  assert.deepEqual(server.calls, []);
  delete process.env.DOCKER_CONTEXT;

  // docker cannot tell (an unknown context): refused, nothing runs.
  const realCli = dockerSources.cli;
  dockerSources.cli = (args, env) => {
    if (args[0] === "context") throw Object.assign(new Error("exit 1"), { stderr: 'context "nope": context not found\n' });
    return realCli(args, env);
  };
  const u = await run(() => ensureResources(ctx(a)));
  assert.equal(u.error?.message, 'resources.db: refusing to create app_feat_login: cannot tell which Docker endpoint docker uses (context "nope": context not found); wts uses only a local Docker endpoint');
  assert.deepEqual(server.calls, []);
  dockerSources.cli = realCli;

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

test("G5.2 (review B8): a named pipe on another host is not local, at create and at drop", async () => {
  const { a, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  process.env.DOCKER_HOST = "npipe:////10.255.255.1/pipe/docker_engine";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: refusing to create app_feat_login: the Docker endpoint is not local (npipe://..., from DOCKER_HOST, DOCKER_CONTEXT or the current docker context); wts uses only npipe:////./pipe/... or unix:///...");
  assert.deepEqual(server.calls, []);

  forge(store, a, { docker: "dev-pg", dockerPort: 5432, dockerEngineId: ENGINE, dockerContainerId: CID });
  copy(store, a, "app_feat_login");
  const d = await dropOf(ctx(a), a);
  assert.equal(d.rec?.phase, "refused");
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);
});

test("G5.4 (review B5/B8): a copy is bound to the engine and container it was made in; another daemon or container is refused before any docker exec", async () => {
  const { a, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  const c = await run(() => ensureResources(ctx(a)));
  assert.equal(c.error, undefined, c.error?.message);
  const rec = readResourceMap(store.dir)[a]?.db?.db;
  assert.equal(rec?.dockerEngineId, ENGINE);
  assert.equal(rec?.dockerContainerId, CID);

  // A second engine behind a local endpoint (another context, same container name).
  engineNow = "0e0e0e0e-0000-4000-8000-000000000002";
  const e = await dropOf(ctx(a), a);
  assert.ok(e.err.includes(`refusing to drop app_feat_login of ${a}: the Docker engine is not the one the copy was made in (engine 0e0e0e0e-000, recorded ff200dda-d1d)`), e.err.join("\n"));
  assert.deepEqual(server.calls, [], "nothing ran on the other engine");
  assert.equal(e.rec?.phase, "refused");
  assert.equal(server.dbs.has("app_feat_login"), true);

  // The same engine, but a container that is not the recorded one (recreated, or another one by that name).
  engineNow = ENGINE;
  cidNow = "1".repeat(64);
  forge(store, a, { docker: "dev-pg", dockerPort: 5432, dockerEngineId: ENGINE, dockerContainerId: CID });
  const k = await dropOf(ctx(a), a);
  assert.ok(k.err.includes(`refusing to drop app_feat_login of ${a}: container dev-pg is not the one the copy was made in (id 111111111111, recorded 79cf4d446736)`), k.err.join("\n"));
  assert.deepEqual(server.calls, []);

  // A docker record without the IDs is refused too.
  cidNow = CID;
  forge(store, a, { docker: "dev-pg", dockerPort: 5432 });
  const n = await dropOf(ctx(a), a);
  assert.ok(n.err.some((l) => l.endsWith("the Docker engine is not the one the copy was made in (engine ff200dda-d1d, recorded none)")), n.err.join("\n"));
  assert.deepEqual(server.calls, []);

  // The recorded engine and container: dropped.
  forge(store, a, { docker: "dev-pg", dockerPort: 5432, dockerEngineId: ENGINE, dockerContainerId: CID });
  const ok = await dropOf(ctx(a), a);
  assert.equal(ok.rec, undefined, ok.err.join("\n"));
  assert.equal(server.dbs.has("app_feat_login"), false);
});

test("M14: a refused copy in a recreated container can be forgotten by a person with prune --forget-refused, which drops nothing", async () => {
  const { a, b, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  assert.equal((await run(() => ensureResources(ctx(a)))).error, undefined);
  cidNow = "1".repeat(64); // docker compose recreated the container (same volume)
  const r = await dropOf(ctx(a), a);
  assert.equal(r.rec?.phase, "refused");
  // A person checks the copy and drops it by hand; prune --yes still cannot forget it (G5.4 first).
  server.dbs.delete("app_feat_login");
  const y = await run(() => prune(ctx(a), { yes: true, dryRun: false }));
  assert.match(y.error?.message ?? "", /refused db of feat-login: kept for a person/);
  assert.equal(rec(store, a)?.phase, "refused");
  // The start of that worktree says how out.
  const start = await run(() => ensureResources(ctx(a)));
  assert.match(start.error?.message ?? "", /`wts prune --forget-refused` does, once it is gone; it drops nothing/);
  // The way out: the copy is confirmed absent on the recorded engine (the new container is read,
  // by name only); the refused record is forgotten, nothing dropped, other records kept.
  forge(store, b, { database: "app_other_wt" });
  server.calls = [];
  const f = await run(() => prune(ctx(a), { yes: false, dryRun: false, forgetRefused: true }));
  assert.equal(f.error, undefined, f.error?.message);
  assert.deepEqual(server.calls, ["exists app_feat_login"]);
  assert.equal(rec(store, a), undefined);
  assert.equal(rec(store, b)?.db?.database, "app_other_wt", "a record that is not refused stays");
  assert.ok(f.out.some((l) => l.startsWith("forgot refused db app_feat_login (postgres, localhost:5432, docker dev-pg) of ") && l.endsWith("confirmed gone where it was made; nothing was dropped")), f.out.join("\n"));
  assert.equal(f.out.at(-1), "forgot 1 refused record; nothing was dropped");
  // Never with --yes.
  const both = await run(() => prune(ctx(a), { yes: true, dryRun: false, forgetRefused: true }));
  assert.match(both.error?.message ?? "", /does not combine with --yes/);
});

test("13e review: prune --forget-refused never forgets a refused record of a live worktree whose copy still exists, or cannot be checked", async () => {
  const { a, store, ctx } = setup({ ...DB, docker: "dev-pg" });
  assert.equal((await run(() => ensureResources(ctx(a)))).error, undefined);
  cidNow = "1".repeat(64);
  assert.equal((await dropOf(ctx(a), a)).rec?.phase, "refused");
  // The copy is still there: kept, and the command fails saying why. Nothing dropped.
  server.calls = [];
  const k = await run(() => prune(ctx(a), { yes: false, dryRun: false, forgetRefused: true }));
  assert.match(k.error?.message ?? "", /^kept 1 refused record of a live worktree whose resource is not confirmed gone/);
  assert.ok(k.out.some((l) => l.startsWith("kept refused db app_feat_login") && l.includes(": app_feat_login still exists;")), k.out.join("\n"));
  assert.deepEqual(server.calls, ["exists app_feat_login"]);
  assert.equal(rec(store, a)?.phase, "refused");
  assert.equal(server.dbs.has("app_feat_login"), true);
  // Another engine: no check is possible, so kept, and nothing runs on it.
  server.dbs.delete("app_feat_login");
  engineNow = "0e0e0e0e-0000-4000-8000-000000000002";
  server.calls = [];
  const e = await run(() => prune(ctx(a), { yes: false, dryRun: false, forgetRefused: true }));
  assert.match(e.error?.message ?? "", /^kept 1 refused record/);
  assert.ok(e.out.some((l) => l.includes("cannot check whether app_feat_login still exists (the Docker engine is not the one the copy was made in")), e.out.join("\n"));
  assert.deepEqual(server.calls, []);
  assert.equal(rec(store, a)?.phase, "refused");
});

test("prune --forget-refused forgets a refused record of a worktree that no longer exists without a server call, and names what may still stand", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {}, { phase: "refused", dropError: "x" });
  copy(store, a, "app_feat_login");
  server.calls = [];
  const f = await run(() => prune(ctx(a, []), { yes: false, dryRun: false, forgetRefused: true }));
  assert.equal(f.error, undefined, f.error?.message);
  assert.deepEqual(server.calls, []);
  assert.equal(rec(store, a), undefined);
  assert.ok(f.out.includes(`forgot refused db app_feat_login (postgres, localhost:5432) of ${a} (worktree no longer exists); nothing was dropped: db app_feat_login (postgres, localhost:5432) may still exist, for a person to drop by hand after checking it`), f.out.join("\n"));
  assert.equal(server.dbs.has("app_feat_login"), true);
});

test("M16: prune --forget-refused --dry-run lists and changes nothing", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {}, { phase: "refused", dropError: "x" });
  const before = fs.readFileSync(path.join(store.dir, "resources.json"), "utf8");
  const d = await run(() => prune(ctx(a, []), { yes: false, dryRun: true, forgetRefused: true }));
  assert.equal(d.error, undefined, d.error?.message);
  assert.equal(fs.readFileSync(path.join(store.dir, "resources.json"), "utf8"), before);
  assert.ok(d.out[0].startsWith("would forget refused db app_feat_login"), d.out.join("\n"));
  assert.equal(d.out.at(-1), "dry run: 1 refused record would be forgotten; nothing was changed");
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

// ---- B1: the role that drops comes from wts.json, never from the record -----------------------

test("B1: a record whose adminEnv was edited (to the source owner's variable) is refused: no drop, no owner credentials to the app", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, { adminEnv: "WTS_T_FROM" });
  copy(store, a, "app_feat_login");
  const reason = "its record names the admin variable WTS_T_FROM, but resources.db.admin is env:WTS_T_ADMIN; wts takes the role that drops only from wts.json";
  const d = await dropOf(ctx(a), a);
  assert.ok(d.err.includes(`refusing to drop app_feat_login of ${a}: ${reason}`), d.err.join("\n"));
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.equal(d.rec?.phase, "refused");

  forge(store, a, { adminEnv: "WTS_T_FROM" }); // ready again: values must not hand out the from credentials
  const v = await run(() => ensureResources(ctx(a)));
  assert.equal(v.error?.message, `resources.db: ${reason}`);
});

test("B1: when wts.json no longer has the resource, the drop waits (failed, record kept) and never reads the record's variable", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, { adminEnv: "WTS_T_FROM" });
  copy(store, a, "app_feat_login");
  const c = ctx(a);
  const d = await dropOf({ ...c, config: { ...c.config, resources: {} } }, a);
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.ok(d.rec?.removing);
  assert.equal(d.rec?.dropError, 'wts.json has no database resource "db" any more; wts takes the role that drops only from its admin. Put resources.db back in wts.json and run `wts prune --yes`, or a person drops app_feat_login and removes the record');
});

test("B2: after wts.json renames db to db2, the worktree starts; remove and prune keep the old db record (no drop without its admin) until wts.json has it again", async () => {
  const { a, store, ctx } = setup();
  forge(store, a, {});
  copy(store, a, "app_feat_login");
  const renamed: CtxWithConfig = {
    ...ctx(a),
    config: parseConfig(JSON.stringify({ resources: { db2: { ...DB, name: "app2_{worktree}" } }, services: { api: { port: 47931, cmd: "x", env: { DATABASE_URL: "{db2.url}" } } } }), "wts.json"),
  };
  const start = await run(() => ensureResources(renamed));
  assert.equal(start.error, undefined, start.error?.message);
  assert.deepEqual(Object.keys(start.value ?? {}), ["db2"]);
  assert.equal(start.value?.db2.url, url("wts_app", PW_ADMIN, "localhost", 5432, "app2_feat_login"));

  server.calls = [];
  const rm = await run(() => dropResources(renamed, a, ["db"]));
  assert.equal(rm.value?.failed[0]?.name, "db");
  assert.deepEqual(server.calls, []);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.ok(readResourceMap(store.dir)[a].db.removing);

  const pr = await run(() => prune({ ...renamed, worktrees: [] }, { yes: true, dryRun: false }));
  assert.match(pr.error!.message, /could not drop db of feat-login/);
  assert.equal(server.dbs.has("app_feat_login"), true);

  const back = await run(() => prune(ctx(a, []), { yes: true, dryRun: false })); // wts.json has db again
  assert.equal(back.error, undefined, back.error?.message);
  assert.equal(server.dbs.has("app_feat_login"), false);
  assert.equal(readResourceMap(store.dir)[a]?.db, undefined);
});

// ---- M3: prune re-checks under the lock ------------------------------------------------------

test("prune --yes does not drop a live worktree's copy whose create finished between the listing and the lock", async () => {
  const { a, b, store, ctx } = setup();
  forge(store, a, {}, { phase: "creating" });
  copy(store, a, "app_feat_login");
  const lock = path.join(store.dir, "resources.lock");
  fs.writeFileSync(lock, String(process.pid)); // a live create holds the lock
  const keep = { log: console.log, error: console.error };
  const out: string[] = [];
  console.log = console.error = (...m: unknown[]) => out.push(m.join(" "));
  let pruning: Promise<void>;
  try {
    pruning = prune(ctx(b), { yes: true, dryRun: false }); // lists now, then waits for the lock
    assert.ok(out.includes(`dropping db app_feat_login (postgres, localhost:5432) of ${a} (left half created)`), out.join("\n"));
    const map = readResourceMap(store.dir);
    map[a].db.phase = "ready"; // the create finishes
    writeResourceMap(store.dir, map);
    fs.rmSync(lock);
    await pruning;
  } finally {
    Object.assign(console, keep);
  }
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.equal(readResourceMap(store.dir)[a].db.phase, "ready");
  assert.ok(!server.calls.some((c) => c.startsWith("dropDatabase")), server.calls.join(","));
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

// ---- a dialect whose snapshot creates the database (mssql RESTORE, slice 13h) ----------------

test("createsBySnapshot: no createDatabase or writeMarker; the snapshot gets the marker and writes it, and the drop gets the checked marker", async () => {
  const { a, store, ctx } = setup();
  const d = DIALECTS.postgres!;
  let dropMarker: string | undefined;
  DIALECTS.postgres = {
    ...d,
    createsBySnapshot: true,
    async snapshot(conn, source, db, t, log, marker) {
      await d.snapshot(conn, source, db, t, log);
      server.dbs.set(db, { marker: marker ?? "no marker was passed" }); // mssql: the clone procedure writes it (7p)
    },
    async dropDatabase(conn, db, opts) {
      dropMarker = opts.marker;
      await d.dropDatabase(conn, db, opts);
    },
  };
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error, undefined, r.error?.message);
  assert.deepEqual(server.calls, ["checkTools", "canDropSource app", "exists app_feat_login", "snapshot app->app_feat_login", "readMarker app_feat_login"]);
  const marker = server.dbs.get("app_feat_login")!.marker!;
  assert.match(marker, new RegExp(`^wts-owner:v1:\{"wts":"${store.id()}"`), "the snapshot was given the marker");
  const drop = await dropOf(ctx(a), a);
  assert.equal(drop.error, undefined, drop.error?.message);
  assert.equal(dropMarker, marker, "the drop is told which marker was checked");
  assert.equal(server.dbs.has("app_feat_login"), false);
});

test("createsBySnapshot: a restore that fails before the database exists records nothing; one left without a marker is refused, never dropped", async () => {
  const { a, store, ctx } = setup();
  const d = DIALECTS.postgres!;
  DIALECTS.postgres = { ...d, createsBySnapshot: true };
  server.fail.snapshot = "RESTORE failed: disk full";
  const r = await run(() => ensureResources(ctx(a)));
  assert.equal(r.error?.message, "resources.db: create failed (RESTORE failed: disk full); the half copy was dropped. Nothing was started.");
  assert.equal(readResourceMap(store.dir)[a], undefined);
  // A restore that left the database behind (RESTORING: no marker can be read): refused, kept.
  DIALECTS.postgres = {
    ...d,
    createsBySnapshot: true,
    async snapshot(conn, source, db, t, log) {
      server.dbs.set(db, { marker: null });
      await d.snapshot(conn, source, db, t, log);
    },
  };
  const left = await run(() => ensureResources(ctx(a)));
  assert.match(left.error!.message, /the half copy could not be dropped \(no wts marker in it\)/);
  assert.equal(server.dbs.has("app_feat_login"), true);
  assert.equal(readResourceMap(store.dir)[a].db.phase, "refused");
  assert.ok(!server.calls.some((c) => c.startsWith("dropDatabase")), server.calls.join(","));
});
