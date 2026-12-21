import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCommand, commandDir, decide } from "../src/hook.js";

test("dev-server commands and lock overrides are blocked", () => {
  const blocked = [
    "npm run dev",
    "npm run dev -- --strictPort",
    "cd frontend && npm run dev",
    "pnpm dev",
    "yarn dev",
    "npm start",
    "npm run start",
    "npx vite",
    "vite",
    "vite --port 5174",
    "next dev",
    "dotnet run --project MyApp.API",
    "dotnet watch run",
    "wts switch --force",
    "wts unlock --force",
  ];
  for (const cmd of blocked) assert.ok(checkCommand(cmd), `should block: ${cmd}`);
});

test("builds, tests and normal wts use are allowed", () => {
  const allowed = [
    "npm test",
    "npm run build",
    "npm install",
    "vite build",
    "npx vite build",
    "cat vite.config.ts",
    "dotnet build",
    "dotnet test",
    "dotnet watch test",
    "wts switch",
    "wts status",
  ];
  for (const cmd of allowed) assert.equal(checkCommand(cmd), null, `should allow: ${cmd}`);
});

test("one-shot commands named in wts.json are allowed through wts env; servers stay blocked", () => {
  // ttk-central's case: its api service lists its migrate run
  const oneShot = { api: ["dotnet run --project src/Api --migrate"] };
  const check = (cmd: string, os: Record<string, string[]> = oneShot) => checkCommand(cmd, "run", os);
  const allowed = [
    "wts env api -- dotnet run --project src/Api --migrate",
    "wts env api --   dotnet run  --project src/Api --migrate",
    "cd backend && wts env api -- dotnet run --project src/Api --migrate",
  ];
  for (const cmd of allowed) assert.equal(check(cmd), null, `should allow: ${cmd}`);
  const blocked = [
    "wts env api -- dotnet run --project src/Api",
    "wts env api -- dotnet run --project src/Api --migrate --urls http://0.0.0.0:1",
    "wts env web -- dotnet run --project src/Api --migrate",
    "wts env web -- npm run dev",
    "wts env api -- npm run dev",
    "wts env api -- vite",
    "dotnet run --project src/Api --migrate",
    "wts env api -- dotnet run --project src/Api --migrate && dotnet run",
    "wts env api -- dotnet run --project src/Api --migrate; npm run dev",
    "npm run dev && wts env api -- dotnet run --project src/Api --migrate",
  ];
  for (const cmd of blocked) assert.ok(check(cmd), `should block: ${cmd}`);
  // default: no oneShot configured, the same migrate run is blocked
  assert.ok(check("wts env api -- dotnet run --project src/Api --migrate", {}), "blocked without a oneShot setting");
});

test("decide reads oneShot from the worktree's config", () => {
  const cfg = () => ({ mode: "run" as const, oneShot: { api: ["dotnet run --migrate"] } });
  const run = (command: string) => decide({ tool_name: "Bash", cwd: "C:\\wt", tool_input: { command } }, cfg);
  assert.equal(run("wts env api -- dotnet run --migrate").code, 0);
  assert.equal(run("wts env api -- dotnet run").code, 2);
});

test("text that only mentions a dev server is not blocked", () => {
  const mentions = [
    `git commit -m "stop agents running npm run dev"`,
    `claude -p 'Run npm run dev and tell me the URL'`,
    `echo "use wts switch --force only as a human" > notes.md`,
    "cat >> notes.md <<'EOF'\nagents may not run `wts switch --force` or npm run dev\nEOF\ngit add notes.md",
  ];
  for (const cmd of mentions) assert.equal(checkCommand(cmd), null, `should allow: ${cmd}`);
  assert.ok(checkCommand(`cd "my app" && npm run dev`), "a quoted path does not hide the command after it");
  assert.ok(checkCommand("cat <<EOF > x\nhi\nEOF\nnpm run dev"), "a command after a heredoc is still seen");
});

test("a leading cd decides which worktree is checked", () => {
  assert.equal(commandDir("cd frontend && npm run dev", "C:\\repo"), "C:\\repo\\frontend");
  assert.equal(commandDir('cd "C:\\other repo" ; npm run dev', "C:\\repo"), "C:\\other repo");
  assert.equal(commandDir("npm run dev", "C:\\repo"), "C:\\repo");
});

test("only Bash/PowerShell calls in a wts-managed worktree are blocked", () => {
  const managed = (dir: string) => (dir.startsWith("C:\\managed") ? { mode: "run" as const, oneShot: {} } : null);
  const run = (tool: string, cwd: string, command = "npm run dev") => decide({ tool_name: tool, cwd, tool_input: { command } }, managed);
  assert.equal(run("Bash", "C:\\managed\\wt").code, 2);
  assert.match(run("PowerShell", "C:\\managed\\wt").message!, /wts_switch/);
  assert.equal(run("Bash", "C:\\plain\\repo").code, 0);
  assert.equal(run("Read", "C:\\managed\\wt").code, 0);
  assert.equal(run("Bash", "C:\\managed\\wt", "npm test").code, 0);
  assert.equal(decide({ tool_name: "Bash" }, managed).code, 0);
});

test("proxy mode: agents start their own dev servers, lock overrides stay blocked", () => {
  const proxy = () => ({ mode: "proxy" as const, oneShot: {} });
  const run = (command: string) => decide({ tool_name: "Bash", cwd: "C:\\wt", tool_input: { command } }, proxy);
  assert.equal(run("npm run dev").code, 0);
  assert.equal(run("dotnet watch run").code, 0);
  assert.equal(run("wts switch --force").code, 2);
});
