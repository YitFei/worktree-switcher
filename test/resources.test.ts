import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { WtsError } from "../src/errors.js";
import { Store } from "../src/state.js";
import { parseValueLine, parseValues, pruneTargets, readResourceMap, recordsOf, type ResourceMap } from "../src/resources.js";
import { ensureResources, prune, removeWorktree } from "../src/commands/resources.js";
import { serviceEnv, worktreeVars } from "../src/commands/env.js";
import type { CtxWithConfig } from "../src/context.js";

// A resource script like a project's own: a folder per worktree under <root>/made, path=<folder>
// on stdout. Files in <root> make it fail (fail-create, fail-drop) or hang (slow-create).
const SCRIPT = `const fs = require("fs"), path = require("path");
const root = path.resolve(__dirname, "..");
const [action, arg] = process.argv.slice(2);
if (action === "create") {
  fs.appendFileSync(path.join(root, "creates.log"), arg + "\\n");
  if (fs.existsSync(path.join(root, "slow-create"))) setTimeout(() => {}, 60000);
  else if (fs.existsSync(path.join(root, "fail-create"))) { console.error("cannot reach the server"); process.exit(3); }
  else {
    const dir = path.join(root, "made", arg);
    fs.mkdirSync(dir, { recursive: true });
    console.log("making " + dir);
    console.log("path=" + dir);
    console.log("token = abc");
  }
} else if (action === "drop") {
  if (fs.existsSync(path.join(root, "fail-drop"))) { console.error("database is in use"); process.exit(4); }
  fs.rmSync(arg, { recursive: true, force: true });
}
`;

const CONFIG = {
  readyTimeoutSec: 5,
  resources: { box: { create: "node res.cjs create {worktree}", drop: 'node res.cjs drop "{box.path}"', timeoutSec: 3 } },
  services: { web: { port: 47911, cmd: "node web.cjs", env: { DATA_DIR: "{box.path}", TOKEN: "{box.token}", PORT: "{self.port}" } } },
};

/** A repo store and two worktree folders (wt-a, wt-b), each with the resource script. */
function setup(): { root: string; ctx: (current: string, worktrees?: string[]) => CtxWithConfig; a: string; b: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wts-res-"));
  const a = path.join(root, "wt-a");
  const b = path.join(root, "wt-b");
  for (const wt of [a, b]) {
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, "res.cjs"), SCRIPT);
  }
  const store = new Store(path.join(root, "git-common"));
  const config = parseConfig(JSON.stringify(CONFIG), "wts.json");
  return { root, a, b, ctx: (current, worktrees = [a, b]) => ({ current, worktrees, store, config }) };
}

const creates = (root: string) => (fs.existsSync(path.join(root, "creates.log")) ? fs.readFileSync(path.join(root, "creates.log"), "utf8").split("\n").filter(Boolean) : []);

/** Run with console output silenced (the commands print progress). */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

test("create output: NAME=value lines are values, other lines are output", () => {
  assert.deepEqual(parseValueLine("path=C:\\tmp\\x"), { name: "path", value: "C:\\tmp\\x" });
  assert.deepEqual(parseValueLine("url=postgres://u@h/db?a=b"), { name: "url", value: "postgres://u@h/db?a=b" });
  assert.deepEqual(parseValueLine("token = abc"), { name: "token", value: "abc" });
  for (const line of ["making C:\\tmp\\x", "=x", "1st=x", "my-name=x", "", "CREATE DATABASE"]) assert.equal(parseValueLine(line), null, line);
  assert.deepEqual(parseValues("making\r\npath=a\r\nurl=b\npath=c\n"), { path: "c", url: "b" });
});

test("wts.json resources: create may use {worktree}, drop also its own values; env may use any resource value", () => {
  const c = parseConfig(JSON.stringify(CONFIG), "wts.json");
  assert.deepEqual(c.resources.box, { dir: ".", create: CONFIG.resources.box.create, drop: CONFIG.resources.box.drop, timeoutSec: 3 });
  assert.equal(parseConfig(JSON.stringify({ ...CONFIG, resources: { box: { create: "a", drop: "b" } } }), "wts.json").resources.box.timeoutSec, 300);

  const res = (box: object) => JSON.stringify({ ...CONFIG, resources: { box } });
  const bad: [string, RegExp][] = [
    [res({ create: "x {box.path}", drop: "y" }), /resources\.box\.create: unknown token \{box\.path\}/],
    [res({ create: "x", drop: "y {other.path}" }), /resources\.box\.drop: unknown token \{other\.path\}/],
    [res({ create: "x {self.port}", drop: "y" }), /resources\.box\.create: .*only allowed in a service's env/],
    [res({ create: "x {web.port}", drop: "y" }), /resources\.box\.create: unknown token \{web\.port\}/],
    [res({ create: "x" }), /resources\.box\.drop must be a non-empty command/],
    [res({ create: " ", drop: "y" }), /resources\.box\.create must be a non-empty command/],
    [res({ create: "x", drop: "y", timeoutSec: 0 }), /timeoutSec must be a positive number/],
    [JSON.stringify({ ...CONFIG, resources: { web: { create: "x", drop: "y" } } }), /a service has the same name/],
    [JSON.stringify({ ...CONFIG, resources: { "my-db": { create: "x", drop: "y" } } }), /a resource name is letters/],
    [JSON.stringify({ ...CONFIG, resources: [] }), /resources must be an object/],
    [JSON.stringify({ ...CONFIG, services: { web: { port: 1, cmd: "x", env: { A: "{box.path}", B: "{nope.path}" } } } }), /services\.web\.env\.B: unknown token \{nope\.path\}: no service or resource "nope"/],
  ];
  for (const [text, re] of bad) {
    assert.throws(() => parseConfig(text, "wts.json"), (e: unknown) => e instanceof WtsError && re.test(e.message), text);
  }
});

test("create runs once per worktree, before the services; its values reach the env", async () => {
  const { root, a, b, ctx } = setup();
  const vars = await quiet(() => worktreeVars(ctx(a)));
  assert.equal(vars.resources?.box.path, path.join(root, "made", "wt-a"));
  assert.ok(fs.existsSync(path.join(root, "made", "wt-a")));
  assert.deepEqual(serviceEnv(ctx(a), "web", vars), { DATA_DIR: path.join(root, "made", "wt-a"), TOKEN: "abc", PORT: "47911" });

  await quiet(() => ensureResources(ctx(a))); // already there: not run again
  await quiet(() => ensureResources(ctx(b))); // another worktree: its own
  assert.deepEqual(creates(root), ["wt-a", "wt-b"]);
  assert.equal(recordsOf(readResourceMap(ctx(a).store.dir), b).box.values.path, path.join(root, "made", "wt-b"));
});

test("a failed create stops the start with a clear message and records nothing", async () => {
  const { root, a, ctx } = setup();
  fs.writeFileSync(path.join(root, "fail-create"), "");
  await assert.rejects(
    quiet(() => worktreeVars(ctx(a))),
    (e: unknown) => e instanceof WtsError && /resources\.box\.create failed \(exit code 3\): node res\.cjs create wt-a/.test(e.message) && /Nothing was started/.test(e.message),
  );
  assert.deepEqual(readResourceMap(ctx(a).store.dir), {});

  fs.rmSync(path.join(root, "fail-create"));
  fs.writeFileSync(path.join(root, "slow-create"), "");
  await assert.rejects(quiet(() => ensureResources(ctx(a))), /stopped after 3s \(resources\.box\.timeoutSec\)/);
  assert.deepEqual(readResourceMap(ctx(a).store.dir), {});
});

test("remove drops the resources and forgets them; a failed drop waits for prune", async () => {
  const { root, a, b, ctx } = setup();
  await quiet(() => ensureResources(ctx(a)));
  await quiet(() => ensureResources(ctx(b)));

  await quiet(() => removeWorktree(ctx(a), "wt-b", { force: false, deleteWorktree: false }));
  assert.ok(!fs.existsSync(path.join(root, "made", "wt-b")));
  assert.deepEqual(Object.keys(readResourceMap(ctx(a).store.dir)), [a]);

  fs.writeFileSync(path.join(root, "fail-drop"), "");
  await assert.rejects(quiet(() => removeWorktree(ctx(a), undefined, { force: false, deleteWorktree: false })), /box could not be dropped; it stays recorded and `wts prune` tries again/);
  const rec = recordsOf(readResourceMap(ctx(a).store.dir), a).box;
  assert.ok(rec.removing);
  assert.equal(rec.dropError, "exit code 4");
  assert.ok(fs.existsSync(path.join(root, "made", "wt-a")));
  // The worktree cannot start on a resource that is half removed.
  await assert.rejects(quiet(() => ensureResources(ctx(a))), /waiting for `wts prune`/);

  await assert.rejects(quiet(() => prune(ctx(a), { dryRun: false })), /could not drop box of wt-a/);
  fs.rmSync(path.join(root, "fail-drop"));
  await quiet(() => prune(ctx(a), { dryRun: false }));
  assert.deepEqual(readResourceMap(ctx(a).store.dir), {});
  assert.ok(!fs.existsSync(path.join(root, "made", "wt-a")));
});

test("prune drops the resources of a worktree that no longer exists, from another worktree", async () => {
  const { root, a, b, ctx } = setup();
  await quiet(() => ensureResources(ctx(a)));
  await quiet(() => ensureResources(ctx(b)));
  fs.writeFileSync(path.join(ctx(a).store.dir, "ports.json"), JSON.stringify({ [a]: { web: 47912 }, [b]: { web: 47913 } }));
  fs.rmSync(b, { recursive: true, force: true }); // deleted without wts remove

  await quiet(() => prune(ctx(a, [a]), { dryRun: true }));
  assert.ok(fs.existsSync(path.join(root, "made", "wt-b")), "dry run drops nothing");

  await quiet(() => prune(ctx(a, [a]), { dryRun: false }));
  assert.ok(!fs.existsSync(path.join(root, "made", "wt-b")), "drop ran from wt-a's copy of the script");
  assert.ok(fs.existsSync(path.join(root, "made", "wt-a")), "the live worktree keeps its resource");
  assert.deepEqual(Object.keys(readResourceMap(ctx(a).store.dir)), [a]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(ctx(a).store.dir, "ports.json"), "utf8"))), [a]);
});

test("prune targets: vanished worktrees and drops left by remove", () => {
  const rec = { values: {}, dir: ".", drop: "x", createdAt: "t" };
  const map: ResourceMap = {
    "C:\\wt\\a": { db: rec, files: { ...rec, removing: "t" } },
    "C:\\wt\\gone": { db: rec, files: rec },
    "C:\\wt\\b": { db: rec },
  };
  assert.deepEqual(pruneTargets(map, ["c:/wt/a", "C:\\wt\\b"]), [
    { worktree: "C:\\wt\\a", resources: ["files"], vanished: false },
    { worktree: "C:\\wt\\gone", resources: ["db", "files"], vanished: true },
  ]);
  assert.deepEqual(pruneTargets({}, []), []);
});
