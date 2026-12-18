// `wts init --db` = `wts db add` (design 8a, 8c): one test per row of the 8a table, the section 8
// errors word for word, and the CLI and MCP giving the same proposal.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { dbOptions, findContainer, sourceOf, type DbFacts, type DbFields } from "../src/db/add.js";
import { MODE_REQUIRED, proposeInit, writeInit } from "../src/init.js";
import { createServer } from "../src/mcp.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const FROM = "DEV_DB_URL_WTS_TEST_13C"; // never set on a real machine
const PG: DbFacts = {
  fromValue: "postgresql://app:secret@localhost:5432/App-Dev",
  containers: [
    { name: "other", image: "redis:7", ports: "0.0.0.0:5432->6379/tcp" },
    { name: "dev-postgres", image: "postgres:16", ports: "0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp" },
  ],
};

/** A git repo with a Vite frontend and a .NET API (no wts.json), and a HOME of its own. */
function repo(withConfig?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wts-dbadd-"));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put("frontend/package.json", JSON.stringify({ scripts: { dev: "vite" } }));
  put("frontend/vite.config.ts", "export default { server: { port: 5173 } }");
  put("backend/Properties/launchSettings.json", JSON.stringify({ profiles: { http: { commandName: "Project", applicationUrl: "http://localhost:5000" } } }));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  if (withConfig) put("wts.json", JSON.stringify(withConfig, null, 2));
  return dir;
}

const EXISTING = {
  mode: "proxy",
  services: {
    api: { dir: "backend", port: 5000, targets: "5001-5026", env: { PORT: "{self.port}" } },
    web: { dir: "frontend", port: 5173, targets: "5174-5199" },
  },
};

const opts = (f: Omit<DbFields, "db"> & { db?: string }) => dbOptions({ db: "postgres", from: `env:${FROM}`, ...f });

function cli(dir: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wts-dbadd-home-"));
  const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, HOME: home };
  delete env[FROM];
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("8a row 1: no wts.json, `wts init --mode M` is today's init (same file, byte for byte)", () => {
  const dir = repo();
  const p = proposeInit(dir, { mode: "run" });
  assert.equal(p.database, undefined);
  assert.equal(
    p.json,
    [
      "{",
      '  "readyTimeoutSec": 180,',
      '  "services": {',
      '    "frontend": { "dir": "frontend", "port": 5173, "cmd": "npm run dev -- --strictPort" },',
      '    "backend": { "dir": "backend", "port": 5000, "cmd": "dotnet run --launch-profile http" }',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const r = cli(dir, ["init", "--mode", "run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.endsWith("(not written; add --write)\n"));
  assert.ok(!r.stdout.includes("wts db setup"));
});

test("8a row 2: no wts.json, `wts init --mode M --db T`: detection, then the database step, one file", () => {
  const dir = repo();
  const p = proposeInit(dir, { mode: "run", db: opts({ service: "frontend", env: ["DATABASE_URL", "DB_NAME=name"] }), facts: PG });
  assert.deepEqual(Object.keys(p.config!), ["readyTimeoutSec", "resources", "services"], "resources go before services");
  assert.deepEqual((p.config!.resources as Record<string, unknown>).db, {
    type: "postgres",
    from: `env:${FROM}`,
    name: "app_dev_{worktree}",
    admin: "env:WTS_DB_URL",
    docker: "dev-postgres",
  });
  assert.deepEqual((p.config!.services as Record<string, { env?: unknown }>).frontend.env, { DATABASE_URL: "{db.url}", DB_NAME: "{db.name}" });
  assert.ok(p.notes.includes("found container dev-postgres publishing localhost:5432 (postgres:16): docker mode, nothing to install"));
  assert.ok(p.json.includes('  "resources": {\n    "db": { "type": "postgres", '));

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "wts-dbadd-empty-"));
  execFileSync("git", ["init", "-q", empty]);
  assert.throws(() => proposeInit(empty, { mode: "run", db: opts({}), facts: PG }), { message: "nothing to write: no dev servers detected" });
});

test("8a row 3: `wts db add T` is `wts init --db T`, byte for byte; without --mode it is init's own refusal", () => {
  const dir = repo();
  const flags = ["--from", `env:${FROM}`, "--name", "app_{worktree}", "--service", "frontend", "--env", "DATABASE_URL"];
  const viaInit = cli(dir, ["init", "--mode", "run", "--db", "postgres", ...flags]);
  const viaAdd = cli(dir, ["db", "add", "postgres", "--mode", "run", ...flags]);
  assert.equal(viaInit.status, 0, viaInit.stderr);
  assert.equal(viaAdd.stdout, viaInit.stdout);
  assert.ok(viaInit.stdout.includes(`note: set ${FROM} before the first start`));

  // Written: the same file and the same output (the path is the only difference between two repos).
  // The path as wts prints it (git's own form: on CI the temp folder is an 8.3 short name).
  const a = repo(), b = repo();
  const fileA = proposeInit(a, "run").file, fileB = proposeInit(b, "run").file;
  const wa = cli(a, ["init", "--mode", "run", "--db", "postgres", ...flags, "--write"]);
  const wb = cli(b, ["db", "add", "postgres", "--mode", "run", ...flags, "--write"]);
  assert.equal(wa.status, 0, wa.stderr);
  assert.equal(wb.stdout.replaceAll(fileB, fileA), wa.stdout);
  assert.equal(fs.readFileSync(path.join(b, "wts.json"), "utf8"), fs.readFileSync(path.join(a, "wts.json"), "utf8"));
  assert.ok(wa.stdout.endsWith(`wrote ${fileA}\nnext, once per machine: wts db setup\n`));

  const noMode = cli(dir, ["db", "add", "postgres", ...flags]);
  const initNoMode = cli(dir, ["init"]);
  assert.equal(noMode.status, 2);
  assert.equal(noMode.stderr, `wts: ${MODE_REQUIRED}\n`);
  assert.equal(noMode.stderr, initNoMode.stderr);
  assert.equal(MODE_REQUIRED, "--mode run or --mode proxy is required (your choice: see README)");
});

test("8a row 4: wts.json exists, `wts init --mode M` is today's: proposal, writing needs --overwrite", () => {
  const dir = repo(EXISTING);
  const before = fs.readFileSync(path.join(dir, "wts.json"), "utf8");
  const p = proposeInit(dir, { mode: "run" });
  assert.equal(p.exists, true);
  assert.throws(() => writeInit(p, { overwrite: false }), /already exists; pass overwrite to replace it/);
  const r = cli(dir, ["init", "--mode", "run"]);
  assert.ok(r.stdout.endsWith(`(${p.file} exists; --write --overwrite to replace it)\n`));
  assert.equal(fs.readFileSync(path.join(dir, "wts.json"), "utf8"), before);
});

test("8a row 5: wts.json exists, the database step adds only the resource and the env entry", () => {
  const dir = repo(EXISTING);
  const p = proposeInit(dir, { mode: "run", db: opts({ name: "app_{worktree}", service: "api", env: ["DATABASE_URL"] }), facts: {} });
  assert.deepEqual(p.services, [], "services are not detected again");
  assert.equal(p.mode, "proxy", "the file keeps its mode");
  assert.ok(p.notes.includes("wts.json exists: it keeps its mode and services (--mode ignored)"));
  const cfg = p.config as typeof EXISTING & { resources: Record<string, unknown> };
  assert.deepEqual(cfg.services.web, EXISTING.services.web);
  assert.deepEqual(cfg.services.api.env, { PORT: "{self.port}", DATABASE_URL: "{db.url}" });
  assert.deepEqual(cfg.resources.db, { type: "postgres", from: `env:${FROM}`, name: "app_{worktree}", admin: "env:WTS_DB_URL" });

  // Writing needs no --overwrite here, and then the step's own refusals.
  writeInit(p, { overwrite: false });
  assert.throws(() => proposeInit(dir, { db: opts({ name: "x_{worktree}" }), facts: {} }), { message: "resources.db already exists (--overwrite replaces it)" });
  assert.throws(() => proposeInit(dir, { db: opts({ resource: "db2", name: "x_{worktree}", service: "apii", env: ["X"] }), facts: {} }), {
    message: 'unknown service "apii"; wts.json has api, web',
  });
  assert.throws(() => proposeInit(dir, { db: opts({ resource: "db2", name: "x_{worktree}", service: "api", env: ["DATABASE_URL"] }), facts: {} }), {
    message: "services.api.env.DATABASE_URL already exists (--overwrite replaces it)",
  });
  // On a new file the unknown service names what was detected.
  assert.throws(() => proposeInit(repo(), { mode: "run", db: opts({ name: "x_{worktree}", service: "apii", env: ["X"] }), facts: {} }), {
    message: 'unknown service "apii"; detected frontend, backend',
  });
});

test("8a row 6: with --overwrite, only that resource and that env entry are replaced", () => {
  const start = {
    ...EXISTING,
    resources: { cache: { create: "echo a", drop: "echo b" }, db: { type: "mysql", from: "env:OLD", name: "old_{worktree}" } },
    services: { ...EXISTING.services, api: { ...EXISTING.services.api, env: { PORT: "{self.port}", DATABASE_URL: "{db.name}" } } },
  };
  const dir = repo(start);
  const p = proposeInit(dir, { db: opts({ name: "app_{worktree}", docker: "none", service: "api", env: ["DATABASE_URL"] }), overwrite: true, facts: {} });
  const cfg = p.config as Record<string, Record<string, Record<string, unknown>>>;
  assert.deepEqual(cfg.resources.cache, start.resources.cache);
  assert.deepEqual(cfg.resources.db, { type: "postgres", from: `env:${FROM}`, name: "app_{worktree}", admin: "env:WTS_DB_URL" });
  assert.deepEqual(cfg.services.api.env, { PORT: "{self.port}", DATABASE_URL: "{db.url}" });
  assert.deepEqual(cfg.services.web, EXISTING.services.web);
  assert.deepEqual(Object.keys(cfg), ["mode", "services", "resources"], "key order of the file is kept");
});

test("add, then load, gives the same config", () => {
  const dir = repo();
  const p = proposeInit(dir, { mode: "proxy", db: opts({ service: "frontend", env: ["DATABASE_URL"], allowHosts: ["db"], guard: "wts", timeoutSec: "60", dockerPort: "5433" }), facts: PG });
  writeInit(p, { overwrite: false });
  assert.deepEqual(loadConfig(dir), parseConfig(p.json, "wts.json"));
  assert.deepEqual(loadConfig(dir).resources.db, {
    type: "postgres",
    from: `env:${FROM}`,
    name: "app_dev_{worktree}",
    admin: "env:WTS_DB_URL",
    docker: "dev-postgres",
    dockerPort: 5433,
    allowHosts: ["db"],
    guard: "wts",
    timeoutSec: 60,
  });
});

test("each section 8 error comes out word for word", () => {
  const dir = repo(EXISTING);
  const cases: [Parameters<typeof opts>[0], string][] = [
    [{ db: "postgress", name: "a_{worktree}" }, 'wts.json: resources.db.type must be "postgres", "mssql" or "mysql" (leave it out for a resource with create and drop)'],
    [{ from: "postgresql://u:p@localhost/app", name: "a_{worktree}" }, 'wts.json: resources.db.from must be "env:NAME" (a connection string in wts.json would put its password in git)'],
    [{ admin: "WTS_DB_URL", name: "a_{worktree}" }, 'wts.json: resources.db.admin must be "env:NAME"'],
    [{ name: "app" }, 'wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"'],
    [{}, 'wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"'], // no name and no --from value to propose one
    [{ name: "app_{branch}" }, "wts.json: resources.db.name: unknown token {branch}; use {worktree}"],
    [{ name: "App-{worktree}" }, "wts.json: resources.db.name: outside {worktree} only a-z, 0-9 and _ (database names are folded to lower case)"],
    [{ name: "a_{worktree}", dockerPort: "70000" }, "wts.json: resources.db.dockerPort must be an integer 1-65535"],
    [{ name: "a_{worktree}", allowHosts: [""] }, "wts.json: resources.db.allowHosts must be an array of host names"],
    [{ name: "a_{worktree}", guard: "none" }, 'wts.json: resources.db.guard must be "server" or "wts"'],
    [{ name: "a_{worktree}", service: "api", env: ["DATABASE_URL=urll"] }, 'wts.json: services.api.env.DATABASE_URL: unknown token {db.urll}: resource "db" provides name, host, port, user, url, dotnet'],
  ];
  for (const [f, message] of cases) assert.throws(() => proposeInit(dir, { db: opts(f), facts: {} }), { message }, message);
  // "a resource with a type has no create, drop or dir" cannot come from the step: it never writes them.
  assert.throws(() => dbOptions({ from: "env:X" }), { message: "--from needs --db" });
  assert.throws(() => dbOptions({ allowHosts: ["x"] }), { message: "--allow-host needs --db" });
  assert.equal(dbOptions({ allowHosts: [] }), undefined);
  const r = cli(dir, ["init", "--mode", "run", "--from", "env:X"]);
  assert.equal(r.stderr, "wts: --from needs --db\n");
});

test("CLI and MCP wts_init give the same proposal for the same input; no setup tool", async () => {
  const dir = repo();
  const r = cli(dir, ["init", "--mode", "run", "--db", "postgres", "--from", `env:${FROM}`, "--name", "app_{worktree}", "--service", "frontend", "--env", "DATABASE_URL", "--docker-port", "5433"]);
  assert.equal(r.status, 0, r.stderr);

  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(dir).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const args = { mode: "run", db: "postgres", from: `env:${FROM}`, name: "app_{worktree}", service: "frontend", env: ["DATABASE_URL"], dockerPort: 5433 };
  const saved = process.env[FROM];
  delete process.env[FROM];
  const res = await client.callTool({ name: "wts_init", arguments: args });
  const sc = res.structuredContent as { ok: boolean; config: Record<string, unknown>; notes: string[]; database?: string };
  assert.equal(sc.ok, true, JSON.stringify(res.content));
  const p = proposeInit(dir, { mode: "run", db: dbOptions({ ...args, db: "postgres" }) });
  assert.deepEqual(sc.config, p.config);
  assert.ok(r.stdout.includes(p.json), "the CLI shows the same file");
  for (const n of sc.notes) assert.ok(r.stdout.includes(`note: ${n}\n`), n);
  assert.equal(sc.database, "db");

  const written = await client.callTool({ name: "wts_init", arguments: { ...args, write: true } });
  const text = (written.content as { text: string }[])[0].text;
  assert.ok(text.includes("wts db setup"), text);
  // Existing wts.json: mode is not needed.
  const again = await client.callTool({ name: "wts_init", arguments: { db: "postgres", from: `env:${FROM}`, name: "b_{worktree}", resource: "db2" } });
  assert.equal((again.structuredContent as { ok: boolean }).ok, true, JSON.stringify(again.content));

  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["wts_init", "wts_logs", "wts_port", "wts_restart", "wts_status", "wts_stop", "wts_switch"]);
  if (saved !== undefined) process.env[FROM] = saved;
  await client.close();
});

test("container detection (7g) and the source of a connection string", () => {
  const src = sourceOf("postgres", PG.fromValue!)!;
  assert.deepEqual(src, { host: "localhost", port: 5432, database: "App-Dev" });
  assert.deepEqual(sourceOf("postgres", "Host=127.0.0.1;Port=5433;Database=app;Username=u;Password=p"), { host: "127.0.0.1", port: 5433, database: "app" });
  assert.deepEqual(sourceOf("mssql", "Server=localhost,1434;Initial Catalog=Shop;User Id=sa;Password=x"), { host: "localhost", port: 1434, database: "Shop" });
  assert.deepEqual(sourceOf("mssql", "Server=.\\SQLEXPRESS;Database=Shop;Integrated Security=True"), { host: ".", port: 1433, database: "Shop" });
  assert.deepEqual(sourceOf("mysql", "mysql://u:p@[::1]/shop"), { host: "::1", port: 3306, database: "shop" });

  assert.deepEqual(findContainer("postgres", src, PG.containers!).map((c) => [c.name, c.innerPort]), [["dev-postgres", 5432]]);
  assert.deepEqual(findContainer("mysql", src, PG.containers!), [], "the image must match the type");
  assert.deepEqual(findContainer("postgres", { host: "db.example.com", port: 5432 }, PG.containers!), [], "only a local server");
  assert.deepEqual(findContainer("postgres", { host: "localhost", port: 5433 }, [{ name: "pg", image: "postgres:16", ports: "127.0.0.1:5433->5432/tcp" }]).map((c) => c.innerPort), [5432]);

  const dir = repo();
  const two = { ...PG, containers: [...PG.containers!, { name: "pg2", image: "postgres:15", ports: "0.0.0.0:5432->5432/tcp" }] };
  const p = proposeInit(dir, { mode: "run", db: opts({}), facts: two });
  assert.equal((p.config!.resources as Record<string, { docker?: string }>).db.docker, undefined);
  assert.ok(p.notes.some((n) => n.startsWith("several containers publish localhost:5432 (dev-postgres, pg2)")));
  const none = proposeInit(dir, { mode: "run", db: opts({ docker: "none" }), facts: PG });
  assert.equal((none.config!.resources as Record<string, { docker?: string }>).db.docker, undefined, "--docker none forces host mode");
  const host = proposeInit(dir, { mode: "run", db: opts({}), facts: { fromValue: PG.fromValue, containers: [] } });
  assert.ok(host.notes.includes("no running container publishes localhost:5432: host mode (needs pg_dump, pg_restore and psql on PATH)"));
});

// Review B1: the --from variable holds a password. No part of it may reach any output or wts.json,
// whether the value parses or not. Each SEKn below is a piece of a password.
const LEAKS: { value: string; secrets: string[]; readable: boolean }[] = [
  { value: "host=localhost port=5432 dbname=app user=app password=SEK1", secrets: ["SEK1"], readable: false }, // libpq keyword/value: not an accepted form
  { value: "postgresql://app:SEK12/SEK2@localhost:5432/app", secrets: ["SEK12", "SEK2"], readable: false }, // unencoded / in the password
  { value: "postgresql://app:SEKA@SEKB/SEKC?SEKD#SEKE@localhost:5432/app", secrets: ["SEKA", "SEKB", "SEKC", "SEKD", "SEKE"], readable: false },
  { value: "postgresql://localhost:5432/app?password=SEKF@SEKG", secrets: ["SEKF", "SEKG"], readable: false }, // @ in a query password
  { value: "Port=5432;Database=app;User Id=u;Password=SEK3", secrets: ["SEK3"], readable: false }, // no host
  { value: "Host=localhost;Database=app;Password=SEKH;SEKI", secrets: ["SEKH", "SEKI"], readable: false }, // unquoted ; in the password
  { value: 'Host=localhost;Database=app;Password="SEKJ;Database=SEKK"', secrets: ["SEKJ", "SEKK"], readable: true }, // quoted: valid
  { value: "postgresql://app:SEKL%40SEKM%2FSEKN%3FSEKO%23@localhost:5432/app", secrets: ["SEKL", "SEKM", "SEKN", "SEKO"], readable: true }, // encoded: valid
];

test("B1: no part of the --from value's password reaches the CLI output or the written wts.json", () => {
  for (const { value, secrets, readable } of LEAKS) {
    for (const extra of [[], ["--name", "x_{worktree}", "--write"]]) {
      const dir = repo();
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "wts-dbadd-home-"));
      const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, HOME: home, [FROM]: value };
      const r = spawnSync(process.execPath, [CLI, "init", "--mode", "run", "--db", "postgres", "--from", `env:${FROM}`, ...extra], { cwd: dir, env, encoding: "utf8" });
      const file = path.join(dir, "wts.json");
      const written = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const all = (r.stdout + r.stderr + written).toLowerCase();
      for (const s of secrets) {
        assert.ok(!all.includes(s.toLowerCase()), `${s} leaked from ${FROM} (${extra.join(" ") || "no --name"})`);
      }
      if (extra.length === 0) {
        if (readable) assert.ok(r.stdout.includes('"name": "app_{worktree}"'), r.stdout + r.stderr);
        else assert.equal(r.stderr, 'wts: wts.json: resources.db.name must contain {worktree}, e.g. "app_{worktree}"\n');
      } else {
        assert.equal(r.status, 0, r.stderr);
        assert.ok(written.includes('"name": "x_{worktree}"'));
        assert.equal(r.stdout.includes(`could not read the server and database from ${FROM}`), !readable, r.stdout);
      }
    }
  }
});

test("B1: no part of the password reaches the MCP wts_init result or the written wts.json", async () => {
  const saved = process.env[FROM];
  for (const { value, secrets } of LEAKS) {
    const dir = repo();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(dir).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    process.env[FROM] = value;
    const outputs: string[] = [];
    for (const args of [{}, { name: "x_{worktree}", write: true }]) {
      const res = await client.callTool({ name: "wts_init", arguments: { mode: "run", db: "postgres", from: `env:${FROM}`, ...args } });
      outputs.push(JSON.stringify(res));
    }
    const file = path.join(dir, "wts.json");
    outputs.push(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
    for (const s of secrets) for (const o of outputs) assert.ok(!o.toLowerCase().includes(s.toLowerCase()), `${s} leaked through MCP`);
    await client.close();
  }
  if (saved === undefined) delete process.env[FROM];
  else process.env[FROM] = saved;
});

test("B1: sourceOf takes a field only from an unambiguous parse", () => {
  for (const { value, readable } of LEAKS) assert.equal(sourceOf("postgres", value) !== undefined, readable, value);
  assert.deepEqual(sourceOf("postgres", "postgresql://app:p%40ss@localhost/app"), { host: "localhost", port: 5432, database: "app" });
  assert.deepEqual(sourceOf("mssql", "Server=tcp:localhost,1433;Database=Shop;Password='it''s;x'"), { host: "localhost", port: 1433, database: "Shop" });
  assert.equal(sourceOf("postgres", "Host=localhost;Host=other;Database=app"), undefined, "a key given twice");
  assert.equal(sourceOf("postgres", "Host=localhost;Database=app;Port=x"), undefined);
});
