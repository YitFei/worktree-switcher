// `wts db setup` (README 8b, G8) without a server: the 8b1 refusals open no connection; the
// postgres statement builder can only create, align and grant (static G8 test); the superuser is
// used for the run only (never printed, saved or on argv); an existing role that could drop the
// source is refused, never changed; a probe answer "can drop" fails setup; a second run is all
// "unchanged"; the SCRAM verifier matches RFC 7677. The real server run is in the 13e PR.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";
import { applyDbSetup, NO_DATABASE, planDbSetup, promptLine, setupSqlText, superuserFrom, promptSources, type PromptIO, type SetupLine } from "../src/commands/db.js";
import { dockerSources } from "../src/db/docker.js";
import { envSources } from "../src/db/env-ref.js";
import { otherRoleAdvice } from "../src/db/guards.js";
import { pgPrintSql, pgSetupPlan, pgSetupState, roleMarker, setupSql, sql } from "../src/db/postgres.js";
import { tools, type ToolCall, type ToolRunner } from "../src/db/run-tool.js";
import { scramMatches, scramVerifier } from "../src/db/scram.js";
import { replaceCredentials } from "../src/db/conn-string.js";

const SU_PW = "Su-Pa55word-only-this-run";
const FROM = "postgresql://app:from-Pa55@localhost:5432/app";
const ENV = ["WTS_T_FROM", "WTS_T_ADMIN", "WTS_T_SU"];

let realTools: ToolRunner;
let calls: ToolCall[];
let saved: Record<string, string | undefined>;
let userEnv: Map<string, string>;
let realUserEnv: typeof envSources.userEnv;
let realSave: typeof envSources.saveUserEnv;
let realCli: typeof dockerSources.cli;

/** The server's state, as the fake answers the setup queries. */
let server: { role: string | null; probe: string; super: boolean; version: string; rowSecurity: number; trust: string; roleName: string; others: Map<string, string> };

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.WTS_T_FROM = FROM;
  delete process.env.WTS_T_ADMIN;
  process.env.WTS_T_SU = `postgresql://postgres:${SU_PW}@localhost:5432/postgres`;
  userEnv = new Map();
  realUserEnv = envSources.userEnv;
  realSave = envSources.saveUserEnv;
  envSources.userEnv = (n) => userEnv.get(n);
  envSources.saveUserEnv = (n, v) => void userEnv.set(n, v);
  realCli = dockerSources.cli;
  dockerSources.cli = (args) => assert.fail(`no docker call expected: ${args.join(" ")}`);
  // `role` is the row of `roleName` (wts_app until setup creates another); `others` are rows of other existing roles.
  server = { role: null, probe: "wts_app|wts_app|false|false|false|app|160004", super: true, version: "160004", rowSecurity: 0, trust: "", roleName: "wts_app", others: new Map() };
  calls = [];
  realTools = { ...tools };
  tools.run = async (call) => {
    calls.push(call);
    if (call.argv[1] === "--version") return `${call.argv[0]} (PostgreSQL) 16.4\n`;
    const s = call.stdin ?? "";
    const user = call.argv[call.argv.indexOf("-U") + 1];
    if (s === setupSql.rights()) return `${user}|${user}|${server.super}|${server.version}\n`;
    if (s.startsWith("SELECT pg_catalog.pg_get_userbyid(d.datdba)")) return `app|${server.rowSecurity}|false|true|true\n`;
    if (s.startsWith("SELECT a.rolsuper")) {
      const asked = /WHERE a\.rolname = E'([^']+)'/.exec(s)![1];
      const row = asked === server.roleName ? server.role : (server.others.get(asked) ?? null);
      return row === null ? "" : `${row}\n`;
    }
    if (s === setupSql.trust()) return `${server.trust}\n`;
    if (s.startsWith("SELECT session_user || '|' || current_user || '|' || r.rolsuper")) return `${server.probe.replaceAll("wts_app", user)}\n`;
    const create = /^BEGIN;\nCREATE ROLE "([a-z0-9_]+)" .* PASSWORD E'(SCRAM-SHA-256\$[^']+)';\nCOMMENT ON ROLE "\1" IS E'([^']+)';\nCOMMIT;$/.exec(s);
    if (create) {
      server.roleName = create[1];
      server.role = `false|true|true|false|false|true|false|false|true|false|${create[2]}|${create[3]}`;
      return "";
    }
    const pw = /^ALTER ROLE "([a-z0-9_]+)" PASSWORD E'([^']+)';$/.exec(s);
    if (pw && pw[1] === server.roleName && server.role) server.role = server.role.replace(/\|[^|]*$/, `|${pw[2]}`);
    if (s === `GRANT pg_read_all_data TO "${server.roleName}";` && server.role) server.role = server.role.replace(/^((?:[^|]*\|){6})false\|false/, "$1true|true");
    return "";
  };
  tools.pipe = async () => assert.fail("no snapshot in setup");
});
afterEach(() => {
  Object.assign(tools, realTools);
  envSources.userEnv = realUserEnv;
  envSources.saveUserEnv = realSave;
  dockerSources.cli = realCli;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A git repo with `wts.json` (or none), for planDbSetup. */
function repo(config: object | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wts-setup-"));
  execFileSync("git", ["init", "-q", dir]);
  if (config) fs.writeFileSync(path.join(dir, "wts.json"), JSON.stringify(config));
  return dir;
}
const SERVICES = { api: { port: 47941, cmd: "x" } };
const DB = { type: "postgres", from: "env:WTS_T_FROM", admin: "env:WTS_T_ADMIN", name: "app_{worktree}" };

async function setupRun(dir: string, superuserEnv: string | undefined = "WTS_T_SU"): Promise<{ lines: SetupLine[]; error?: Error }> {
  const lines: SetupLine[] = [];
  try {
    for (const p of planDbSetup(dir, { saveEnv: true })) await applyDbSetup(p, superuserFrom(superuserEnv || undefined), (l) => lines.push(l));
    return { lines };
  } catch (e) {
    return { lines, error: e as Error };
  }
}

// ---- 8b1: refusals before any connection -------------------------------------------------------

test("8b1: no wts.json gives the 8b1 message word for word and opens no connection", () => {
  const dir = repo(null);
  assert.throws(() => planDbSetup(dir, { saveEnv: true }), (e: Error) => e.message === NO_DATABASE);
  assert.equal(NO_DATABASE, "wts.json has no database resource. Run `wts init --db postgres|mssql|mysql ...` first (or `wts db add ...` when wts.json already exists)");
  assert.deepEqual(calls, []);
});

test("8b1: a wts.json with only command resources gives the same message and opens no connection", () => {
  const dir = repo({ resources: { cache: { create: "echo x", drop: "echo y" } }, services: SERVICES });
  assert.throws(() => planDbSetup(dir, { saveEnv: true }), (e: Error) => e.message === NO_DATABASE);
  const none = repo({ services: SERVICES });
  assert.throws(() => planDbSetup(none, { saveEnv: true }), (e: Error) => e.message === NO_DATABASE);
  assert.deepEqual(calls, []);
});

test("8b1: --resource names a database resource; from must be set; --no-save-env needs the admin variable", () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  assert.throws(() => planDbSetup(dir, { saveEnv: true, resource: "cache" }), /resources\.cache is not a database resource in wts\.json \(database resources: db\)/);
  assert.throws(() => planDbSetup(dir, { saveEnv: false }), /WTS_T_ADMIN is not set; with --no-save-env it must be set before `wts db setup`/);
  delete process.env.WTS_T_FROM;
  assert.throws(() => planDbSetup(dir, { saveEnv: true }), /resources\.db: WTS_T_FROM is not set/);
  assert.deepEqual(calls, []);
});

test("8b3: without --superuser-env and without a terminal, setup stops before asking", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const tty = promptSources.isTTY;
  promptSources.isTTY = () => false;
  try {
    const r = await setupRun(dir, "");
    assert.equal(r.error?.message, "pass --superuser-env NAME, set only for this command");
    assert.ok(calls.every((c) => c.argv[1] === "--version"), "only the tool check ran");
  } finally {
    promptSources.isTTY = tty;
  }
});

// ---- 8b3: the hidden superuser prompt (owner, 2026-12-11: the password only from this prompt) ---

/** A fake terminal: stdin with raw mode recorded, and everything written to stderr. */
function fakeTerminal(): { io: PromptIO; input: PassThrough; raw: boolean[]; shown: () => string } {
  const input = new PassThrough();
  const raw: boolean[] = [];
  let out = "";
  const io: PromptIO = { input: Object.assign(input, { setRawMode: (on: boolean) => raw.push(on) }), output: { write: (s: string) => (out += s) } };
  return { io, input, raw, shown: () => out };
}
const typed = (input: PassThrough, ...chunks: string[]) => setImmediate(() => chunks.forEach((c) => input.write(c)));

test("8b3 prompt: a hidden answer echoes nothing, backspace removes a character, Enter ends it; raw mode on, then off", async () => {
  const t = fakeTerminal();
  const answer = promptLine("password: ", true, t.io);
  typed(t.input, "Su-Pa5", "x", "\u007f", "5word\b", "d", "\r", "ignored after Enter");
  assert.equal(await answer, "Su-Pa55word");
  assert.equal(t.shown(), "password: \n", "only the question and a newline: no character, no *");
  assert.deepEqual(t.raw, [true, false]);
  // Windows consoles send \b for backspace, others \x7f; a line feed ends the line too.
  const u = fakeTerminal();
  const second = promptLine("password: ", true, u.io);
  typed(u.input, "ab\bc\u001b\n");
  assert.equal(await second, "ac", "control characters (ESC) are not part of the answer");
});

test("8b3 prompt: a visible answer (the user name) is echoed as typed, backspace erases on screen", async () => {
  const t = fakeTerminal();
  const answer = promptLine("user [postgres]: ", false, t.io);
  typed(t.input, "postgrez", "\u007f", "s\r");
  assert.equal(await answer, "postgres");
  assert.equal(t.shown(), "user [postgres]: postgrez\b \bs\n");
  assert.deepEqual(t.raw, [true, false]);
});

test("8b3 prompt: Ctrl+C or the end of the input cancels (exit 2), raw mode is switched off", async () => {
  for (const end of ["\u0003", null]) {
    const t = fakeTerminal();
    const answer = promptLine("password: ", true, t.io);
    setImmediate(() => (end === null ? t.input.end("secr") : t.input.write(`secr${end}et\r`)));
    await assert.rejects(answer, (e: Error & { exitCode?: number }) => e.message === "cancelled" && e.exitCode === 2);
    assert.deepEqual(t.raw, [true, false]);
    assert.ok(!t.shown().includes("secr"));
  }
});

/** Setup with the superuser typed at the prompt (no --superuser-env), on a fake terminal. */
async function promptedRun(dir: string, keys: string[]): Promise<{ r: Awaited<ReturnType<typeof setupRun>>; shown: string }> {
  const t = fakeTerminal();
  const real = { ...promptSources };
  promptSources.isTTY = () => true;
  promptSources.ask = (q, hidden) => {
    const answer = promptLine(q, hidden, t.io);
    typed(t.input, keys.shift() ?? "\u0003");
    return answer;
  };
  try {
    return { r: await setupRun(dir, ""), shown: t.shown() };
  } finally {
    Object.assign(promptSources, real);
  }
}

test("8b3 prompt: Ctrl+C at the password stops setup before any connection as the superuser; nothing created or saved", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const { r, shown } = await promptedRun(dir, ["\r", "Su-Pa5\u0003"]);
  assert.equal(r.error?.message, "cancelled");
  assert.equal((r.error as { exitCode?: number }).exitCode, 2);
  assert.ok(calls.every((c) => c.argv[1] === "--version"), "only the tool check ran (8b2 comes before the prompt)");
  assert.deepEqual(r.lines.map((l) => l.text), ["tools: psql, pg_dump, pg_restore 16 on PATH: ok"]);
  assert.equal(userEnv.size, 0);
  assert.equal(shown, "superuser for this run only, not stored. user [postgres]: \npassword: \n");
});

test("8b3 prompt: the typed superuser is used for the run only: in PGPASSWORD, never on argv, stdin, a line, the terminal, an error, wts.json or the store", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const { r, shown } = await promptedRun(dir, ["\r", `${SU_PW}\r`]);
  assert.equal(r.error, undefined, r.error?.message);
  assert.ok(r.lines.some((l) => l.text === "superuser postgres: ok (used for this run only, not stored)"), "the default user");
  assert.equal(shown, "superuser for this run only, not stored. user [postgres]: \npassword: \n");
  const suCalls = calls.filter((c) => c.argv[0] === "psql" && c.argv[c.argv.indexOf("-U") + 1] === "postgres");
  assert.ok(suCalls.length > 0 && suCalls.every((c) => c.env?.PGPASSWORD === SU_PW), "only in PGPASSWORD");
  const everything = [shown, JSON.stringify(r.lines), userEnv.get("WTS_T_ADMIN") ?? "", ...calls.map((c) => c.argv.join(" ")), ...calls.map((c) => c.stdin ?? ""), fs.readFileSync(path.join(dir, "wts.json"), "utf8")];
  for (const text of everything) assert.ok(!text.includes(SU_PW), text);
  assert.ok(!fs.existsSync(path.join(dir, ".git", "wts", "resources.json")));
  // An error that carries the typed password (e.g. a tool echoing its environment) is redacted.
  const failing = repo({ resources: { db: DB }, services: SERVICES });
  const run = tools.run;
  tools.run = async (call, timeoutSec) => (call.env?.PGPASSWORD === SU_PW ? Promise.reject(new Error(`psql: failed with PGPASSWORD=${SU_PW}`)) : run(call, timeoutSec));
  const bad = await promptedRun(failing, ["postgres\r", `${SU_PW}\r`]);
  assert.ok(bad.r.error, "it failed");
  assert.ok(!bad.r.error!.message.includes(SU_PW), bad.r.error!.message);
});

// ---- the run: superuser for this run only; second run unchanged --------------------------------

test("setup creates the role, saves the admin variable, checks as the role; the superuser is never printed, saved or on argv; a second run is all unchanged", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const first = await setupRun(dir);
  assert.equal(first.error, undefined, first.error?.message);
  assert.deepEqual(
    first.lines.map((l) => `${l.status}: ${l.text}`),
    [
      "ok: tools: psql, pg_dump, pg_restore 16 on PATH: ok",
      "ok: superuser postgres: ok (used for this run only, not stored)",
      "created: created role wts_app (LOGIN CREATEDB; password sent pre-hashed)",
      "granted: granted pg_read_all_data to wts_app",
      "saved: saved WTS_T_ADMIN to your user environment (value not shown)",
      "ok: check as wts_app: cannot drop or alter app: ok",
      'warning: role app owns app, so anything holding WTS_T_FROM can drop it outside wts (README "Hardening")',
    ],
  );
  const savedUrl = userEnv.get("WTS_T_ADMIN") ?? "";
  assert.match(savedUrl, /^postgresql:\/\/wts_app:[A-Za-z0-9_-]{43}@localhost:5432\/app$/);
  // The superuser's password: not printed, not saved, not on any argv, not in wts.json or the store.
  const everything = [JSON.stringify(first.lines), savedUrl, ...calls.map((c) => c.argv.join(" ")), ...calls.map((c) => c.stdin ?? ""), fs.readFileSync(path.join(dir, "wts.json"), "utf8")];
  for (const text of everything) assert.ok(!text.includes(SU_PW), text);
  assert.ok(!fs.existsSync(path.join(dir, ".git", "wts", "resources.json")));
  const suCalls = calls.filter((c) => c.argv.includes("postgres") && c.argv[0] === "psql");
  assert.ok(suCalls.length > 0 && suCalls.every((c) => c.env?.PGPASSWORD === SU_PW), "the superuser password only in PGPASSWORD");
  // The new role's password goes pre-hashed, never in clear.
  const rolePw = /:([^@]+)@/.exec(savedUrl)![1];
  assert.ok(calls.every((c) => !(c.stdin ?? "").includes(rolePw)));
  // The check runs as the role.
  const probe = calls.find((c) => c.stdin === sql.probe("app"))!;
  assert.equal(probe.argv[probe.argv.indexOf("-U") + 1], "wts_app");

  // Second run: the variable is found in the saved user environment; everything is unchanged.
  delete process.env.WTS_T_ADMIN;
  calls = [];
  const second = await setupRun(dir);
  assert.equal(second.error, undefined, second.error?.message);
  const changes = second.lines.filter((l) => l.status !== "ok" && l.status !== "warning");
  assert.deepEqual(changes.map((l) => l.text), ["unchanged role wts_app (LOGIN CREATEDB, password)", "unchanged pg_read_all_data of wts_app", "unchanged WTS_T_ADMIN (already set)"]);
  assert.ok(changes.every((l) => l.status === "unchanged"));
  assert.ok(calls.every((c) => !/^(CREATE|ALTER|GRANT)/.test(c.stdin ?? "")), "no statement ran");
});

test("G8 rule 5: a probe answer 'can drop' fails setup after the role step", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  server.probe = "wts_app|wts_app|false|true|false|app|160004";
  const r = await setupRun(dir);
  assert.equal(r.error?.message, "resources.db: check as wts_app failed: it can drop or alter app (wts_app is a member of app, which owns app)");
  assert.ok(!r.lines.some((l) => l.text.startsWith("check as")));
});

/** Review M17: the advice after a refused role, when it is the default one (wts_app). */
const NEW_ROLE = "set WTS_T_ADMIN to a connection string for a role that does not exist yet (same server, its user and a password; setup creates it) and run setup again";

test("M17: a refused default-name role gets advice that works: a new role in the admin variable is created; removing the variable is not offered", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  server.roleName = "none_yet";
  server.others.set("wts_app", "false|false|false|false|false|true|false|false|true|false||made by a person");
  const refused = await setupRun(dir);
  assert.match(refused.error?.message ?? "", /role wts_app already exists and was not created by wts db setup/);
  assert.ok(!/remove/.test(refused.error!.message), "removing the variable would lead back to wts_app");
  assert.ok(refused.error!.message.includes(NEW_ROLE), refused.error!.message);
  // What the advice says to do: the admin variable names a new role. Setup creates it, checks as it, and leaves wts_app alone.
  process.env.WTS_T_ADMIN = "postgresql://wts_app_m17:New-Pa55_m17@localhost:5432/app";
  calls = [];
  const after = await setupRun(dir);
  assert.equal(after.error, undefined, after.error?.message);
  assert.ok(after.lines.some((l) => l.status === "created" && l.text.startsWith("created role wts_app_m17")), JSON.stringify(after.lines));
  assert.ok(after.lines.some((l) => l.text === "check as wts_app_m17: cannot drop or alter app: ok"));
  assert.ok(calls.every((c) => !(c.stdin ?? "").includes('"wts_app"')), "no statement names wts_app");
  assert.equal(server.others.get("wts_app"), "false|false|false|false|false|true|false|false|true|false||made by a person");
  // The other way round: a refused role named in the variable may also fall back to the default.
  assert.equal(otherRoleAdvice({ role: "app_ro", source: "app", adminEnv: "WTS_T_ADMIN", defaultRole: "wts_app" }, "role"), `${NEW_ROLE}, or remove WTS_T_ADMIN so setup creates wts_app`);
  assert.equal(otherRoleAdvice({ role: "wts_app", source: "app", adminEnv: "WTS_T_ADMIN", defaultRole: "wts_app" }, "role"), NEW_ROLE);
});

test("B9 (decision 7n): an existing role without the wts role marker is refused before any statement, naming it, whatever its rights", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const refusal = (role: string, advice = NEW_ROLE) =>
    `wts db setup: role ${role} already exists and was not created by wts db setup (it has no wts role marker), so setup does not change it. To go on, ${advice}; a person checks ${role} and drops or renames it if it is a leftover`;
  // A role wts did not create (in the review's proof it owned another database): not a superuser,
  // not the source's owner, so G8.4 alone let setup take it over. No comment, another comment, or
  // the marker of another role name: each refused.
  for (const comment of ["", "made by a person", roleMarker("other_role")]) {
    server.role = `false|false|false|false|false|true|false|false|true|false||${comment}`;
    calls = [];
    const r = await setupRun(dir);
    assert.equal(r.error?.message, refusal("wts_app"), comment);
    assert.equal((r.error as { exitCode?: number }).exitCode, 2);
    assert.ok(calls.every((c) => !/^(BEGIN|CREATE|ALTER|GRANT|COMMENT)/.test(c.stdin ?? "")), "no statement ran");
    assert.ok(!r.lines.some((l) => l.status !== "ok"), "nothing created, aligned, granted or saved");
    assert.equal(userEnv.size, 0);
  }
  // The admin variable naming an existing role (the agent chose its password): refused by name.
  server.others.set("app_ro", server.role!);
  process.env.WTS_T_ADMIN = "postgresql://app_ro:agent-chosen-pw@localhost:5432/app";
  calls = [];
  const named = await setupRun(dir);
  assert.equal(named.error?.message, refusal("app_ro", `${NEW_ROLE}, or remove WTS_T_ADMIN so setup creates wts_app`));
  assert.ok(calls.every((c) => !/^(BEGIN|CREATE|ALTER|GRANT|COMMENT)/.test(c.stdin ?? "")));
  // Unit: the builder refuses it too, before any step.
  const base = { type: "postgres" as const, version: 160004, owner: "app", rowSecurity: false, fromSuper: false, fromMember: false, publicConnect: true, trust: "" };
  const role = { super: false, login: true, createdb: true, createrole: false, bypassrls: false, inherit: true, readAll: true, readAllUsable: true, connect: true, ownerMember: false, verifier: scramVerifier("pw"), comment: "" };
  assert.throws(() => pgSetupPlan({ ...base, role }, { role: "wts_app", password: "pw", source: "app", fromUser: "app", fromEnv: "X", nameTemplate: "app_{worktree}" }), /already exists and was not created by wts db setup/);
  assert.equal(pgSetupPlan({ ...base, role: { ...role, comment: roleMarker("wts_app") } }, { role: "wts_app", password: "pw", source: "app", fromUser: "app", fromEnv: "X", nameTemplate: "app_{worktree}" })[0].status, "unchanged");
});

test("G8 rule 4: an existing superuser role, or a member of the source owner's role, is refused and nothing is run", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  for (const [row, why] of [
    [`true|true|true|false|false|true|true|true|true|false|x|${roleMarker("wts_app")}`, "is a superuser"],
    [`false|true|true|false|false|true|true|true|true|true|x|${roleMarker("wts_app")}`, "owns app or is a member of app, which owns it"],
  ]) {
    server.role = row;
    calls = [];
    const r = await setupRun(dir);
    assert.equal(r.error?.message, `wts db setup: role wts_app ${why}; setup never adopts such a role and never revokes anything. Use another role: ${NEW_ROLE}`);
    assert.ok(calls.every((c) => !/^(CREATE|ALTER|GRANT)/.test(c.stdin ?? "")), "no statement ran");
    assert.equal(userEnv.size, 0, "nothing saved");
  }
});

test("8b3: a superuser that is not one, a server below 14, a superuser on another server: refused before any change", async () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  server.super = false;
  assert.match((await setupRun(dir)).error?.message ?? "", /postgres is not a superuser; setup needs one for this run/);
  server.super = true;
  server.version = "130011";
  assert.match((await setupRun(dir)).error?.message ?? "", /postgres 13 is below 14, which has no pg_read_all_data/);
  server.version = "160004";
  process.env.WTS_T_SU = `postgresql://postgres:${SU_PW}@localhost:5433/postgres`;
  const other = await setupRun(dir);
  assert.equal(other.error?.message, "resources.db: the superuser connection points at another server than WTS_T_FROM");
  assert.ok(calls.every((c) => !/^(CREATE|ALTER|GRANT)/.test(c.stdin ?? "")));
});

test("G5 applies to setup: a remote source host is refused before any tool runs", async () => {
  process.env.WTS_T_FROM = "postgresql://app:from-Pa55@db.example.com:5432/app";
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const r = await setupRun(dir);
  assert.match(r.error?.message ?? "", /^resources\.db: refusing setup: host db\.example\.com is not local/);
  assert.deepEqual(calls, []);
});

test("--print-sql: every statement with its condition, the password as a placeholder; nothing runs", () => {
  const dir = repo({ resources: { db: DB }, services: SERVICES });
  const [p] = planDbSetup(dir, { saveEnv: true });
  const text = setupSqlText(p).join("\n");
  assert.match(text, /^-- db: postgres, source app on localhost:5432$/m);
  assert.match(text, /CREATE ROLE "wts_app" LOGIN CREATEDB .* PASSWORD E'<SCRAM-SHA-256 verifier, computed by wts>';/);
  assert.ok(!text.includes(p.password));
  assert.deepEqual(calls, []);
});

// ---- G8 rule 3: the static builder test ---------------------------------------------------------

test("G8: no setup statement contains DROP, REVOKE, ALTER DATABASE or OWNER", () => {
  const req = { role: "wts_app", password: "pw", source: "app", fromUser: "app", fromEnv: "DEV_DB_URL", nameTemplate: "app_{worktree}" };
  const out: string[] = [...pgPrintSql(req)];
  const b = [true, false];
  for (const rowSecurity of b) for (const publicConnect of b) {
    const base = { type: "postgres" as const, version: 160004, owner: "app", rowSecurity, fromSuper: false, fromMember: true, publicConnect, trust: "" };
    out.push(...pgSetupPlan({ ...base, role: null }, req).map((s) => s.sql ?? ""));
    for (const login of b) for (const createdb of b) for (const bypassrls of b) for (const readAll of b) for (const connect of b) for (const pw of b) {
      const role = { super: false, login, createdb, createrole: false, bypassrls, inherit: true, readAll, readAllUsable: readAll, connect, ownerMember: false, verifier: pw ? scramVerifier("pw") : "md5x", comment: roleMarker("wts_app") };
      out.push(...pgSetupPlan({ ...base, role }, req).map((s) => s.sql ?? ""));
    }
  }
  const statements = out.flatMap((s) => s.split("\n")).filter((s) => s !== "" && !s.startsWith("--"));
  assert.ok(statements.length > 100);
  for (const s of statements) {
    assert.doesNotMatch(s, /\bDROP\b|\bREVOKE\b|\bALTER\s+DATABASE\b|\bOWNER\b/i, s);
    assert.match(s, /^(SELECT |CREATE ROLE |ALTER ROLE |GRANT |COMMENT ON ROLE |BEGIN;$|COMMIT;$)/, s);
  }
});

test("setup plan: an existing role gets only what differs", () => {
  const req = { role: "wts_app", password: "pw", source: "app", fromUser: "app", fromEnv: "DEV_DB_URL", nameTemplate: "app_{worktree}" };
  const base = { type: "postgres" as const, version: 160004, owner: "app", rowSecurity: true, fromSuper: false, fromMember: false, publicConnect: true, trust: "" };
  const role = { super: false, login: true, createdb: false, createrole: false, bypassrls: false, inherit: true, readAll: true, readAllUsable: true, connect: false, ownerMember: false, verifier: scramVerifier("old"), comment: roleMarker("wts_app") };
  const steps = pgSetupPlan({ ...base, role }, req, () => "V");
  assert.deepEqual(steps.map((s) => s.sql ?? s.text), [
    'ALTER ROLE "wts_app" LOGIN CREATEDB;',
    "ALTER ROLE \"wts_app\" PASSWORD E'V';",
    "unchanged pg_read_all_data of wts_app",
    'GRANT CONNECT ON DATABASE "app" TO "wts_app";',
    'ALTER ROLE "wts_app" BYPASSRLS;',
  ]);
  // CREATEROLE before 16 could join the owner's role: refused, as the G1 probe does.
  assert.throws(() => pgSetupPlan({ ...base, version: 150004, role: { ...role, createrole: true } }, req), /has CREATEROLE, and before postgres 16/);
});

test("setup state: answers of another shape are refused, never read as a pass", () => {
  assert.throws(() => pgSetupState("postgres|postgres|maybe|160004", "app|0|false|false|true", "", "", "postgres", "app"), /cannot read \(rights\)/);
  assert.throws(() => pgSetupState("postgres|app|true|160004", "app|0|false|false|true", "", "", "postgres", "app"), /runs as app/);
  assert.throws(() => pgSetupState("postgres|postgres|true|160004", "", "", "", "postgres", "app"), /source database app not found/);
  assert.throws(() => pgSetupState("postgres|postgres|true|160004", "app|0|false|false|true", "true|true", "", "postgres", "app"), /cannot read \(role\)/);
});

// ---- the pieces ---------------------------------------------------------------------------------

test("SCRAM-SHA-256 verifier: RFC 7677 example (password pencil) and round trip", () => {
  const v = scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"), 4096);
  const [, keys] = v.split("$").slice(1);
  const [storedKey, serverKey] = keys.split(":").map((k) => Buffer.from(k, "base64"));
  const authMessage =
    "n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
  assert.equal(createHmac("sha256", serverKey).update(authMessage).digest("base64"), "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=");
  const clientSignature = createHmac("sha256", storedKey).update(authMessage).digest();
  const proof = Buffer.from("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=", "base64");
  const clientKey = Buffer.from(proof.map((x, i) => x ^ clientSignature[i]));
  assert.deepEqual(createHash("sha256").update(clientKey).digest(), storedKey);
  assert.equal(scramMatches(v, "pencil"), true);
  assert.equal(scramMatches(v, "pencil2"), false);
  assert.equal(scramMatches("md5abc", "pencil"), false);
  assert.equal(scramMatches(scramVerifier("x"), "x"), true);
});

test("replaceCredentials keeps the format and changes only user and password", () => {
  assert.equal(replaceCredentials("postgres", "postgresql://app:p%40ss@localhost:5432/app?sslmode=disable", "wts_app", "a-b_C"), "postgresql://wts_app:a-b_C@localhost:5432/app?sslmode=disable");
  assert.equal(replaceCredentials("postgres", "postgresql://localhost/app", "wts_app", "pw"), "postgresql://wts_app:pw@localhost/app");
  assert.equal(replaceCredentials("postgres", "Host=localhost;Port=5432;Database=app;Username=app;Password='x;y'", "wts_app", "pw"), "Host=localhost;Port=5432;Database=app;Username=wts_app;Password=pw");
  assert.equal(replaceCredentials("postgres", "Host=localhost;Database=app", "wts_app", "p;w"), 'Host=localhost;Database=app;Username=wts_app;Password="p;w"');
});
