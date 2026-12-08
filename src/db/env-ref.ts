// The one resolver of "env:NAME" references (database `from` and `admin`), used by create, drop
// and setup: the process environment first, then the user's saved environment on Windows, so an
// editor started before `wts db setup` saved the variable still finds it (decision 7h).
import { execFileSync } from "node:child_process";

/** Reads a variable from the user's saved environment; undefined when it is not there. */
export type UserEnvReader = (name: string) => string | undefined;

/** Windows: HKCU\Environment, read with reg.exe. The value is parsed, never printed. */
export const readWindowsUserEnv: UserEnvReader = (name) => {
  if (process.platform !== "win32") return undefined;
  let out: string;
  try {
    out = execFileSync("reg", ["query", "HKCU\\Environment", "/v", name], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", windowsHide: true });
  } catch {
    return undefined; // not set (reg exits 1)
  }
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s{4}(.*)$/.exec(line);
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[2];
  }
  return undefined;
};

/** Replaced by tests; the real reader everywhere else. */
export const envSources: { userEnv: UserEnvReader } = { userEnv: readWindowsUserEnv };

/** The variable name of an "env:NAME" reference. */
export function envName(ref: string): string {
  return ref.startsWith("env:") ? ref.slice(4) : ref;
}

/** The value of "env:NAME", or undefined when neither the process nor the saved user environment has it. */
export function resolveEnvRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = envName(ref);
  const value = env[name];
  if (value !== undefined && value !== "") return value;
  const saved = envSources.userEnv(name);
  return saved === undefined || saved === "" ? undefined : saved;
}
