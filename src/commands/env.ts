// `wts env`: the environment variables wts.json gives each service in this worktree, and a way
// to start a command with them (proxy mode, where you start the servers yourself).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { planPorts } from "../discover.js";
import { maskedEnv, mergeEnv, renderEnv, shellJoin, toDotenv, type Vars } from "../env.js";
import { WtsError } from "../errors.js";
import type { CtxWithConfig } from "../context.js";
import { ensureResources } from "./resources.js";

/**
 * This worktree's template values: its ports (fixed in run mode, assigned in proxy mode) and the
 * values of its resources. The first call in a worktree assigns its ports and creates its resources.
 */
export async function worktreeVars(ctx: CtxWithConfig): Promise<Vars> {
  const ports =
    ctx.config.mode === "proxy"
      ? (await planPorts(ctx)).mine
      : Object.fromEntries(Object.entries(ctx.config.services).map(([name, svc]) => [name, svc.port]));
  return { worktree: ctx.current, ports, resources: await ensureResources(ctx) };
}

/** One service's env in this worktree. */
export function serviceEnv(ctx: CtxWithConfig, service: string, vars: Vars): Record<string, string> {
  const svc = ctx.config.services[service];
  if (!svc) throw new WtsError(`unknown service "${service}"; wts.json has ${Object.keys(ctx.config.services).join(", ")}`, 2);
  try {
    return renderEnv(svc.env, { ...vars, self: service });
  } catch (e) {
    throw new WtsError(`services.${service}.${(e as Error).message}`);
  }
}

/** Every service's env in this worktree (services without `env` included, empty). */
export function allEnv(ctx: CtxWithConfig, vars: Vars): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.keys(ctx.config.services).map((name) => [name, serviceEnv(ctx, name, vars)]));
}

export interface EnvOptions {
  dotenv: boolean;
  /** `wts env <service> -- <command...>`: run this with the service's env. */
  run?: string[];
}

export async function envCommand(ctx: CtxWithConfig, service: string | undefined, opts: EnvOptions): Promise<void> {
  if ((opts.dotenv || opts.run) && !service) {
    throw new WtsError(`name a service: wts env <service> ${opts.run ? "-- <command>" : "--dotenv"}`, 2);
  }
  const vars = await worktreeVars(ctx);
  if (service) {
    const env = serviceEnv(ctx, service, vars);
    if (opts.run) return runWithEnv(service, env, opts.run, serviceDir(ctx, service));
    const text = toDotenv(opts.dotenv ? env : maskedEnv(env));
    if (text) console.log(text);
    else if (!opts.dotenv) console.log(`(services.${service} has no env in wts.json)`);
    return;
  }
  const all = allEnv(ctx, vars);
  const withEnv = Object.entries(all).filter(([, env]) => Object.keys(env).length > 0);
  if (withEnv.length === 0) {
    console.log("no service has an env in wts.json");
    return;
  }
  for (const [name, env] of withEnv) {
    console.log(`${name}:`);
    for (const line of toDotenv(maskedEnv(env)).split("\n")) console.log(`  ${line}`);
  }
}

/** The folder a service runs in: its `dir` in this worktree. */
function serviceDir(ctx: CtxWithConfig, service: string): string {
  const dir = path.join(ctx.current, ctx.config.services[service].dir);
  if (!fs.existsSync(dir)) throw new WtsError(`services.${service}.dir does not exist: ${dir}`);
  return dir;
}

/**
 * Run `command` through the shell in the service's `dir` (so a start hint needs no `cd`), with the
 * service's env added, and exit with its exit code.
 * Each argument reaches the program unchanged (`shellJoin`); a single argument is a whole command line.
 */
function runWithEnv(service: string, env: Record<string, string>, command: string[], cwd: string): Promise<void> {
  if (command.length === 0) throw new WtsError(`nothing to run: wts env ${service} -- <command>`, 2);
  // Ctrl+C reaches the child too (same console); wait for it to exit instead of dying first.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  return new Promise((resolve, reject) => {
    const child = spawn(command.length === 1 ? command[0] : shellJoin(command), { shell: true, cwd, stdio: "inherit", env: mergeEnv(process.env, env) });
    child.on("error", (e) => reject(new WtsError(`failed to start: ${e.message}`)));
    child.on("exit", (code, signal) => {
      process.off("SIGINT", ignore);
      process.exitCode = code ?? (signal ? 1 : 0);
      resolve();
    });
  });
}
