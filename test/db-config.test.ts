import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { kindOf, parseConfig } from "../src/config.js";
import { WtsError } from "../src/errors.js";
import { Store } from "../src/state.js";
import { ensureResources } from "../src/commands/resources.js";
import { neededKeys } from "../src/resources.js";
import { DIALECTS } from "../src/db/dialect.js";

const DB = { type: "postgres", from: "env:DEV_DB_URL", name: "app_{worktree}" };
const SERVICES = { api: { port: 47921, cmd: "node api.cjs", env: { DATABASE_URL: "{db.url}" } } };

const text = (db: object, services: object = SERVICES) => JSON.stringify({ resources: { db }, services });

/** parseConfig must throw a WtsError with exactly `message`. */
function refuses(json: string, message: string): void {
  assert.throws(
    () => parseConfig(json, "wts.json"),
    (e: unknown) => {
      assert.ok(e instanceof WtsError, String(e));
      assert.equal(e.message, message);
      return true;
    },
    json,
  );
}

test("a typed resource loads with the defaults of section 8", () => {
  const c = parseConfig(text(DB), "wts.json");
  assert.deepEqual(c.resources.db, {
    type: "postgres",
    from: "env:DEV_DB_URL",
    name: "app_{worktree}",
    admin: "env:DEV_DB_URL",
    dockerPort: 5432,
    allowHosts: [],
    guard: "server",
    timeoutSec: 900,
  });
  assert.equal(kindOf(c.resources.db), "database");
  const full = { ...DB, type: "mysql", name: "wt_{worktree}_app", admin: "env:WTS_DB_URL", docker: "dev-mysql", dockerPort: 13306, allowHosts: ["db"], guard: "wts", timeoutSec: 60 };
  assert.deepEqual(parseConfig(text(full), "wts.json").resources.db, full);
  assert.equal((parseConfig(text({ ...DB, type: "mssql" }), "wts.json").resources.db as { dockerPort: number }).dockerPort, 1433);
  assert.equal((parseConfig(text({ ...DB, type: "mysql" }), "wts.json").resources.db as { dockerPort: number }).dockerPort, 3306);
});

test("a resource without type is still a command resource", () => {
  const c = parseConfig(JSON.stringify({ resources: { box: { create: "a", drop: "b" } }, services: { web: { port: 1, cmd: "x" } } }), "wts.json");
  assert.equal(kindOf(c.resources.box), "command");
  assert.deepEqual(c.resources.box, { dir: ".", create: "a", drop: "b", timeoutSec: 300 });
});

test("section 8 load-time errors, word for word", () => {
  const cases: [string, string][] = [
    [text({ ...DB, type: "postgresql" }), 'wts.json: resources.db.type must be "postgres", "mssql" or "mysql" (leave it out for a resource with create and drop)'],
    [text({ ...DB, create: "x" }), "wts.json: resources.db: a resource with a type has no create, drop or dir; remove them or remove type"],
    [text({ ...DB, drop: "x" }), "wts.json: resources.db: a resource with a type has no create, drop or dir; remove them or remove type"],
    [text({ ...DB, dir: "." }), "wts.json: resources.db: a resource with a type has no create, drop or dir; remove them or remove type"],
    [text({ ...DB, from: "postgresql://app:secret@localhost/app" }), 'wts.json: resources.db.from must be "env:NAME" (a connection string in wts.json would put its password in git)'],
    [text({ type: "postgres", name: "app_{worktree}" }), 'wts.json: resources.db.from must be "env:NAME" (a connection string in wts.json would put its password in git)'],
    [text({ ...DB, admin: "postgresql://wts:secret@localhost/app" }), 'wts.json: resources.db.admin must be "env:NAME"'],
    [text({ ...DB, name: "app" }), 'wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"'],
    [text({ type: "postgres", from: "env:DEV_DB_URL" }), 'wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"'],
    [text({ ...DB, name: "app_{branch}" }), "wts.json: resources.db.name: unknown token {branch}; use {worktree}"],
    [text({ ...DB, name: "app-{worktree}" }), "wts.json: resources.db.name: outside {worktree} only a-z, 0-9 and _ (database names are folded to lower case)"],
    [text({ ...DB, name: "App_{worktree}" }), "wts.json: resources.db.name: outside {worktree} only a-z, 0-9 and _ (database names are folded to lower case)"],
    [text({ ...DB, dockerPort: 0 }), "wts.json: resources.db.dockerPort must be an integer 1-65535"],
    [text({ ...DB, dockerPort: "5432" }), "wts.json: resources.db.dockerPort must be an integer 1-65535"],
    [text({ ...DB, allowHosts: "db" }), "wts.json: resources.db.allowHosts must be an array of host names"],
    [text({ ...DB, allowHosts: ["db", 1] }), "wts.json: resources.db.allowHosts must be an array of host names"],
    [text({ ...DB, guard: "none" }), 'wts.json: resources.db.guard must be "server" or "wts"'],
    [
      text(DB, { api: { port: 47921, cmd: "node api.cjs", env: { DATABASE_URL: "{db.urll}" } } }),
      'wts.json: services.api.env.DATABASE_URL: unknown token {db.urll}: resource "db" provides name, host, port, user, url, dotnet',
    ],
  ];
  for (const [json, message] of cases) refuses(json, message);
});

test("every value a database resource provides is accepted in a service's env", () => {
  const env = { A: "{db.name}", B: "{db.host}", C: "{db.port}", D: "{db.user}", E: "{db.url}", F: "{db.dotnet}" };
  assert.deepEqual(parseConfig(text(DB, { api: { port: 47921, cmd: "x", env } }), "wts.json").services.api.env, env);
});

test("neededKeys of a database resource come from the services' env only", () => {
  const c = parseConfig(text(DB, { api: { port: 47921, cmd: "x", env: { U: "{db.url}", N: "{db.name}" } } }), "wts.json");
  assert.deepEqual(neededKeys(c, "db").sort(), ["name", "url"]);
});

test("a database type without a dialect: the first start refuses and records nothing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wts-dbcfg-"));
  const store = new Store(path.join(root, "git-common"));
  // Every type has a dialect since 13h, so one is taken out of the registry for this test only.
  const config = parseConfig(text({ ...DB, type: "mssql" }), "wts.json");
  const mssql = DIALECTS.mssql;
  delete DIALECTS.mssql;
  try {
    await assert.rejects(ensureResources({ current: root, worktrees: [root], store, config }), (e: unknown) => {
      assert.ok(e instanceof WtsError);
      assert.equal(e.message, "resources.db: mssql databases are not supported by this version of wts yet");
      return true;
    });
  } finally {
    DIALECTS.mssql = mssql;
  }
  assert.equal(fs.existsSync(path.join(store.dir, "resources.json")), false);
});
