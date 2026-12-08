import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseConfig } from "../src/config.js";
import { WtsError } from "../src/errors.js";
import { Store } from "../src/state.js";
import { liveSharer, neededKeys, parseValueLine, parseValues, pruneTargets, readResourceMap, recordsOf, type ResourceMap } from "../src/resources.js";
import { ensureResources, prune, removeWorktree } from "../src/commands/resources.js";
import { envCommand, serviceEnv, worktreeVars } from "../src/commands/env.js";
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

test("the first wts env --dotenv of a worktree prints only the dotenv lines on stdout (create's progress goes to stderr)", async () => {
  const { a, ctx } = setup();
  const out: string[] = [];
  const err: string[] = [];
  const saved = { log: console.log, error: console.error };
  console.log = (m: string) => out.push(m);
  console.error = (m: string) => err.push(m);
  try {
    await envCommand(ctx(a), "web", { dotenv: true });
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(err.some((l) => /^creating box for wt-a/.test(l)), err.join(" | "));
  const lines = out.join("\n").split("\n");
  assert.ok(lines.every((l) => /^[A-Z_]+=/.test(l)), lines.join(" | "));
  assert.ok(lines.includes("TOKEN=abc"));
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

  await assert.rejects(quiet(() => prune(ctx(a), { yes: true, dryRun: false })), /could not drop box of wt-a/);
  fs.rmSync(path.join(root, "fail-drop"));
  await quiet(() => prune(ctx(a), { yes: true, dryRun: false }));
  assert.deepEqual(readResourceMap(ctx(a).store.dir), {});
  assert.ok(!fs.existsSync(path.join(root, "made", "wt-a")));
});

test("prune drops the resources of a worktree that no longer exists, from another worktree", async () => {
  const { root, a, b, ctx } = setup();
  await quiet(() => ensureResources(ctx(a)));
  await quiet(() => ensureResources(ctx(b)));
  fs.writeFileSync(path.join(ctx(a).store.dir, "ports.json"), JSON.stringify({ [a]: { web: 47912 }, [b]: { web: 47913 } }));
  fs.rmSync(b, { recursive: true, force: true }); // deleted without wts remove

  await quiet(() => prune(ctx(a, [a]), { yes: false, dryRun: true }));
  assert.ok(fs.existsSync(path.join(root, "made", "wt-b")), "dry run drops nothing");

  await quiet(() => prune(ctx(a, [a]), { yes: true, dryRun: false }));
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

test("live sharer: same values or same drop command in another live worktree", () => {
  const rec = (values: Record<string, string>) => ({ values, dir: ".", drop: "drop {worktree}", createdAt: "t" });
  const map: ResourceMap = {
    "C:/old/wt-c": { db: rec({ url: "db_wt-c" }), box: rec({}) },
    "C:/new/wt-c": { db: rec({ url: "db_wt-c" }), box: rec({}) },
    "C:/x/other": { db: rec({ url: "db_other" }), box: rec({}) },
  };
  const dropOf = (wt: string) => `drop ${path.win32.basename(wt)}`;
  assert.equal(liveSharer(map, "C:/old/wt-c", "db", ["C:/new/wt-c", "C:/x/other"], dropOf), "C:/new/wt-c"); // same values
  assert.equal(liveSharer(map, "C:/old/wt-c", "box", ["c:\\new\\wt-c"], dropOf), "c:\\new\\wt-c"); // no values, same drop command
  assert.equal(liveSharer(map, "C:/old/wt-c", "db", ["C:/x/other"], dropOf), null);
  assert.equal(liveSharer(map, "C:/old/wt-c", "db", ["C:/old/wt-c"], dropOf), null, "itself does not count");
});

test("prune does not drop a resource that a live worktree with the same folder name uses", async () => {
  const { root, ctx } = setup();
  // wt-c at one path, deleted outside wts; a new wt-c at another path gets the same folder (made/wt-c).
  const oldC = path.join(root, "old", "wt-c");
  const newC = path.join(root, "new", "wt-c");
  for (const wt of [oldC, newC]) {
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, "res.cjs"), SCRIPT.replace('path.resolve(__dirname, "..")', `${JSON.stringify(root)}`));
  }
  await quiet(() => ensureResources(ctx(oldC, [oldC, newC])));
  fs.rmSync(oldC, { recursive: true, force: true });
  await quiet(() => ensureResources(ctx(newC, [newC])));
  assert.equal(recordsOf(readResourceMap(ctx(newC).store.dir), oldC).box.values.path, recordsOf(readResourceMap(ctx(newC).store.dir), newC).box.values.path);

  const warnings: string[] = [];
  const lines: string[] = [];
  const saved = { log: console.log, error: console.error };
  console.log = (m: string) => lines.push(m);
  console.error = (m: string) => warnings.push(m);
  try {
    await prune(ctx(newC, [newC]), { yes: false, dryRun: true });
    assert.ok(lines.some((l) => /^would keep box of .*old.wt-c .*another live worktree uses the same/.test(l)), lines.join(" | "));
    assert.ok(!lines.some((l) => /would drop/.test(l)), lines.join(" | "));
    await prune(ctx(newC, [newC]), { yes: true, dryRun: false });
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(fs.existsSync(path.join(root, "made", "wt-c")), "the live worktree keeps its folder");
  assert.deepEqual(Object.keys(readResourceMap(ctx(newC).store.dir)), [newC], "the vanished worktree's record is forgotten");
  assert.ok(warnings.some((w) => /not dropping box of wt-c: the live worktree .*new.wt-c uses the same box/.test(w)), warnings.join(" | "));
});

test("remove --delete-worktree refuses a worktree with changes before stopping or dropping anything", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wts-res-git-"));
  const main = path.join(root, "main");
  const wtD = path.join(root, "wt-d");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=dev", "-c", "user.email=dev@example.com", ...args], { cwd, stdio: "pipe" });
  fs.mkdirSync(main);
  git(main, "init", "-q");
  fs.writeFileSync(path.join(main, "res.cjs"), SCRIPT);
  git(main, "add", "res.cjs");
  git(main, "commit", "-q", "-m", "init");
  git(main, "worktree", "add", "-q", wtD);
  const store = new Store(path.join(root, "store"));
  const config = parseConfig(JSON.stringify(CONFIG), "wts.json");
  const ctx = (current: string): CtxWithConfig => ({ current, worktrees: [main, wtD], store, config });

  await quiet(() => ensureResources(ctx(wtD)));
  fs.writeFileSync(path.join(wtD, "notes.txt"), "work in progress"); // untracked: git would refuse

  await assert.rejects(
    quiet(() => removeWorktree(ctx(main), "wt-d", { force: false, deleteWorktree: true })),
    (e: unknown) => e instanceof WtsError && e.exitCode === 2 && /1 changed or untracked file\(s\).*nothing was stopped or dropped/s.test(e.message) && /notes\.txt/.test(e.message),
  );
  assert.ok(fs.existsSync(path.join(root, "made", "wt-d")), "the resource is not dropped");
  assert.ok(recordsOf(readResourceMap(store.dir), wtD).box, "and still recorded");

  fs.rmSync(path.join(wtD, "notes.txt"));
  await quiet(() => removeWorktree(ctx(main), "wt-d", { force: false, deleteWorktree: true }));
  assert.ok(!fs.existsSync(path.join(root, "made", "wt-d")), "dropped once git can delete the worktree");
  assert.ok(!fs.existsSync(wtD), "the git worktree is deleted");
  assert.deepEqual(readResourceMap(store.dir), {});
});

test("a damaged resources.json stops create, env and prune with a clear message and is left as it is", async () => {
  const { root, a, b, ctx } = setup();
  await quiet(() => ensureResources(ctx(b)));
  const file = path.join(ctx(a).store.dir, "resources.json");
  const whole = fs.readFileSync(file, "utf8");
  assert.ok(!fs.readdirSync(ctx(a).store.dir).some((f) => f.endsWith(".tmp")), "the write leaves no temporary file");
  const cut = whole.slice(0, Math.floor(whole.length / 2)); // a write cut short
  fs.writeFileSync(file, cut);
  const damaged = (e: unknown) => e instanceof WtsError && e.exitCode === 1 && e.message.includes(file) && /damaged.*left it as it is/s.test(e.message);
  await assert.rejects(quiet(() => ensureResources(ctx(a))), damaged);
  await assert.rejects(quiet(() => envCommand(ctx(a), "web", { dotenv: true })), damaged);
  await assert.rejects(quiet(() => prune(ctx(a, [a]), { yes: true, dryRun: false })), damaged);
  assert.equal(fs.readFileSync(file, "utf8"), cut, "the file is untouched");
  assert.deepEqual(creates(root), ["wt-b"], "no create ran for wt-a");
  fs.writeFileSync(file, "[]");
  await assert.rejects(quiet(() => ensureResources(ctx(a))), /not a JSON object/);
});

test("a lock file whose pid is not written yet is busy, not stale; an old empty one is stale", async () => {
  const { root, a, ctx } = setup();
  const lock = path.join(ctx(a).store.dir, "resources.lock");
  fs.writeFileSync(lock, ""); // another wts has just created it and not yet written its pid
  let done = false;
  const run = quiet(() => ensureResources(ctx(a))).then((v) => ((done = true), v));
  await sleep(1200);
  assert.equal(done, false, "it waits");
  assert.deepEqual(creates(root), [], "and does not create while the other wts holds the lock");
  assert.ok(fs.existsSync(lock), "and does not delete the other wts's lock");
  fs.rmSync(lock);
  await run;
  assert.equal(creates(root).length, 1);

  const { root: root2, a: a2, ctx: ctx2 } = setup();
  const lock2 = path.join(ctx2(a2).store.dir, "resources.lock");
  fs.writeFileSync(lock2, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock2, old, old); // left empty by a wts that died
  await quiet(() => ensureResources(ctx2(a2)));
  assert.equal(creates(root2).length, 1);
  assert.ok(!fs.existsSync(lock2), "released after");
});

test("a create that exits 0 without a value wts.json uses fails: nothing recorded, the message names the key", async () => {
  const { root, a, ctx } = setup();
  assert.deepEqual(neededKeys(ctx(a).config, "box"), ["path", "token"]);
  const config = parseConfig(JSON.stringify({ ...CONFIG, services: { web: { ...CONFIG.services.web, env: { URL: "{box.url}", DIR: "{box.path}" } } } }), "wts.json");
  assert.deepEqual(neededKeys(config, "box"), ["path", "url"]);
  const c = { ...ctx(a), config };
  await assert.rejects(quiet(() => ensureResources(c)), (e: unknown) => {
    assert.ok(e instanceof WtsError && e.exitCode === 1);
    assert.match(e.message, /resources\.box\.create exited 0 but printed no url= line/);
    assert.match(e.message, /it printed path, token/);
    assert.match(e.message, /Nothing was recorded or started/);
    return true;
  });
  assert.deepEqual(readResourceMap(c.store.dir), {}, "nothing recorded");
  await assert.rejects(quiet(() => ensureResources(c)), /printed no url=/);
  assert.equal(creates(root).length, 2, "create runs again on the next try");
});
