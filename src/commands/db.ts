// `wts db setup` (docs/01.db-snapshots/README.md 8b, G8): once per machine, makes or aligns the
// restricted role that creates, owns and drops the copies, saves its connection to the user
// environment, and checks as that role that it cannot drop or alter the source. The only wts
// command that holds a superuser connection, so it is boxed in: the connection comes from
// --superuser-env or a prompt and lives in memory for this run only; the G5 allow-list applies;
// the dialect's builder emits only role creation, alignment and GRANT; an unusable existing role is
// reported, never revoked; the end is the G1 probe create runs. planDbSetup / applyDbSetup return
// what happened and print nothing; cli.ts prints.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, loadConfig, type DatabaseResourceConfig } from "../config.js";
import { loadContext } from "../context.js";
import { WtsError } from "../errors.js";
import { isDatabaseName, replaceCredentials } from "../db/conn-string.js";
import { DIALECTS, type Conn, type ConnInfo, type Dialect, type DialectSetup, type SetupRequest } from "../db/dialect.js";
import { dockerTarget } from "../db/docker.js";
import { envName, envSources, resolveEnvRef } from "../db/env-ref.js";
import { serverRefusal } from "../db/guards.js";
import { redact } from "../db/redact.js";

/** 8b1, word for word: no wts.json, or none of its resources has a type. */
export const NO_DATABASE = "wts.json has no database resource. Run `wts init --db postgres|mssql|mysql ...` first (or `wts db add ...` when wts.json already exists)";

export interface DbSetupOptions {
  /** --resource KEY: only this one. */
  resource?: string;
  /** --no-save-env: the admin variable must already be set. */
  saveEnv: boolean;
}

/** One typed resource, read from wts.json and the environment (8b1). No connection is opened. */
export interface SetupPlan {
  name: string;
  res: DatabaseResourceConfig;
  d: Dialect & { setup: DialectSetup };
  from: ConnInfo;
  role: string;
  /** The role's password; never printed. */
  password: string;
  /** The admin connection string; built from `from` when the variable is not set (then `save`). */
  adminUrl: string;
  admin: ConnInfo;
  /** The admin variable is not set: save `adminUrl` to it (8b5). */
  save: boolean;
  saveEnv: boolean;
  /** Everything to mask in messages. */
  secrets: string[];
  /** "db: postgres, source app on localhost:5432, docker dev-pg". */
  header: string;
}

/** 8b1 for every typed resource of the wts.json in `cwd` (or only `opts.resource`). Opens no connection. */
export function planDbSetup(cwd: string, opts: DbSetupOptions): SetupPlan[] {
  const ctx = loadContext(cwd);
  if (!fs.existsSync(path.join(ctx.current, CONFIG_FILE))) throw new WtsError(NO_DATABASE, 2);
  const config = loadConfig(ctx.current);
  const typed = Object.entries(config.resources).filter((e): e is [string, DatabaseResourceConfig] => e[1].type !== undefined);
  if (typed.length === 0) throw new WtsError(NO_DATABASE, 2);
  const picked = opts.resource === undefined ? typed : typed.filter(([n]) => n === opts.resource);
  if (picked.length === 0) throw new WtsError(`resources.${opts.resource} is not a database resource in wts.json (database resources: ${typed.map(([n]) => n).join(", ")})`, 2);
  return picked.map(([name, res]) => planOne(name, res, opts));
}

function planOne(name: string, res: DatabaseResourceConfig, opts: DbSetupOptions): SetupPlan {
  const where = `resources.${name}`;
  const d = DIALECTS[res.type];
  if (!d?.setup) throw new WtsError(`${where}: ${res.type} databases are not supported by this version of wts yet`);
  const dialect = d as Dialect & { setup: DialectSetup };
  const secrets: string[] = [];
  const fail = (msg: string, code = 1) => new WtsError(redact(msg, secrets), code);

  const fromUrl = resolveEnvRef(res.from);
  if (fromUrl === undefined) throw fail(`${where}: ${envName(res.from)} is not set (${where}.from: the connection string of the source database; setup reads its server, port and database)`);
  secrets.push(fromUrl);
  const from = parse(dialect, fromUrl, `${where}.from`, secrets);

  const adminName = envName(res.admin);
  const adminSet = resolveEnvRef(res.admin);
  let role: string;
  let password: string;
  let adminUrl: string;
  if (adminSet !== undefined) {
    secrets.push(adminSet);
    const a = parse(dialect, adminSet, `${where}.admin`, secrets);
    if (a.host.toLowerCase() !== from.host.toLowerCase() || a.port !== from.port) throw fail(`${where}: ${adminName} and ${envName(res.from)} point at different servers`, 2);
    if (!a.password) throw fail(`${where}: ${adminName} has no password; setup sets the role's password from it`, 2);
    role = a.user;
    password = a.password;
    adminUrl = adminSet;
  } else {
    if (!opts.saveEnv) throw fail(`${where}: ${adminName} is not set; with --no-save-env it must be set before \`wts db setup\` (the restricted role's connection string: its user and password)`, 2);
    role = defaultRole(from.database);
    // base64url: no character a URI or a Key=Value string would need to quote.
    password = crypto.randomBytes(32).toString("base64url");
    secrets.push(password);
    adminUrl = replaceCredentials(res.type, fromUrl, role, password);
    secrets.push(adminUrl);
  }
  if (!isDatabaseName(role) || role.length > dialect.maxNameLength) throw fail(`${where}: role name ${JSON.stringify(role)} is not one wts accepts (a-z, 0-9, _ $ . -, at most ${dialect.maxNameLength} characters); name another user in ${adminName}`, 2);
  if (!/^[\x20-\x7e]+$/.test(password)) throw fail(`${where}: the password in ${adminName} must be printable ASCII`, 2);
  const admin = parse(dialect, adminUrl, `${where}.admin`, secrets);
  if (admin.user !== role || admin.password !== password || admin.host !== from.host || admin.port !== from.port || (adminSet === undefined && admin.database !== from.database)) {
    throw fail(`${where}: the connection string built for ${role} does not read back the same; set ${adminName} yourself and run setup again`);
  }
  const header = `${name}: ${res.type}, source ${from.database} on ${from.host}:${from.port}${res.docker ? `, docker ${res.docker}` : ""}`;
  return { name, res, d: dialect, from, role, password, adminUrl, admin, save: adminSet === undefined, saveEnv: opts.saveEnv, secrets, header };
}

/** `--print-sql`: the plan's header and every statement, the password as a placeholder; nothing runs. */
export function setupSqlText(p: SetupPlan): string[] {
  return [`-- ${p.header}`, ...p.d.setup.printSql(request(p))];
}

/** The superuser for this run: a connection string, or a user and password from the prompt. Never stored. */
export type Superuser = { url: string } | { user: string; password: string };

export type SetupStatus = "ok" | "created" | "granted" | "aligned" | "unchanged" | "saved" | "warning";
export interface SetupLine {
  status: SetupStatus;
  text: string;
}

/**
 * 8b2-8b8 for one plan. `superuser` is asked only after the server and the tools passed. Each line
 * goes to `onLine` as it happens and into the returned list; throws (redacted) on the first failure.
 * Every statement run before a failure is safe to repeat, so running setup again is the recovery.
 */
export async function applyDbSetup(p: SetupPlan, superuser: (p: SetupPlan) => Promise<Superuser>, onLine: (l: SetupLine) => void = () => {}): Promise<SetupLine[]> {
  const where = `resources.${p.name}`;
  const lines: SetupLine[] = [];
  const say = (status: SetupStatus, text: string) => {
    const l = { status, text: redact(text, p.secrets) };
    lines.push(l);
    onLine(l);
  };
  const step = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw new WtsError(redact((e as Error).message, p.secrets), e instanceof WtsError ? e.exitCode : 1);
    }
  };
  const { res, d, from } = p;

  // 8b1: the allow-list (G5) on the source's server, setup included (G8 rule 2).
  const refusal = await serverRefusal({ where, host: from.host, port: from.port, allowHosts: res.allowHosts, docker: res.docker, dockerPort: res.dockerPort }, d);
  if (refusal) throw new WtsError(redact(`${where}: refusing setup: ${refusal}`, p.secrets), 2);
  const target = res.docker ? await step(() => dockerTarget(res.docker!)) : undefined;
  const conn = (info: ConnInfo, url: string): Conn => ({ url, info, docker: res.docker, dockerPort: res.dockerPort, ...(target ? { dockerTarget: target } : {}) });

  // 8b2: the tools, before anyone types a password.
  say("ok", `tools: ${await step(() => d.setup.toolVersions(conn(from, "")))}: ok`);

  // 8b3: the superuser, for this run only, on the source's server, connected to the source.
  const su = await step(() => superuser(p));
  let suInfo: ConnInfo;
  let suUrl = "";
  if ("url" in su) {
    p.secrets.push(su.url);
    suUrl = su.url;
    const parsed = parse(d, su.url, "the superuser connection", p.secrets);
    if (parsed.host.toLowerCase() !== from.host.toLowerCase() || parsed.port !== from.port) throw new WtsError(`${where}: the superuser connection points at another server than ${envName(res.from)}`, 2);
    suInfo = { ...parsed, database: from.database };
  } else {
    if (su.password) p.secrets.push(su.password);
    suInfo = { host: from.host, port: from.port, database: from.database, user: su.user, ...(su.password ? { password: su.password } : {}) };
  }
  if (suInfo.password) p.secrets.push(suInfo.password);
  const req = request(p);
  const suConn = conn(suInfo, suUrl);
  const state = await step(() => d.setup.inspect(suConn, req));
  say("ok", `superuser ${suInfo.user}: ok (used for this run only, not stored)`);

  // 8b4: the role and its grants (only CREATE ROLE, ALTER ROLE of its own attributes, GRANT: G8 rule 3).
  for (const s of await step(() => d.setup.plan(state, req))) {
    if (s.sql !== undefined) await step(() => d.setup.execute(suConn, s.sql!));
    say(s.status, s.text);
  }

  // 8b5: the restricted role's connection, to the user environment (7h); the name only, never the value.
  const adminName = envName(res.admin);
  if (p.save) {
    await step(() => envSources.saveUserEnv(adminName, p.adminUrl));
    process.env[adminName] = p.adminUrl;
    say("saved", `saved ${adminName} to your user environment (value not shown)`);
  } else say("unchanged", `unchanged ${adminName} (already set)`);

  // 8b6: as the restricted role, the probe create runs (G8 rule 5).
  const why = await step(() => d.canDropSource(conn(p.admin, p.adminUrl), from.database));
  if (why !== null) throw new WtsError(redact(`${where}: check as ${p.role} failed: it can drop or alter ${from.database} (${why})`, p.secrets));
  say("ok", `check as ${p.role}: cannot drop or alter ${from.database}: ok`);

  // 8b7: read-only warnings.
  for (const w of d.setup.warnings(state, req)) say("warning", w);
  return lines;
}

/** The terminal, replaced by tests. */
export const promptSources = {
  isTTY: (): boolean => Boolean(process.stdin.isTTY),
  ask: (question: string, hidden: boolean): Promise<string> => promptLine(question, hidden),
};

/** What `promptLine` reads from and writes to: a terminal's stdin (raw mode) and stderr. */
export interface PromptIO {
  input: NodeJS.ReadableStream & { setRawMode?: (on: boolean) => unknown };
  output: { write(s: string): unknown };
}

/**
 * One line from the terminal, in raw mode so that wts, not the terminal, decides what is shown and
 * what Ctrl+C does: a visible answer is echoed as typed, a `hidden` one echoes nothing (not even
 * `*`). Backspace removes the last character, Enter ends the line, Ctrl+C or the end of the input
 * rejects with "cancelled" (exit 2) before anything is returned, other control characters are
 * ignored. Raw mode is switched off again on every way out.
 */
export function promptLine(question: string, hidden: boolean, io: PromptIO = { input: process.stdin, output: process.stderr }): Promise<string> {
  return new Promise((resolve, reject) => {
    const { input, output } = io;
    output.write(question);
    let text = "";
    const raw = typeof input.setRawMode === "function";
    if (raw) input.setRawMode!(true);
    input.setEncoding("utf8");
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      input.off("end", onEnd);
      if (raw) input.setRawMode!(false);
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(text);
    };
    const onEnd = () => done(new WtsError("cancelled", 2));
    const onData = (chunk: string | Buffer) => {
      for (const c of String(chunk)) {
        if (c === "\u0003") return done(new WtsError("cancelled", 2));
        if (c === "\r" || c === "\n") return done();
        if (c === "\u007f" || c === "\b") {
          if (text.length > 0 && !hidden) output.write("\b \b");
          text = [...text].slice(0, -1).join("");
        } else if (c >= " ") {
          text += c;
          if (!hidden) output.write(c);
        }
      }
    };
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}

/**
 * 8b3: where the superuser comes from. `--superuser-env NAME` reads only this process's environment
 * (never the saved user environment: it is meant to be set for this one command); else a prompt on
 * a terminal; else a refusal.
 */
export function superuserFrom(superuserEnv: string | undefined): (p: SetupPlan) => Promise<Superuser> {
  return async (p) => {
    if (superuserEnv !== undefined) {
      const url = process.env[superuserEnv];
      if (url === undefined || url === "") throw new WtsError(`--superuser-env ${superuserEnv}: ${superuserEnv} is not set (set it only for this command)`, 2);
      return { url };
    }
    if (!promptSources.isTTY()) throw new WtsError("pass --superuser-env NAME, set only for this command", 2);
    const def = p.d.setup.superuserDefault;
    const user = (await promptSources.ask(`superuser for this run only, not stored. user [${def}]: `, false)).trim() || def;
    const password = await promptSources.ask("password: ", true);
    return { user, password };
  };
}

/** The role setup makes when the admin variable is not set. */
const defaultRole = (source: string) => `wts_${source}`;

function request(p: SetupPlan): SetupRequest {
  return { role: p.role, password: p.password, source: p.from.database, fromUser: p.from.user, fromEnv: envName(p.res.from), nameTemplate: p.res.name, adminEnv: envName(p.res.admin), defaultRole: defaultRole(p.from.database) };
}

function parse(d: Dialect, url: string, what: string, secrets: string[]): ConnInfo {
  let info: ConnInfo;
  try {
    info = d.parse(url);
  } catch (e) {
    throw new WtsError(redact(`${what}: cannot read the connection string (${(e as Error).message})`, [url, ...secrets]));
  }
  if (info.password) secrets.push(info.password);
  return info;
}
