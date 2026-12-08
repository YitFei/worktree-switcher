// What reaches a pg tool besides wts's own statement (13d review of b7fd6d0):
// B4  a database owner's ALTER DATABASE ... SET search_path = public, pg_catalog let their own
//     public.current_setting run as the admin role; every tool now starts with search_path pinned to
//     pg_catalog and every function, type and catalog in the statements is written pg_catalog.x.
// B5  DOCKER_CONTEXT (or the current context) picked a remote engine around a DOCKER_HOST-only check;
//     the endpoint is now resolved by docker itself, refused unless local, and passed with -H.
// M13 the container's own PG* variables (PGHOSTADDR, ...) reached psql inside `docker exec`; they are
//     now cleared with `env -u` unless wts passes them.
// Review of 229a1c0:
// B7  ALTER DATABASE ... SET role made the session act as another role, and the G1 probe answered
//     for it; every tool now also starts with role=none, and a probe whose session is not the
//     admin role, or whose answer has another shape, is a reason to refuse, never a pass.
// B8  npipe:////<host>/pipe/... (SMB to another machine) passed as local; only the local server's
//     pipes (npipe:////./pipe/...) and unix sockets do now.
// B5  (second round) a second local engine passed: the record binds to engine and container ID
//     (dockerTarget's expect; the refusal itself is tested in db-driver G5.4).
// The real runs on postgres 16 are in the PR; these run on every CI build without docker or a server.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { listContainers } from "../src/db/add.js";
import type { Conn } from "../src/db/dialect.js";
import { DockerMismatch, dockerSources, dockerTarget, isLocalDockerEndpoint } from "../src/db/docker.js";
import { pgEnv, probeVerdict, psqlCall, snapshotCalls, sql } from "../src/db/postgres.js";
import { commandLine, toolEnv, type ToolCall } from "../src/db/run-tool.js";

const LOCAL = "npipe:////./pipe/docker_engine";
const ENGINE = "ff200dda-d1d4-4e9c-ab5d-dde00aaaa554";
const CID = "79cf4d446736".padEnd(64, "0");
const PINNED = "-c search_path=pg_catalog -c role=none";
const host: Conn = { url: "", info: { host: "localhost", port: 5432, database: "app", user: "wts_app", password: "pw" }, dockerPort: 5432 };
const target = { container: "dev-pg", endpoint: LOCAL, engineId: ENGINE, containerId: CID, unset: ["PGDATA", "PGHOSTADDR", "PGOPTIONS", "pgservice"] };
const docker: Conn = { ...host, docker: "dev-pg", dockerTarget: target };

function allCalls(conn: Conn): ToolCall[] {
  const { dump, restore } = snapshotCalls(conn, "app", "app_feat");
  return [psqlCall(conn, "app", "SELECT 1;"), dump, restore];
}

/** Every statement wts sends, with arguments that cannot hide a name. */
const STATEMENTS = [sql.exists("app_feat"), sql.create("app_feat"), sql.comment("app_feat", "wts-owner:v1:{}"), sql.readComment("app_feat"), sql.drop("app_feat", true), sql.drop("app_feat", false), sql.probe("app"), sql.serverVersion()];

test("B4/B7: every pg tool starts with search_path pinned to pg_catalog and role to none, host and docker mode", () => {
  for (const conn of [host, docker]) {
    assert.equal(pgEnv(conn).PGOPTIONS, PINNED);
    for (const call of allCalls(conn)) assert.equal(toolEnv(call, { PGOPTIONS: "-c search_path=public,pg_catalog -c role=app_owner" }).PGOPTIONS, PINNED);
  }
});

test("B7: the G1 probe reports the session's roles, and only a full answer as the admin role itself can pass", () => {
  assert.match(sql.probe("app"), /^SELECT session_user \|\| '\|' \|\| current_user \|\| '\|' \|\| r\.rolsuper/);
  // The review's case: a superuser admin whose session a database setting switched to pg_read_all_data.
  assert.equal(probeVerdict("postgres|pg_read_all_data|false|false|false|app_owner|160013", "postgres", "app"), "the session runs as pg_read_all_data (logged in as postgres), not as postgres: a database or role setting changed the role");
  assert.equal(probeVerdict("other|wts_app|false|false|false|app_owner|160013", "wts_app", "app"), "the session runs as wts_app (logged in as other), not as wts_app: a database or role setting changed the role");
  for (const odd of ["wts_app|wts_app|false|false|false|app_owner", "wts_app|wts_app|f|false|false|app_owner|160013", "wts_app|wts_app|false|false|false|app_owner|x", "wts_app|wts_app|false|false|false|a|b|160013", "false|false|false|app_owner|160013"]) {
    assert.match(probeVerdict(odd, "wts_app", "app") ?? "passed", /^the G1 probe gave an answer wts cannot read/, odd);
  }
  assert.equal(probeVerdict("wts_app|wts_app|false|false|false|app_owner|160013", "wts_app", "app"), null);
});

test("B8: only the local server's named pipes and unix sockets are local endpoints", () => {
  for (const ok of ["npipe:////./pipe/docker_engine", "npipe:////./pipe/dockerDesktopLinuxEngine", "unix:///var/run/docker.sock", "unix:///Users/me/.docker/run/docker.sock"]) assert.equal(isLocalDockerEndpoint(ok), true, ok);
  for (const no of ["npipe:////10.255.255.1/pipe/docker_engine", "npipe:////localhost/pipe/docker_engine", "npipe:////host.example/pipe/x", "npipe://./pipe/docker_engine", "npipe:////./pipe/a/b", "npipe:////./pipe/", "unix://host/var/run/docker.sock", "unix://", "tcp://127.0.0.1:2375", "ssh://me@localhost"]) {
    assert.equal(isLocalDockerEndpoint(no), false, no);
  }
});

test("M15: a unix endpoint is a plain local socket path, never a host or a share", () => {
  for (const no of ["unix:////10.255.255.1/share/docker.sock", "unix:///\\\\10.255.255.1\\share\\docker.sock", "unix:////host/docker.sock", "unix:///C:\\docker.sock"]) {
    assert.equal(isLocalDockerEndpoint(no), false, no);
  }
  assert.equal(isLocalDockerEndpoint("unix:///var/run/docker.sock"), true);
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
    if (args[2] === "info") return `${ENGINE}\n`;
    if (args[2] === "inspect") return `${CID}\nPATH\nPGDATA\nPGHOSTADDR\nLANG\n`;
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
  assert.deepEqual(dockerTarget("dev-pg", {}), { container: "dev-pg", endpoint: LOCAL, engineId: ENGINE, containerId: CID, unset: ["PGDATA", "PGHOSTADDR"] });
  assert.deepEqual(seen[1].args, ["-H", LOCAL, "info", "--format", "{{.ID}}"]);
  assert.deepEqual(seen[2].args, ["-H", LOCAL, "inspect", "--type", "container", "--format", '{{.Id}}{{println}}{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', "dev-pg"]);
  assert.throws(() => dockerTarget("dev-pg", { DOCKER_CONTEXT: "remote" }), { message: "the Docker endpoint is not local (ssh://...)" });
  assert.throws(() => dockerTarget("dev-pg", { DOCKER_HOST: "tcp://10.0.0.5:2375" }), { message: "the Docker endpoint is not local (tcp://...)" });
  assert.throws(() => dockerTarget("dev-pg", { DOCKER_HOST: "npipe:////10.255.255.1/pipe/docker_engine" }), { message: "the Docker endpoint is not local (npipe://...)" });
});

test("B5: dockerTarget with the recorded IDs refuses another engine or container, and a record without IDs", () => {
  assert.equal(dockerTarget("dev-pg", {}, { engineId: ENGINE, containerId: CID }).containerId, CID);
  const cases: [Partial<{ engineId: string; containerId: string }>, RegExp][] = [
    [{ engineId: "other-engine", containerId: CID }, /^the Docker engine is not the one the copy was made in \(engine ff200dda-d1d, recorded other-engine\)$/],
    [{ engineId: ENGINE, containerId: "2".repeat(64) }, /^container dev-pg is not the one the copy was made in \(id 79cf4d446736, recorded 222222222222\)$/],
    [{}, /recorded none/],
  ];
  for (const [expect, message] of cases) assert.throws(() => dockerTarget("dev-pg", {}, expect), (e: Error) => e instanceof DockerMismatch && message.test(e.message));
});

test("B5: wts init lists containers of the local engine only", () => {
  assert.deepEqual(listContainers(), [{ name: "dev-pg", image: "postgres:16", ports: "0.0.0.0:5432->5432/tcp" }]);
  assert.deepEqual(seen[1].args.slice(0, 3), ["-H", LOCAL, "ps"]);
  seen = [];
  process.env.DOCKER_CONTEXT = "remote";
  assert.deepEqual(listContainers(), []);
  assert.equal(seen.length, 1, "no docker ps against a remote engine");
});
