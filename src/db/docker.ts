// Every docker command wts runs for a database (docker port, docker exec, docker ps) talks to one
// endpoint, the one checked to be local (G5.2). Docker picks its endpoint from DOCKER_HOST,
// DOCKER_CONTEXT, the current context in DOCKER_CONFIG and its own precedence rules (13d review B5:
// DOCKER_CONTEXT went around a DOCKER_HOST-only check), so wts asks docker itself which endpoint those
// give (`docker context inspect`, with the same environment), refuses one that is not npipe:// or
// unix://, and then passes that endpoint with -H on every command, with the variables that choose an
// endpoint removed from the docker client's environment. A tool inside the container also gets no
// PG* variable of the container's own environment except the ones wts passes (review M13).
import { execFileSync } from "node:child_process";

/** The variables that choose or configure the Docker endpoint. -H is passed instead. */
export const DOCKER_ENDPOINT_ENV = /^DOCKER_(HOST|CONTEXT|CONFIG|TLS|TLS_VERIFY|CERT_PATH)$/i;

/** npipe:// (Windows) or unix:// only: a Docker engine on this machine. */
export function isLocalDockerEndpoint(endpoint: string): boolean {
  return /^(npipe|unix):\/\/./i.test(endpoint);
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
  /** The names (never the values) of the variables a `docker exec` in the container starts with. */
  envNames: (container: string, endpoint: string): string[] =>
    dockerSources
      .cli(["-H", endpoint, "inspect", "--format", '{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', container], cleanDockerEnv(process.env))
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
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
    const err = e as { stderr?: string; message: string };
    throw new Error(`cannot tell which Docker endpoint docker uses (${(err.stderr || err.message).trim().split(/\r?\n/).pop()})`);
  }
  return out.trim();
}

/** Where a tool runs in docker mode: the container, the checked endpoint, and the container's PG* names to clear. */
export interface DockerTarget {
  container: string;
  endpoint: string;
  /** PG* variables of the container's own environment; cleared with `env -u` unless wts passes them. */
  unset: string[];
}

/** The target of `container` on the local endpoint; throws when the endpoint is not local. */
export function dockerTarget(container: string, env: NodeJS.ProcessEnv = process.env): DockerTarget {
  const endpoint = dockerEndpoint(env);
  if (!isLocalDockerEndpoint(endpoint)) throw new Error(`the Docker endpoint is not local (${endpoint.split("://")[0]}://...)`);
  return { container, endpoint, unset: dockerSources.envNames(container, endpoint).filter((n) => /^PG/i.test(n)) };
}
