import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { splitArgv } from "../src/args.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("wts env: the command is found with or without the first -- (PowerShell removes it)", () => {
  // cmd.exe and POSIX shells pass the start hint's -- on.
  assert.deepEqual(splitArgv(["env", "api", "--", "node", "api.cjs"]), { argv: ["env", "api"], run: ["node", "api.cjs"] });
  // PowerShell through npm's wts.ps1: the first -- never arrives.
  assert.deepEqual(splitArgv(["env", "api", "node", "api.cjs"]), { argv: ["env", "api"], run: ["node", "api.cjs"] });
  // The vite hint `wts env web -- npm run dev -- --port 5175 --strictPort`, both ways: the second -- belongs to npm.
  const npm = ["npm", "run", "dev", "--", "--port", "5175", "--strictPort"];
  assert.deepEqual(splitArgv(["env", "web", "--", ...npm]), { argv: ["env", "web"], run: npm });
  assert.deepEqual(splitArgv(["env", "web", ...npm]), { argv: ["env", "web"], run: npm });
  // Flags of the command are the command's, not wts's.
  assert.deepEqual(splitArgv(["env", "api", "node", "-e", "console.log(1)"]), { argv: ["env", "api"], run: ["node", "-e", "console.log(1)"] });
  // wts env's own options stay wts's.
  assert.deepEqual(splitArgv(["env", "web", "--dotenv"]), { argv: ["env", "web", "--dotenv"] });
  assert.deepEqual(splitArgv(["env"]), { argv: ["env"] });
  assert.deepEqual(splitArgv(["env", "--", "node"]), { argv: ["env"], run: ["node"] }); // no service: envCommand refuses
  assert.deepEqual(splitArgv(["env", "api", "--"]), { argv: ["env", "api"], run: [] }); // nothing to run: refused
  // Other commands are parsed as they are.
  assert.deepEqual(splitArgv(["logs", "api", "-n", "5"]), { argv: ["logs", "api", "-n", "5"] });
  assert.deepEqual(splitArgv(["status", "--", "env", "x"]), { argv: ["status", "--", "env", "x"] });
});

/** A git repo with a proxy-mode service `api` in `svc/`, and a HOME of its own (wts remembers repos there). */
function repo(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wts-args-"));
  execFileSync("git", ["init", "-q", dir]);
  fs.mkdirSync(path.join(dir, "svc"));
  const config = { mode: "proxy", services: { api: { dir: "svc", port: 47821, targets: "47822-47830", env: { PORT: "{self.port}", WHO: "{worktree}" } } } };
  fs.writeFileSync(path.join(dir, "wts.json"), JSON.stringify(config));
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  return { dir, env: { ...process.env, USERPROFILE: home, HOME: home } };
}

test("wts env runs the command in the service's dir with its env, whether the -- arrived or not; it never exits 0 without running it", () => {
  const { dir, env } = repo();
  const script = "console.log(JSON.stringify({ cwd: process.cwd(), port: process.env.PORT, who: process.env.WHO, args: process.argv.slice(1) }))";
  for (const dashes of [["--"], []]) {
    const r = spawnSync(process.execPath, [CLI, "env", "api", ...dashes, process.execPath, "-e", script, "two words", "--flag"], { cwd: dir, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    assert.equal(fs.realpathSync.native(out.cwd), fs.realpathSync.native(path.join(dir, "svc"))); // native: CI temp paths are 8.3 short names
    assert.equal(out.port, "47822");
    assert.equal(out.who, path.basename(dir));
    assert.deepEqual(out.args, ["two words", "--flag"]);
  }
  const failing = spawnSync(process.execPath, [CLI, "env", "api", process.execPath, "-e", "process.exit(7)"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(failing.status, 7, "the command's exit code, not a silent 0");
});
