// Per-worktree values for templates in wts.json: `{worktree}`, `{self.port}`, `{<service>.port}` and
// `{<resource>.<key>}` (a value printed by the resource's `create`).
// Templates are checked when wts.json is loaded (an unknown token is an error, never passed
// through as text) and rendered when a worktree's values are known: its ports (the fixed ones in
// run mode, the assigned ones in proxy mode). Pure: no I/O here.
import { redact } from "./db/redact.js";
import path from "node:path";

/** A piece of a parsed template: literal text or a `{token}`. */
export type Part = string | { token: string };

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Split a template into text and tokens. `{{` and `}}` stand for literal braces.
 * Throws an Error with a short reason on an unclosed `{` or a stray `}`.
 */
export function parseTemplate(template: string): Part[] {
  const parts: Part[] = [];
  let text = "";
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if ((c === "{" || c === "}") && template[i + 1] === c) {
      text += c;
      i++;
    } else if (c === "{") {
      const end = template.indexOf("}", i + 1);
      const inner = end < 0 ? null : template.slice(i + 1, end);
      if (inner === null || inner.includes("{")) throw new Error(`unclosed "{" in "${template}" (write {{ for a literal brace)`);
      if (text) parts.push(text);
      text = "";
      parts.push({ token: inner.trim() });
      i = end;
    } else if (c === "}") {
      throw new Error(`stray "}" in "${template}" (write }} for a literal brace)`);
    } else {
      text += c;
    }
  }
  if (text) parts.push(text);
  return parts;
}

/** What a template may refer to. */
export interface Scope {
  services: string[];
  /** Resource names whose values (`{<resource>.<key>}`) are allowed. */
  resources?: string[];
  /** Resources whose value names are fixed (typed resources): a value outside the list is an error at load time. */
  resourceKeys?: Record<string, readonly string[]>;
  /** Whether `{self.*}` is allowed (only inside a service's own settings). */
  self: boolean;
}

/** Why `token` is not valid in `scope`, or null. */
export function checkToken(token: string, scope: Scope): string | null {
  if (token === "worktree") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return `unknown token {${token}}; use {worktree}, {self.port}, {<service>.port} or {<resource>.<key>}`;
  const name = token.slice(0, dot);
  const key = token.slice(dot + 1);
  if (name === "self") {
    if (!scope.self) return `{${token}}: {self.*} is only allowed in a service's env`;
    return key === "port" ? null : `unknown token {${token}}; a service provides only {self.port}`;
  }
  if (scope.services.includes(name)) {
    return key === "port" ? null : `unknown token {${token}}; a service provides only {${name}.port}`;
  }
  if (scope.resources?.includes(name)) {
    const keys = scope.resourceKeys?.[name];
    if (keys) return keys.includes(key) ? null : `unknown token {${token}}: resource "${name}" provides ${keys.join(", ")}`;
    return ENV_NAME.test(key) ? null : `unknown token {${token}}: a resource value name is like {${name}.url}`;
  }
  return `unknown token {${token}}: no ${scope.resources ? "service or resource" : "service"} "${name}" in wts.json`;
}

/** Throws an Error naming every problem with `template` in `scope`. */
export function checkTemplate(template: string, scope: Scope): void {
  const problems = parseTemplate(template).flatMap((p) => (typeof p === "string" ? [] : [checkToken(p.token, scope)].filter((x): x is string => x !== null)));
  if (problems.length > 0) throw new Error(problems.join("; "));
}

/** The values one worktree gives its templates. */
export interface Vars {
  /** Worktree root path; `{worktree}` is its folder name. */
  worktree: string;
  /** Service → port for this worktree (fixed ports in run mode, assigned ports in proxy mode). */
  ports: Record<string, number>;
  /** The service whose settings are rendered (`{self.*}`). */
  self?: string;
  /** Resource → the values its `create` printed for this worktree. */
  resources?: Record<string, Record<string, string>>;
}

/** Render a checked template. Throws an Error when a value is not known (e.g. no port assigned yet). */
export function render(template: string, vars: Vars): string {
  return parseTemplate(template)
    .map((p) => (typeof p === "string" ? p : valueOf(p.token, vars)))
    .join("");
}

function valueOf(token: string, vars: Vars): string {
  if (token === "worktree") return path.basename(vars.worktree);
  const dot = token.lastIndexOf(".");
  const name = token.slice(0, dot) === "self" ? vars.self : token.slice(0, dot);
  if (name === undefined) throw new Error(`{${token}} is only known inside a service's env`);
  const values = vars.resources?.[name];
  if (values) {
    const value = values[token.slice(dot + 1)];
    if (value === undefined) {
      const known = Object.keys(values);
      throw new Error(`{${token}}: resource "${name}" has no value "${token.slice(dot + 1)}" (its create printed ${known.length ? known.join(", ") : "no NAME=value lines"})`);
    }
    return value;
  }
  const port = vars.ports[name];
  if (port === undefined) throw new Error(`{${token}}: no port for service "${name}" in this worktree (is its range full?)`);
  return String(port);
}

/** Render a service's env map for one worktree. */
export function renderEnv(env: Record<string, string> | undefined, vars: Vars): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, template] of Object.entries(env ?? {})) {
    try {
      out[key] = render(template, vars);
    } catch (e) {
      throw new Error(`env ${key}: ${(e as Error).message}`);
    }
  }
  return out;
}

/**
 * `KEY=value` lines in dotenv syntax. A value is written as-is when it can be (Windows paths keep
 * their single backslashes), single-quoted (literal, no escapes) when it has spaces, quotes, `#`
 * or `$`, and double-quoted with escapes only when it has a single quote or a line break.
 */
/**
 * `env` for a screen: the passwords of connection strings ({db.url}, {db.dotnet}) masked. Only for
 * output a person or an agent reads; `--dotenv`, `wts env <service> -- <command>` and the servers wts
 * starts get the real values.
 */
export function maskedEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, redact(v)]));
}

export function toDotenv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${/^[^\s"'#$`]*$/.test(v) ? v : /['\r\n]/.test(v) ? JSON.stringify(v) : `'${v}'`}`)
    .join("\n");
}

/**
 * One shell command line from argument words, so that each word reaches the program unchanged:
 * plain words as they are, others quoted for cmd.exe (Microsoft C runtime rules: a quote becomes
 * \", backslashes before a quote or the closing quote are doubled) or for a POSIX shell (single
 * quotes). cmd.exe still expands %VAR% inside quotes; that is the shell's, not this function's.
 */
export function shellJoin(args: string[], win = process.platform === "win32"): string {
  return args.map((a) => (win ? quoteWin(a) : quotePosix(a))).join(" ");
}

const PLAIN_WIN = /^[A-Za-z0-9_\-+=.,:/\\@]+$/;
const PLAIN_POSIX = /^[A-Za-z0-9_\-+=.,:/@]+$/;

function quoteWin(a: string): string {
  if (PLAIN_WIN.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function quotePosix(a: string): string {
  return PLAIN_POSIX.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`;
}

/** `base` with `extra` on top. Windows env names are case-insensitive: an override replaces `Path` with `PATH`. */
export function mergeEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>, win = process.platform === "win32"): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (win) for (const existing of Object.keys(out)) if (existing.toUpperCase() === k.toUpperCase()) delete out[existing];
    out[k] = v;
  }
  return out;
}
