// What reaches a pg tool besides wts's own statement (13d review of b7fd6d0):
// B4  a database owner's ALTER DATABASE ... SET search_path = public, pg_catalog let their own
//     public.current_setting run as the admin role; every tool now starts with search_path pinned to
//     pg_catalog and every function, type and catalog in the statements is written pg_catalog.x.
// B5  DOCKER_CONTEXT (or the current context) picked a remote engine around a DOCKER_HOST-only check;
//     the endpoint is now resolved by docker itself, refused unless local, and passed with -H.
// M13 the container's own PG* variables (PGHOSTADDR, ...) reached psql inside `docker exec`; they are
//     now cleared with `env -u` unless wts passes them.
// The real runs on postgres 16 are in the PR; these run on every CI build without docker or a server.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { listContainers } from "../src/db/add.js";
import type { Conn } from "../src/db/dialect.js";
import { dockerSources, dockerTarget } from "../src/db/docker.js";
import { pgEnv, psqlCall, snapshotCalls, sql } from "../src/db/postgres.js";
import { commandLine, toolEnv, type ToolCall } from "../src/db/run-tool.js";

const LOCAL = "npipe:////./pipe/docker_engine";
const host: Conn = { url: "", info: { host: "localhost", port: 5432, database: "app", user: "wts_app", password: "pw" }, dockerPort: 5432 };
const target = { container: "dev-pg", endpoint: LOCAL, unset: ["PGDATA", "PGHOSTADDR", "PGOPTIONS", "pgservice"] };
const docker: Conn = { ...host, docker: "dev-pg", dockerTarget: target };

function allCalls(conn: Conn): ToolCall[] {
  const { dump, restore } = snapshotCalls(conn, "app", "app_feat");
  return [psqlCall(conn, "app", "SELECT 1;"), dump, restore];
}

/** Every statement wts sends, with arguments that cannot hide a name. */
const STATEMENTS = [sql.exists("app_feat"), sql.create("app_feat"), sql.comment("app_feat", "wts-owner:v1:{}"), sql.readComment("app_feat"), sql.drop("app_feat", true), sql.drop("app_feat", false), sql.probe("app"), sql.serverVersion()];

test("B4: every pg tool starts with search_path pinned to pg_catalog, host and docker mode", () => {
  for (const conn of [host, docker]) {
    assert.equal(pgEnv(conn).PGOPTIONS, "-c search_path=pg_catalog");
    for (const call of allCalls(conn)) assert.equal(toolEnv(call, { PGOPTIONS: "-c search_path=public,pg_catalog" }).PGOPTIONS, "-c search_path=pg_catalog");
  }
});

test("B4: every function, type and catalog name in a statement is written pg_catalog.x", () => {
  for (const s of STATEMENTS) {
    const code = s.replace(/E?'(?:[^']|'')*'/g, "''"); // literals carry values, not names
    for (const m of code.matchAll(/([\w.]+)\s*\(/g)) {
      const name = m[1];
      if (["coalesce", "WITH"].includes(name)) continue; // SQL syntax, not a function looked up by name
      assert.ok(name.startsWith("pg_catalog."), `${name}( is not schema-qualified in: ${s}`);
    }
    for (const m of code.matchAll(/::\s*([\w.]+)/g)) assert.ok(m[1].startsWith("pg_catalog."), `::${m[1]} is not schema-qualified in: ${s}`);
    for (const m of code.matchAll(/([\w.]*)\bpg_\w+/g)) assert.ok(m[0].startsWith("pg_catalog.") || m[0] === "pg_catalog", `${m[0]} is not schema-qualified in: ${s}`);
  }
});

test("M13: the container's own PG* variables are cleared with env -u, except the ones wts passes", () => {
  for (const call of allCalls(docker)) {
    const argv = commandLine(call);
    const at = argv.indexOf("dev-pg");
    assert.deepEqual(argv.slice(at, at + 8), ["dev-pg", "env", "-u", "PGDATA", "-u", "PGHOSTADDR", "-u", "pgservice"], argv.join(" "));
    assert.equal(argv[at + 8], call.argv[0]);
    assert.ok(!argv.includes("PGOPTIONS") || argv[argv.indexOf("PGOPTIONS") - 1] === "-e", "PGOPTIONS is passed, not cleared");
  }
  // No PG* variable in the container: no env wrapper.
  const plain = commandLine(psqlCall({ ...docker, dockerTarget: { ...target, unset: [] } }, "app", "SELECT 1;"));
  assert.equal(plain[plain.indexOf("dev-pg") + 1], "psql");
});

test("B5: a docker call goes to the checked endpoint with -H; the variables that pick an endpoint never reach the docker client", () => {
  const inherited = { PATH: "x", DOCKER_HOST: "tcp://10.0.0.5:2375", DOCKER_CONTEXT: "remote", DOCKER_CONFIG: "C:\\evil", docker_tls_verify: "1", DOCKER_CERT_PATH: "C:\\c" };
  for (const call of allCalls(docker)) {
    assert.deepEqual(commandLine(call).slice(0, 4), ["docker", "-H", LOCAL, "exec"]);
    const env = toolEnv(call, inherited);
    for (const k of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "docker_tls_verify", "DOCKER_CERT_PATH"]) assert.equal(env[k], undefined, k);
    assert.equal(env.PATH, "x");
  }
  // Host mode runs no docker client: its environment keeps DOCKER_* (they mean nothing to psql).
  assert.equal(toolEnv(allCalls(host)[0], inherited).DOCKER_CONTEXT, "remote");
  // Docker mode without a checked endpoint never starts.
  assert.throws(() => commandLine(psqlCall({ ...host, docker: "dev-pg" }, "app", "SELECT 1;")), /no checked Docker endpoint for container dev-pg/);
  assert.throws(() => commandLine(psqlCall({ ...docker, dockerTarget: { ...target, container: "other" } }, "app", "SELECT 1;")), /no checked Docker endpoint/);
});

let realCli: typeof dockerSources.cli;
let seen: { args: string[]; env: NodeJS.ProcessEnv }[];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  realCli = dockerSources.cli;
  seen = [];
  saved = { DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
  dockerSources.cli = (args, env) => {
    seen.push({ args, env });
    if (args[0] === "context") return `${env.DOCKER_HOST ?? (env.DOCKER_CONTEXT === "remote" ? "ssh://me@far" : LOCAL)}\n`;
    if (args[2] === "inspect") return "PATH\nPGDATA\nPGHOSTADDR\nLANG\n";
    if (args[2] === "ps") return "dev-pg\tpostgres:16\t0.0.0.0:5432->5432/tcp\n";
    throw new Error(`unexpected docker call: ${args.join(" ")}`);
  };
});
afterEach(() => {
  dockerSources.cli = realCli;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("B5: dockerTarget asks docker for the endpoint with the caller's environment and refuses one that is not local", () => {
  assert.deepEqual(dockerTarget("dev-pg", {}), { container: "dev-pg", endpoint: LOCAL, unset: ["PGDATA", "PGHOSTADDR"] });
  assert.deepEqual(seen[1].args, ["-H", LOCAL, "inspect", "--format", '{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', "dev-pg"]);
  assert.throws(() => dockerTarget("dev-pg", { DOCKER_CONTEXT: "remote" }), { message: "the Docker endpoint is not local (ssh://...)" });
  assert.throws(() => dockerTarget("dev-pg", { DOCKER_HOST: "tcp://10.0.0.5:2375" }), { message: "the Docker endpoint is not local (tcp://...)" });
});

test("B5: wts init lists containers of the local engine only", () => {
  assert.deepEqual(listContainers(), [{ name: "dev-pg", image: "postgres:16", ports: "0.0.0.0:5432->5432/tcp" }]);
  assert.deepEqual(seen[1].args.slice(0, 3), ["-H", LOCAL, "ps"]);
  seen = [];
  process.env.DOCKER_CONTEXT = "remote";
  assert.deepEqual(listContainers(), []);
  assert.equal(seen.length, 1, "no docker ps against a remote engine");
});
