// Runs a database's own command-line tools (psql, pg_dump, ...) without a shell, so names and
// values never pass through one (design section 11, item 5). A password reaches a tool only
// through its environment; in docker mode through `docker exec -e NAME`, which takes the value
// from the docker client's own environment, never from argv. Replaced by tests (`tools`).
import { spawn } from "node:child_process";
import type { Transform } from "node:stream";
import { mergeEnv } from "../env.js";
import { killTree } from "../platform/win.js";
import { DOCKER_ENDPOINT_ENV, type DockerTarget } from "./docker.js";

export interface ToolCall {
  /** The tool and its arguments; argv[0] runs on the host, or inside `docker` when set. */
  argv: string[];
  /** Extra environment for the tool (e.g. PGPASSWORD). Never put on argv. */
  env?: Record<string, string>;
  /** Run inside this container with `docker exec -i` (the name, for messages). */
  docker?: string;
  /** Docker mode: the checked local endpoint (-H) and the container's PG* names to clear. Required with `docker`. */
  dockerTarget?: DockerTarget;
  /** Inherited variables whose names match are dropped before `env` is added (e.g. PG*). */
  dropEnv?: RegExp;
  /** Text written to the tool's stdin (SQL for psql). */
  stdin?: string;
  /** The tool's name in messages when argv[0] is a wrapper (mysql in docker mode runs under `sh -c`). */
  label?: string;
}

export interface ToolRunner {
  /** Run one tool; resolves with its stdout, rejects with its stderr when it fails. */
  run(call: ToolCall, timeoutSec: number): Promise<string>;
  /**
   * Run `from` with its stdout piped into `to`'s stdin (dump into restore); stderr lines go to `log`.
   * `through` transforms the stream on the way (mysql: DEFINER clauses removed).
   */
  pipe(from: ToolCall, to: ToolCall, timeoutSec: number, log: (line: string) => void, through?: Transform): Promise<void>;
}

/**
 * The argv that actually starts: the tool itself, or
 * `docker -H <endpoint> exec -i -e NAME ... <container> [env -u PGX ...] tool ...`. The endpoint is
 * the one G5 checked (never docker's own choice, review B5); `env -u` clears the container's own
 * variables that the tool would otherwise read (review M13), except the ones passed with -e.
 */
export function commandLine(call: ToolCall): string[] {
  if (call.docker === undefined) return call.argv;
  const t = call.dockerTarget;
  if (!t || t.container !== call.docker) throw new Error(`no checked Docker endpoint for container ${call.docker}`);
  const passed = Object.keys(call.env ?? {});
  const env = passed.flatMap((k) => ["-e", k]);
  const unset = t.unset.filter((n) => !passed.some((p) => p.toUpperCase() === n.toUpperCase()));
  return ["docker", "-H", t.endpoint, "exec", "-i", ...env, t.container, ...(unset.length ? ["env", ...unset.flatMap((n) => ["-u", n])] : []), ...call.argv];
}

/**
 * The environment a tool (or the docker client, which passes `env` on by name) starts with.
 * `dropEnv` names are removed first; for docker, so are the variables that pick an endpoint (-H is on argv).
 */
export function toolEnv(call: ToolCall, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const drop = (k: string) => (call.dropEnv?.test(k) ?? false) || (call.docker !== undefined && DOCKER_ENDPOINT_ENV.test(k));
  return mergeEnv(Object.fromEntries(Object.entries(base).filter(([k]) => !drop(k))), call.env ?? {});
}

function start(call: ToolCall) {
  const [cmd, ...args] = commandLine(call);
  return spawn(cmd, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: toolEnv(call) });
}

/** The tool's name for messages: "psql", or "psql in container dev-postgres". */
const label = (call: ToolCall) => `${call.label ?? call.argv[0]}${call.docker ? ` in container ${call.docker}` : ""}`;

function failure(call: ToolCall, code: number | null, stderr: string, timedOut: boolean, timeoutSec: number): Error {
  if (timedOut) return new Error(`${label(call)} stopped after ${timeoutSec}s`);
  const text = stderr.trim().split(/\r?\n/).slice(-5).join(" / ");
  return new Error(`${label(call)} failed (exit code ${code})${text ? `: ${text}` : ""}`);
}

function startError(call: ToolCall, e: NodeJS.ErrnoException): Error {
  const exe = call.docker === undefined ? call.argv[0] : "docker";
  return e.code === "ENOENT" ? new Error(`${exe} is not installed or not on PATH`) : new Error(`could not start ${exe}: ${e.message}`);
}

export const tools: ToolRunner = {
  run(call, timeoutSec) {
    return new Promise((resolve, reject) => {
      const child = start(call);
      let out = "";
      let err = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
      }, timeoutSec * 1000);
      child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
      child.stderr.setEncoding("utf8").on("data", (c: string) => (err += c));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(startError(call, e));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && !timedOut) resolve(out);
        else reject(failure(call, code, err, timedOut, timeoutSec));
      });
      child.stdin.on("error", () => {}); // a tool that exits early closes its stdin; its exit code says why
      child.stdin.end(call.stdin ?? "");
    });
  },

  pipe(from, to, timeoutSec, log, through) {
    return new Promise((resolve, reject) => {
      const a = start(from);
      const b = start(to);
      const errs = ["", ""];
      const codes: (number | null | undefined)[] = [undefined, undefined];
      let timedOut = false;
      let startErr: Error | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        for (const c of [a, b]) if (c.pid) killTree(c.pid);
      }, timeoutSec * 1000);
      if (through) {
        through.on("error", (e) => {
          startErr ??= new Error(`${label(from)} | ${label(to)}: ${e.message}`);
          for (const o of [a, b]) if (o.pid) killTree(o.pid);
        });
        a.stdout.pipe(through).pipe(b.stdin);
      } else a.stdout.pipe(b.stdin);
      b.stdin.on("error", () => {});
      b.stdout.resume();
      [a, b].forEach((c, i) => {
        c.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          errs[i] += chunk;
          for (const l of chunk.split(/\r?\n/)) if (l.trim()) log(l);
        });
        c.on("error", (e) => {
          startErr ??= startError(i === 0 ? from : to, e);
          for (const o of [a, b]) if (o.pid) killTree(o.pid);
        });
        c.on("close", (code) => {
          codes[i] = code;
          if (i === 0 && code !== 0) b.stdin.destroy(); // the restore must not commit a partial dump
          if (codes.every((x) => x !== undefined)) {
            clearTimeout(timer);
            if (startErr) reject(startErr);
            else if (timedOut) reject(new Error(`${label(from)} | ${label(to)} stopped after ${timeoutSec}s`));
            else if (codes[0] !== 0) reject(failure(from, codes[0], errs[0], false, timeoutSec));
            else if (codes[1] !== 0) reject(failure(to, codes[1], errs[1], false, timeoutSec));
            else resolve();
          }
        });
      });
      a.stdin.end();
    });
  },
};
