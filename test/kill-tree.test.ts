// POSIX killTree (slice 13f): the database tools run on Linux in the CI `db` job, and a tool that
// times out must not leave its children running. The tree walk is pure and tested everywhere; the
// real kills run on Linux and macOS only (the Windows branch is taskkill, unchanged).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { test } from "node:test";
import { descendants, killTreePosix, psTable, type ProcessTable } from "../src/platform/posix.js";
import { tools } from "../src/db/run-tool.js";

const posix = process.platform !== "win32";

test("descendants: the root, then children and grandchildren; other processes and cycles are left out", () => {
  const table: ProcessTable = new Map([
    [10, 1],
    [11, 10],
    [12, 10],
    [13, 11],
    [20, 1],
    [21, 20],
    [30, 31], // a cycle outside the tree
    [31, 30],
  ]);
  assert.deepEqual(descendants(10, table), [10, 11, 12, 13]);
  assert.deepEqual(descendants(99, table), [99]);
  assert.deepEqual(descendants(30, table), [30, 31]);
});

test("killTreePosix: a table that cannot be read still kills the process itself; a gone pid does not throw", { skip: !posix && "POSIX only" }, async () => {
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  const exited = new Promise<NodeJS.Signals | null>((r) => child.on("exit", (_c, sig) => r(sig)));
  killTreePosix(child.pid!, () => {
    throw new Error("no ps");
  });
  assert.equal(await exited, "SIGKILL");
  assert.doesNotThrow(() => killTreePosix(child.pid!)); // already gone
});

/** Pids (not zombies) that are alive now among `pids`. */
function alive(pids: number[]): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,stat="], { encoding: "utf8" });
  const live = new Set(
    out
      .split("\n")
      .map((l) => /^\s*(\d+)\s+(\S+)/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null && !m[2].startsWith("Z"))
      .map((m) => Number(m[1])),
  );
  return pids.filter((p) => live.has(p));
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

/** A shell with two children (a sleep and a shell) and a grandchild (a sleep), all sleeping; resolves with every pid once they run. */
async function startTree(): Promise<{ root: number; all: number[]; exited: Promise<unknown> }> {
  const child = spawn("sh", ["-c", 'sleep 300 & sh -c "sleep 300 & wait" & wait'], { stdio: "ignore" });
  const exited = new Promise((r) => child.on("exit", r));
  // The shell, its sleep, the inner shell and the inner sleep: four processes.
  let all: number[] = [];
  const started = await until(() => (all = descendants(child.pid!, psTable())).length >= 4, 5000);
  if (!started) killTreePosix(child.pid!); // never leave sleeping processes behind (they hold the test runner open)
  assert.ok(started, `the tree started (${all.join(",")})`);
  return { root: child.pid!, all, exited };
}

test("killTreePosix: the process, its children and its grandchildren are gone", { skip: !posix && "POSIX only" }, async () => {
  const { root, all, exited } = await startTree();
  assert.equal(alive(all).length, all.length, "every process of the tree runs before the kill");
  killTreePosix(root);
  await exited;
  assert.ok(await until(() => alive(all).length === 0, 5000), `still running after killTree: ${alive(all).join(",")}`);
});

test("killTreePosix leaves other processes alone", { skip: !posix && "POSIX only" }, async () => {
  const a = await startTree();
  const b = await startTree();
  killTreePosix(a.root);
  await a.exited;
  assert.ok(await until(() => alive(a.all).length === 0, 5000));
  assert.equal(alive(b.all).length, b.all.length, "the other tree still runs");
  killTreePosix(b.root);
  await b.exited;
});

test("tools.run: a tool that times out is stopped with its whole tree (killTree on POSIX)", { skip: !posix && "POSIX only" }, async () => {
  const marker = `wts-kill-tree-${process.pid}-${Date.now()}`;
  // The child shell and its child (node, a great-grandchild of wts) carry a unique argument, so they can be found after the kill.
  const call = { argv: ["sh", "-c", `sh -c 'node -e "setInterval(() => {}, 1000)" ${marker}; : ${marker}' & wait`] };
  const left = () => execFileSync("ps", ["-A", "-o", "stat=,args="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(marker) && !/^\s*Z/.test(l) && !l.includes("ps -A"));
  const started = Date.now();
  const run = tools.run(call, 3);
  assert.ok(await until(() => left().length >= 2, 2500), `the inner shell and node run before the timeout (${left().join(" / ")})`);
  await assert.rejects(run, /stopped after 3s/);
  assert.ok(Date.now() - started < 10_000, "run returned soon after the timeout");
  assert.ok(await until(() => left().length === 0, 5000), `left running: ${left().join(" / ")}`);
});
