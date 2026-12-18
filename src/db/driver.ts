// The database driver: one skeleton for every database type. It owns the order of the steps and
// every guard (docs/01.db-snapshots/README.md, sections 2, 3 and 6); the type's Dialect only runs
// what it is asked. Create: checks (2a), write-ahead record (2b), create and mark (2c), snapshot
// (2d), marker read back (2e), guarded rollback on failure (2f). Drop: the name comes only from
// the record (G2), then hard refusals (G4), local server (G5), marker (G3), drop.
import path from "node:path";
import { DB_VALUE_KEYS, DEFAULT_DOCKER_PORT, type DatabaseResourceConfig, type DbType, type ResourceConfig } from "../config.js";
import type { CtxWithConfig } from "../context.js";
import { WtsError } from "../errors.js";
import type { DropOptions, DropOutcome, ResourceDriver } from "../resource-driver.js";
import type { ResourceRecord } from "../resources.js";
import { DIALECTS, type Conn, type ConnInfo, type Dialect } from "./dialect.js";
import { DockerMismatch, dockerTarget } from "./docker.js";
import { envName, resolveEnvRef } from "./env-ref.js";
import { formatMarker, hardRefusal, markerRefusal, renderDbName, serverRefusal } from "./guards.js";
import { dotnetConnString } from "./conn-string.js";
import { redact } from "./redact.js";

export const databaseDriver: ResourceDriver = {
  kind: "database",

  async create(ctx, name, cfg, record) {
    const res = asDatabase(name, cfg);
    const where = `resources.${name}`;
    const d = dialectOf(res.type, where);
    const secrets: string[] = [];
    const fail = (msg: string) => new WtsError(redact(msg, secrets));

    // 2a. Checks; nothing is changed yet.
    const fromUrl = requireEnv(where, res.from, false, secrets);
    const adminUrl = requireEnv(where, res.admin, true, secrets);
    const from = parseConn(d, fromUrl, `${where}.from`, secrets);
    const admin = parseConn(d, adminUrl, `${where}.admin`, secrets);
    const database = renderDbName(res.name, ctx.current);
    if (database.length > d.maxNameLength) throw fail(`${where}.name: ${database} is ${database.length} characters; ${d.type} allows ${d.maxNameLength}. Shorten the name template or the worktree folder name (wts never truncates)`); // guard:LEN
    const target = { database, source: from.database, worktree: ctx.current, host: from.host, port: from.port };
    const refusal =
      hardRefusal(target, d, { where, template: res.name, admin }) ??
      (await serverRefusal({ where, host: from.host, port: from.port, allowHosts: res.allowHosts, docker: res.docker, dockerPort: res.dockerPort }, d));
    if (refusal) throw fail(`${where}: refusing to create ${database}: ${refusal}`);
    const storeId = ctx.store.id();
    const conn: Conn = { url: adminUrl, info: admin, docker: res.docker, dockerPort: res.dockerPort };
    if (res.docker) conn.dockerTarget = await step(secrets, async () => dockerTarget(res.docker!)); // the endpoint G5 checked, re-checked; its engine and container IDs go into the record
    await step(secrets, () => d.checkTools(conn));
    // G1 at create runs under every guard setting (review B6, owner's decision 2026-12-08): the
    // restore runs the source's own code (CHECK functions, defaults, index expressions) as the
    // admin role, so a create and its restore run only as the restricted role `wts db setup`
    // makes. The source is trusted development data; its code runs with that role's rights only.
    const why = await step(secrets, () => d.canDropSource(conn, from.database));
    if (why !== null) throw fail(`${where}: role ${admin.user} can drop or alter the source database ${from.database} (${why}). wts creates and restores copies only as a role that cannot, because the source's own functions run as that role while copying: run \`wts db setup\``); // guard:G1
    if (await step(secrets, () => d.exists(conn, database))) throw fail(`${where}: database ${database} already exists and wts did not create it; wts never takes over a database it finds by name`); // guard:G2

    // 2b. Write-ahead: recorded before the server is touched, so a crash leaves a record for prune.
    const rec: ResourceRecord = {
      kind: "database",
      phase: "creating",
      values: {},
      db: { type: d.type, host: from.host, port: from.port, ...(conn.dockerTarget ? { docker: res.docker, dockerPort: res.dockerPort, dockerEngineId: conn.dockerTarget.engineId, dockerContainerId: conn.dockerTarget.containerId } : {}), database, source: from.database, fromEnv: envName(res.from), adminEnv: envName(res.admin) },
      createdAt: new Date().toISOString(),
    };
    record(rec);
    console.error(`creating ${name} for ${path.basename(ctx.current)}: ${d.type} snapshot ${from.database} -> ${database}${res.docker ? ` (docker ${res.docker})` : ""}`);
    try {
      // 2c-2e.
      // mssql (createsBySnapshot): the clone procedure creates the database and writes the marker (6c, 7p).
      const marker = { wts: storeId, worktree: ctx.current, database, source: from.database };
      const text = formatMarker({ ...marker, created: rec.createdAt });
      if (!d.createsBySnapshot) {
        await d.createDatabase(conn, database);
        await d.writeMarker(conn, database, text);
      }
      await d.snapshot(conn, from.database, database, res.timeoutSec, (line) => console.error(`  ${name}| ${redact(line, secrets)}`), d.createsBySnapshot ? text : undefined);
      const back = markerRefusal(await d.readMarker(conn, database), marker);
      if (back) throw new Error(`the marker read back from ${database} does not match: ${back}`);
    } catch (e) {
      // 2f. The guarded drop path removes the half copy; if it cannot, the record stays for prune.
      const why = redact((e as Error).message, secrets);
      const outcome = await guardedDrop(ctx, ctx.current, name, rec, { force: false });
      if (outcome === null) {
        record(null);
        throw fail(`${where}: create failed (${why}); the half copy was dropped. Nothing was started.`);
      }
      const reason = "refused" in outcome ? outcome.refused : outcome.failed;
      record("refused" in outcome ? { ...rec, phase: "refused", dropError: reason } : { ...rec, removing: new Date().toISOString(), dropError: reason });
      throw fail(`${where}: create failed (${why}); the half copy could not be dropped (${reason}), so it stays recorded for \`wts prune\`. Nothing was started.`);
    }
    return { ...rec, phase: "ready" };
  },

  drop: (ctx, worktree, name, rec, opts) => guardedDrop(ctx, worktree, name, rec, opts),

  /**
   * `wts prune --forget-refused` for a live worktree (13e review): forget only when the copy is
   * confirmed absent on the recorded server and, in docker mode, the recorded engine. The container
   * may have been recreated (13d review M14), so its ID is not compared; this is one read of the
   * catalog by name, never a drop. The same G4.0 and G5 checks as a drop come first.
   */
  async confirmGone(ctx, worktree, name, rec) {
    const db = rec.db;
    if (!db) return "its record names no database";
    const d = DIALECTS[db.type];
    if (!d) return `${db.type} databases are not supported by this version of wts`;
    const cfg = current(ctx, name);
    const secrets: string[] = [];
    try {
      const adminRef = adminOf(ctx, name, rec);
      if ("refused" in adminRef) return adminRef.refused;
      const adminUrl = resolveEnvRef(adminRef.ref);
      if (adminUrl === undefined) return notSetMessage(envName(adminRef.ref));
      secrets.push(adminUrl);
      const admin = parseConn(d, adminUrl, `resources.${name}.admin`, secrets);
      const dockerPort = db.dockerPort ?? DEFAULT_DOCKER_PORT[db.type];
      const refusal =
        hardRefusal({ database: db.database, source: db.source, worktree, host: db.host, port: db.port }, d, { where: `resources.${name}`, admin }) ??
        (await serverRefusal({ where: `resources.${name}`, host: db.host, port: db.port, allowHosts: cfg?.allowHosts ?? [], docker: db.docker, dockerPort }, d));
      if (refusal) return refusal;
      const conn: Conn = { url: adminUrl, info: admin, docker: db.docker, dockerPort };
      if (db.docker) conn.dockerTarget = dockerTarget(db.docker, process.env, { engineId: db.dockerEngineId, containerId: db.dockerContainerId }, { engineOnly: true });
      return (await d.exists(conn, db.database)) ? `${db.database} still exists` : null;
    } catch (e) {
      return `cannot check whether ${db.database} still exists (${redact((e as Error).message, secrets)})`;
    }
  },

  /**
   * Computed when rendered: the url carries the admin role's password, so it is never stored (7d).
   * The role comes from the current wts.json `admin`, never from the record (see adminOf).
   */
  values(ctx, name, rec) {
    const db = dbOf(rec);
    const d = dialectOf(db.type, `resources.${name}`);
    const admin = adminOf(ctx, name, rec);
    if ("refused" in admin) throw new WtsError(`resources.${name}: ${admin.refused}`);
    const url = resolveEnvRef(admin.ref);
    if (url === undefined) throw new WtsError(notSetMessage(envName(admin.ref)));
    const info = d.parse(url);
    return {
      name: db.database,
      host: db.host,
      port: String(db.port),
      user: info.user,
      url: d.withDatabase(url, db.database),
      dotnet: dotnetConnString(db.type, { host: db.host, port: db.port, database: db.database, user: info.user, password: info.password }),
    };
  },

  describe: () => `values: ${DB_VALUE_KEYS.join(", ")}`,

  subject(name, rec) {
    const db = dbOf(rec);
    return `${name} ${db.database} (${db.type}, ${db.host}:${db.port}${db.docker ? `, docker ${db.docker}` : ""})`;
  },

  target(_ctx, _worktree, _name, rec) {
    const db = dbOf(rec);
    return `${db.type}://${db.host.toLowerCase()}:${db.port}/${db.database}`;
  },
};

/**
 * 3a-3e for one record: used by `wts remove` / `wts prune` and by the rollback of a failed create.
 * The target is the recorded database only. Nothing that touches the server runs before G4 and
 * G5 passed; the drop runs only when the marker matches (G3). A record refused before is never
 * dropped (`refusedBefore`): it is forgotten only when the database is gone.
 */
async function guardedDrop(ctx: CtxWithConfig, worktree: string, name: string, rec: ResourceRecord, opts: DropOptions): Promise<DropOutcome> {
  const where = `resources.${name}`;
  const db = rec.db;
  if (!db) return { refused: "its record names no database" };
  const d = DIALECTS[db.type];
  if (!d) return { failed: `${db.type} databases are not supported by this version of wts` };
  const cfg = current(ctx, name);
  const secrets: string[] = [];
  const refuse = (why: string): DropOutcome => {
    const reason = redact(why, secrets);
    console.error(`refusing to drop ${db.database} of ${worktree}: ${reason}`);
    return { refused: reason };
  };

  // The drop role comes from wts.json only (G1 must hold when resources.json is edited).
  const adminRef = adminOf(ctx, name, rec);
  if ("refused" in adminRef) return "failed" in adminRef ? { failed: adminRef.refused } : refuse(adminRef.refused);
  const adminUrl = resolveEnvRef(adminRef.ref);
  if (adminUrl === undefined) return { failed: notSetMessage(envName(adminRef.ref)) };
  let admin: ConnInfo;
  let currentSource: string | undefined;
  try {
    admin = parseConn(d, adminUrl, `${where}.admin`, secrets);
    const fromUrl = cfg ? resolveEnvRef(cfg.from) : undefined;
    if (fromUrl !== undefined) currentSource = parseConn(d, fromUrl, `${where}.from`, secrets).database;
  } catch (e) {
    return { failed: redact((e as Error).message, secrets) };
  }
  const target = { database: db.database, source: db.source, worktree, host: db.host, port: db.port };
  const dockerPort = db.dockerPort ?? DEFAULT_DOCKER_PORT[db.type];
  const refusal =
    hardRefusal(target, d, { where, currentSource, template: cfg?.name, admin }) ??
    (await serverRefusal({ where, host: db.host, port: db.port, allowHosts: cfg?.allowHosts ?? [], docker: db.docker, dockerPort }, d));
  if (refusal) return refuse(refusal);

  const conn: Conn = { url: adminUrl, info: admin, docker: db.docker, dockerPort };
  try {
    // Bound to the daemon, not the address: the engine and container must be the recorded ones
    // before any docker exec (review B5/B8). A record without them is refused too.
    if (db.docker) conn.dockerTarget = dockerTarget(db.docker, process.env, { engineId: db.dockerEngineId, containerId: db.dockerContainerId });
    if (!(await d.exists(conn, db.database))) {
      console.error(`${db.database} of ${worktree} is already gone; forgetting its record`);
      return null;
    }
    if (opts.refusedBefore) return refuse(`refused before (${rec.dropError ?? "no reason recorded"}); wts never turns a refusal into a drop`); // guard:REFUSED
    // G1 at drop (13b review M7): the role that drops must still be one that cannot drop the
    // source. Not a refusal of this copy (its marker is not in question): the drop waits, and
    // `wts prune --yes` retries it once the admin role is fixed.
    // Review M12: a recorded source that no longer exists cannot be dropped, so it does not block
    // the drop; the dialect still checks the role. PR #18 review B1: the source wts.json names now
    // (renamed or replaced) is probed too and must exist, so a gone recorded name never skips the
    // probe of a live source. Without a readable `from`, the recorded source must exist (as before M12).
    if (cfg?.guard === "server") {
      for (const { source, missingSource } of g1Sources(db.source, currentSource)) {
        const why = await d.canDropSource(conn, source, { missingSource });
        if (why !== null) return { failed: `role ${admin.user} can drop the source database ${source} (${why}); wts drops only as a role that cannot. Run \`wts db setup\`, or set "guard": "wts"`, what: db.database }; // guard:G1.drop
      }
    }
    const marker = await d.readMarker(conn, db.database);
    const bad = markerRefusal(marker, { wts: ctx.store.id(), worktree, database: db.database, source: db.source });
    if (bad) return refuse(bad);
    console.log(`dropping ${name} of ${path.basename(worktree)}: ${db.database} (${db.type}${db.docker ? `, docker ${db.docker}` : ""})`);
    console.log(`  ${name}| marker ok: wts ${ctx.store.id()}, worktree ${worktree}, source ${db.source}`);
    await d.dropDatabase(conn, db.database, { force: opts.force, marker: marker! });
    return null;
  } catch (e) {
    if (e instanceof DockerMismatch) return refuse(e.message);
    return { failed: redact((e as Error).message, secrets), what: db.database };
  }
}

/**
 * The sources G1 probes at drop, current first: the one wts.json's `from` names now must exist
 * (missingSource "error"); the recorded one may be gone ("pass") only when the current one is
 * known, since a recorded name that vanished may have been renamed into a live source.
 */
export function g1Sources(recorded: string, current: string | undefined): { source: string; missingSource: "error" | "pass" }[] {
  if (current === undefined) return [{ source: recorded, missingSource: "error" }];
  if (current === recorded) return [{ source: recorded, missingSource: "pass" }];
  return [
    { source: current, missingSource: "error" },
    { source: recorded, missingSource: "pass" },
  ];
}

/**
 * The admin connection of a record: wts.json's `admin` of that resource, the role that wts db
 * setup made unable to drop the source (G1). The record only names it, and a record that names
 * another variable is refused: an edited resources.json must not choose the role that drops, nor
 * the credentials the app gets. wts.json without the resource: not refused, only not possible now
 * (`failed`), since the file may come back (a branch switch).
 */
function adminOf(ctx: CtxWithConfig, name: string, rec: ResourceRecord): { ref: string } | { refused: string; failed?: true } {
  const cfg = current(ctx, name);
  const db = dbOf(rec);
  if (!cfg) return { refused: `wts.json has no database resource "${name}" any more; wts takes the role that drops only from its admin. Put resources.${name} back in wts.json and run \`wts prune --yes\`, or a person drops ${dbOf(rec).database} and removes the record`, failed: true };
  if (envName(cfg.admin) !== db.adminEnv) return { refused: `its record names the admin variable ${db.adminEnv}, but resources.${name}.admin is ${cfg.admin}; wts takes the role that drops only from wts.json` }; // guard:B1
  return { ref: cfg.admin };
}

function asDatabase(name: string, cfg: ResourceConfig): DatabaseResourceConfig {
  if (cfg.type === undefined) throw new Error(`resources.${name} has no type; it is not a database resource`);
  return cfg;
}

/** wts.json's entry for `name` while it is still a database resource. */
function current(ctx: CtxWithConfig, name: string): DatabaseResourceConfig | undefined {
  const cfg = ctx.config.resources[name];
  return cfg && cfg.type !== undefined ? cfg : undefined;
}

function dbOf(rec: ResourceRecord) {
  if (!rec.db) throw new WtsError("a database record without its database (resources.json was edited?)");
  return rec.db;
}

function dialectOf(type: DbType, where: string): Dialect {
  const d = DIALECTS[type];
  if (!d) throw new WtsError(`${where}: ${type} databases are not supported by this version of wts yet`);
  return d;
}

function notSetMessage(name: string): string {
  return `${name} is not set. Run \`wts db setup\` once on this machine (it creates the restricted role and saves ${name})`;
}

/** The connection string of an "env:NAME" reference; its value joins `secrets`. Never prints it. */
function requireEnv(where: string, ref: string, isAdmin: boolean, secrets: string[]): string {
  const value = resolveEnvRef(ref);
  const name = envName(ref);
  if (value === undefined) {
    throw new WtsError(isAdmin ? `${where}: ${notSetMessage(name)}` : `${where}: ${name} is not set (${where}.from: the connection string of the source database)`);
  }
  secrets.push(value);
  return value;
}

function parseConn(d: Dialect, url: string, what: string, secrets: string[]): ConnInfo {
  let info: ConnInfo;
  try {
    info = d.parse(url);
  } catch (e) {
    throw new WtsError(redact(`${what}: cannot read the connection string (${(e as Error).message})`, [url, ...secrets]));
  }
  if (info.password) secrets.push(info.password);
  return info;
}

/** A dialect call whose error message passes through redact(). */
async function step<T>(secrets: string[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new WtsError(redact((e as Error).message, secrets));
  }
}
