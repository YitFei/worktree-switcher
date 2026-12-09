// Every docker command wts runs for a database (docker info, inspect, port, exec, ps) talks to one
// endpoint, the one checked to be local (G5.2). Docker picks its endpoint from DOCKER_HOST,
// DOCKER_CONTEXT, the current context in DOCKER_CONFIG and its own precedence rules (13d review B5:
// DOCKER_CONTEXT went around a DOCKER_HOST-only check), so wts asks docker itself which endpoint those
// give (`docker context inspect`, with the same environment), refuses one that is not on this
// machine, and then passes that endpoint with -H on every command, with the variables that choose
// an endpoint removed from the docker client's environment. An address says only where an engine
// is, not which one (review of 229a1c0: a second local engine, B5; a UNC pipe to another host, B8),
// so a copy is bound to the engine ID and container ID recorded at create, and every later use
// compares them. A tool inside the container gets no client variable (PG*, MYSQL*) of the
// container's own environment except the ones wts passes (review M13, 13g).
import { execFileSync } from "node:child_process";


/** The variables that choose or configure the Docker endpoint. -H is passed instead. */
export const DOCKER_ENDPOINT_ENV = /^DOCKER_(HOST|CONTEXT|CONFIG|TLS|TLS_VERIFY|CERT_PATH)$/i;

/**
 * A Docker endpoint on this machine: a named pipe of the local server, `npipe:////./pipe/<name>`
 * (never `npipe:////<host>/pipe/...`, which docker opens over SMB: review B8), or a plain unix
 * socket path, `unix:///<path>`: never `unix:////<host>/...` nor a path with a backslash, which on
 * Windows can name a share on another host (13d review M15).
 */
export function isLocalDockerEndpoint(endpoint: string): boolean {
  return /^npipe:\/\/\/\/\.\/pipe\/[^/\\]+$/i.test(endpoint) || /^unix:\/\/\/(?!\/)[^\s\\]+$/.test(endpoint);
}

/** Runs the docker CLI and returns stdout; throws when docker fails. Replaced by tests. */
export type DockerCli = (args: string[], env: NodeJS.ProcessEnv) => string;

const realCli: DockerCli = (args, env) => execFileSync("docker", args, { env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true, timeout: 15_000 });

export const dockerSources = {
  cli: realCli,
  /** The host ports a container publishes for its `containerPort` (docker port). */
  hostPorts: async (container: string, containerPort: number, endpoint: string): Promise<number[]> => {
    let out: string;
    try {
      out = dockerSources.cli(["-H", endpoint, "port", container, `${containerPort}/tcp`], cleanDockerEnv(process.env));
    } catch {
      return [];
    }
    return out
      .split(/\r?\n/)
      .map((l) => Number(/:(\d+)\s*$/.exec(l)?.[1]))
      .filter((p) => Number.isInteger(p) && p > 0);
  },
  /** The engine's ID (`docker info`): the same on every endpoint that reaches that engine. */
  engineId: (endpoint: string): string => dockerSources.cli(["-H", endpoint, "info", "--format", "{{.ID}}"], cleanDockerEnv(process.env)).trim(),
  /** The container's ID and the names (never the values) of the variables a `docker exec` in it starts with. */
  container: (container: string, endpoint: string): { id: string; envNames: string[] } => {
    const [id = "", ...names] = dockerSources
      .cli(["-H", endpoint, "inspect", "--type", "container", "--format", '{{.Id}}{{println}}{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', container], cleanDockerEnv(process.env))
      .split(/\r?\n/)
      .map((s) => s.trim());
    return { id, envNames: names.filter(Boolean) };
  },
};

/** `env` without the variables that pick an endpoint (the endpoint goes on argv with -H). */
export function cleanDockerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !DOCKER_ENDPOINT_ENV.test(k)));
}

/**
 * The endpoint docker would use with `env`, as docker itself resolves it (DOCKER_HOST,
 * DOCKER_CONTEXT, the current context). Throws with docker's reason when it cannot tell.
 */
export function dockerEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  let out: string;
  try {
    out = dockerSources.cli(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], env);
  } catch (e) {
    throw new Error(`cannot tell which Docker endpoint docker uses (${lastLine(e)})`);
  }
  return out.trim();
}

/**
 * The variables a database client reads besides its arguments: libpq's PG* (13d review M13) and
 * MySQL's MYSQL* / LIBMYSQL_* (MYSQL_HOST, MYSQL_PWD, MYSQL_TCP_PORT, MYSQL_TEST_LOGIN_FILE, ...),
 * sqlcmd's SQLCMD* (SQLCMDINI runs a script at start; SQLCMDSERVER/USER/DBNAME pick the target) and
 * the ODBC driver's ODBC* (13h).
 * Inherited ones are dropped on the host (ToolCall.dropEnv); the container's own are cleared with
 * `env -u` unless wts passes them.
 */
export const CLIENT_ENV = /^(PG|MYSQL|LIBMYSQL_|SQLCMD|ODBC)/i;

/** The engine and container a copy was made in: recorded at create, compared at every later use. */
export interface DockerIds {
  engineId: string;
  containerId: string;
}

/** Where a tool runs in docker mode: the container, the checked endpoint, its IDs, and the container's tool variable names to clear. */
export interface DockerTarget extends DockerIds {
  container: string;
  endpoint: string;
  /** Client variables (CLIENT_ENV) of the container's own environment; cleared with `env -u` unless wts passes them. */
  unset: string[];
}

/** The engine or the container is not the recorded one: a refusal, never retried into a drop. */
export class DockerMismatch extends Error {}

/**
 * The target of `container` on the local endpoint. Throws when the endpoint is not local or docker
 * gives no IDs; with `expect` (the IDs in the record), throws DockerMismatch when the engine or the
 * container is not the one the copy was made in, or the record has no IDs.
 */
export function dockerTarget(container: string, env: NodeJS.ProcessEnv = process.env, expect?: Partial<DockerIds>, opts: { engineOnly?: boolean } = {}): DockerTarget {
  const endpoint = dockerEndpoint(env);
  if (!isLocalDockerEndpoint(endpoint)) throw new Error(`the Docker endpoint is not local (${endpoint.split("://")[0]}://...)`);
  let engineId: string;
  let c: { id: string; envNames: string[] };
  try {
    engineId = dockerSources.engineId(endpoint);
    c = dockerSources.container(container, endpoint);
  } catch (e) {
    throw new Error(`cannot read the Docker engine or container ${container} (${lastLine(e)})`);
  }
  if (!/^[\w:.-]+$/.test(engineId) || !/^[0-9a-f]{64}$/.test(c.id)) throw new Error(`docker gave no engine ID or container ID for ${container}`);
  if (expect) {
    if (expect.engineId !== engineId) throw new DockerMismatch(`the Docker engine is not the one the copy was made in (engine ${short(engineId)}, recorded ${short(expect.engineId)})`); // guard:G5.4
    // engineOnly: a read-only existence check after a recreate (prune --forget-refused), never a drop.
    if (!opts.engineOnly && expect.containerId !== c.id) throw new DockerMismatch(`container ${container} is not the one the copy was made in (id ${short(c.id)}, recorded ${short(expect.containerId)})`); // guard:G5.4
  }
  return { container, endpoint, engineId, containerId: c.id, unset: c.envNames.filter((n) => CLIENT_ENV.test(n)) };
}

function short(id: string | undefined): string {
  return id === undefined ? "none" : id.slice(0, 12);
}

function lastLine(e: unknown): string {
  const err = e as { stderr?: string; message: string };
  return (err.stderr || err.message).trim().split(/\r?\n/).pop() ?? "";
}
