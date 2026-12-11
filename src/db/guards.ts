// The guards of the database driver (README of docs/01.db-snapshots, section 6), written once for
// every type. Each check returns why it refuses, or null. Every guard line carries a `guard:` tag:
// each has a test that fails when that line is removed.
import path from "node:path";
import { samePath } from "../owner.js";
import { isDatabaseName } from "./conn-string.js";
import type { ConnInfo, Dialect, SetupRequest } from "./dialect.js";
import { dockerEndpoint, dockerSources, isLocalDockerEndpoint } from "./docker.js";

/** `{worktree}` in a database name: the folder name, lower case, anything outside a-z 0-9 _ becomes _. */
export function foldWorktree(worktree: string): string {
  return path.basename(worktree).toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

/** The database name of `worktree` from the wts.json `name` template (checked at load time: {worktree} is its only token). */
export function renderDbName(template: string, worktree: string): string {
  return template.split("{worktree}").join(foldWorktree(worktree));
}

/** What a create or drop acts on. */
export interface DbTarget {
  database: string;
  source: string;
  worktree: string;
  host: string;
  port: number;
}

export interface HardRefusalInput {
  /** `resources.<name>`, for messages. */
  where: string;
  /** The source in the current `from`, when it can be read. */
  currentSource?: string;
  /** The current wts.json name template, when wts.json still has the resource. */
  template?: string;
  /** The connection that creates and drops (admin). */
  admin?: Pick<ConnInfo, "host" | "port">;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** G4: refusals that need no server. Checked at create (2a) and again at drop (3b). */
export function hardRefusal(t: DbTarget, d: Dialect, i: HardRefusalInput): string | null {
  // Before anything reaches SQL (13d review M11): resources.json may be edited, and its names are
  // quoted into statements (the G1 probe at drop runs before the marker check).
  for (const [what, name] of [["database", t.database], ["source", t.source]] as const) {
    if (!isDatabaseName(name)) return `its ${what} name ${JSON.stringify(name)} is not one wts accepts (a-z, 0-9, _ $ . -)`; // guard:G4.0
  }
  if (eq(t.database, t.source) || (i.currentSource !== undefined && eq(t.database, i.currentSource))) return `it is the source database (${i.where}.from)`; // guard:G4.1
  if (d.systemDatabases.includes(t.database.toLowerCase())) return "it is a system database of the server"; // guard:G4.2
  if (!t.database.includes(foldWorktree(t.worktree))) return `its name does not contain the worktree part "${foldWorktree(t.worktree)}"`; // guard:G4.3
  if (i.template !== undefined && t.database !== renderDbName(i.template, t.worktree)) return `its name is not ${i.where}.name for that worktree (${renderDbName(i.template, t.worktree)})`; // guard:G4.4
  if (i.admin && !(eq(i.admin.host, t.host) && i.admin.port === t.port)) return `${i.where}.admin and ${i.where}.from point at different servers`; // guard:G4.5
  return null;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** G5 rule 1: a local server name (or a socket or pipe), or one listed in allowHosts. */
export function hostAllowed(host: string, d: Dialect, allowHosts: readonly string[]): boolean {
  const h = host.toLowerCase();
  if (h.startsWith("/") || h.startsWith("\\\\.\\pipe\\") || h.startsWith("np:")) return true;
  if (d.type === "mssql" && /^localhost\\[^\\]+$/.test(h)) return true;
  return [...LOCAL_HOSTS, ...d.localHosts, ...allowHosts].some((x) => x.toLowerCase() === h);
}

export interface ServerRefusalInput {
  where: string;
  host: string;
  /** The port of `from` on the host (docker mode: the container must publish it). */
  port: number;
  allowHosts: readonly string[];
  docker?: string;
  dockerPort: number;
}

/** G5: the server is local, and in docker mode the Docker endpoint is local and the container publishes the `from` port. */
export async function serverRefusal(i: ServerRefusalInput, d: Dialect, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!hostAllowed(i.host, d, i.allowHosts)) return `host ${i.host} is not local; wts creates and drops databases only on localhost, 127.0.0.1, ::1 or a host in ${i.where}.allowHosts`; // guard:G5.1
  if (i.docker === undefined) return null;
  // The endpoint as docker resolves it from DOCKER_HOST, DOCKER_CONTEXT and the current context (review B5).
  let endpoint: string;
  try {
    endpoint = dockerEndpoint(env);
  } catch (e) {
    return `${(e as Error).message}; wts uses only a local Docker endpoint`; // guard:G5.2
  }
  if (!isLocalDockerEndpoint(endpoint)) return `the Docker endpoint is not local (${endpoint.split("://")[0]}://..., from DOCKER_HOST, DOCKER_CONTEXT or the current docker context); wts uses only npipe:////./pipe/... or unix:///...`; // guard:G5.2
  const published = await dockerSources.hostPorts(i.docker, i.dockerPort, endpoint);
  if (!published.includes(i.port)) return `container ${i.docker} does not publish port ${i.port} of ${i.where}.from (its ${i.dockerPort}/tcp is published on ${published.join(", ") || "no port"})`; // guard:G5.3
  return null;
}

/** G3: what the marker in a copy says. */
export interface Marker {
  wts: string;
  worktree: string;
  database: string;
  source: string;
  created?: string;
}

const MARKER_PREFIX = "wts-owner:v1:";

/**
 * The marker `wts db setup` writes on a role or user it creates (decision 7n; postgres: the role's
 * comment, mysql: the user's COMMENT attribute); only one carrying exactly this is ever updated.
 */
/**
 * Review M17: the way past a refused role (postgres), user (mysql) or login (mssql). A new name in
 * the admin variable always works: setup creates that role with the password given there. Removing
 * the variable is offered only when the refused one is not the default `wts_<source>`, since
 * without the variable setup would make that same role and meet the same refusal.
 */
export function otherRoleAdvice(req: Pick<SetupRequest, "role" | "source" | "adminEnv" | "defaultRole">, kind: "role" | "user" | "login"): string {
  const admin = req.adminEnv ?? "the admin variable";
  const fallback = req.defaultRole ?? `wts_${req.source}`;
  const rename = `set ${admin} to a connection string for a ${kind} that does not exist yet (same server, its user and a password; setup creates it) and run setup again`;
  return req.role === fallback ? rename : `${rename}, or remove ${admin} so setup creates ${fallback}`;
}

export function roleMarker(role: string): string {
  return `wts-role:v1:${JSON.stringify({ role, by: "wts db setup" })}`;
}

export function formatMarker(m: Required<Marker>): string {
  // Plain ASCII (review B3): non-ASCII characters of the worktree path become JSON \uXXXX escapes,
  // so the marker means the same in every client encoding; JSON.parse in markerRefusal reads them back.
  const json = JSON.stringify({ wts: m.wts, worktree: m.worktree, database: m.database, source: m.source, created: m.created });
  return MARKER_PREFIX + json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** G3: null when the marker read from the database matches what wts recorded; else why not. */
export function markerRefusal(text: string | null, want: Marker): string | null {
  if (text === null) return "no wts marker in it"; // guard:G3.1
  let m: Partial<Marker>;
  try {
    if (!text.startsWith(MARKER_PREFIX)) throw new Error();
    m = JSON.parse(text.slice(MARKER_PREFIX.length)) as Partial<Marker>;
  } catch {
    return "its wts marker cannot be read"; // guard:G3.2
  }
  if (m.wts !== want.wts) return `its wts marker names another wts store (${m.wts}); a second clone of the repo has its own`; // guard:G3.3
  if (typeof m.worktree !== "string" || !samePath(m.worktree, want.worktree)) return `its wts marker names another worktree (${m.worktree})`; // guard:G3.4
  if (m.database !== want.database) return `its wts marker names another database (${m.database})`; // guard:G3.5
  if (m.source !== want.source) return `its wts marker names another source (${m.source})`; // guard:G3.6
  return null;
}
