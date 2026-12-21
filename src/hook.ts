// `wts hook`: Claude Code PreToolUse guard. Agents in a wts-managed worktree may not start dev
// servers themselves or override a lock; they are pointed at wts_switch instead.
// Exit 2 + stderr blocks the tool call (Claude Code shows stderr to the agent); exit 0 allows.
// Any problem inside the guard allows: it must never break an agent's unrelated work.
import path from "node:path";
import { loadConfig, type Mode } from "./config.js";
import { worktreeRoot } from "./git.js";

const DEV_SERVERS: RegExp[] = [
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve)\b/i,
  /(^|[\s;&|(])(npx\s+|pnpm\s+exec\s+)?vite(?!\S)(?!\s+(build|preview|optimize)\b)/i,
  /\bnext\s+dev\b/i,
  /\bdotnet\s+run\b/i,
  /\bdotnet\s+watch\b(?!\s+(test|build)\b)/i,
];
// One-shot commands that exit on their own (an app's migrate run) are not dev servers. wts.json
// names them per service ("oneShot"): a command segment is exempt only when it is exactly
// `wts env <service> -- <one of that service's oneShot commands>`, judged per segment, so
// a chained `... && dotnet run` or an extra argument stays blocked. Default: none.
export type OneShot = Record<string, string[]>;
const SEGMENT_SPLIT = /&&|\|\||[;&|\n]/;
const WTS_ENV = /^\s*(?:npx\s+)?wts\s+env\s+(\S+)\s+--\s+(.+?)\s*$/i;
const words = (s: string) => executableText(s).trim().split(/\s+/).join(" ");
function isOneShot(seg: string, oneShot: OneShot): boolean {
  const m = WTS_ENV.exec(seg);
  return !!m && (oneShot[m[1]] ?? []).some((c) => words(c) === words(m[2]));
}
function startsDevServer(cmd: string, oneShot: OneShot): boolean {
  return cmd.split(SEGMENT_SPLIT).some((seg) => DEV_SERVERS.some((re) => re.test(seg)) && !isOneShot(seg, oneShot));
}
const FORCE = /\bwts\b[^;&|]*\s--force\b/i;

/**
 * The parts of a shell command that run as commands: heredoc bodies and quoted strings are
 * removed, so text that only mentions a dev server (a prompt, a commit message, a file being
 * written) is not mistaken for running one. `bash -c "npm run dev"` slips through; accepted.
 */
export function executableText(cmd: string): string {
  return cmd
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, " ")
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

/**
 * Why this command must not be run by an agent in a wts-managed worktree, or null.
 * In proxy mode agents start their own dev servers, so only lock overrides are refused.
 */
export function checkCommand(raw: string, mode: Mode = "run", oneShot: OneShot = {}): string | null {
  const cmd = executableText(raw);
  if (FORCE.test(cmd)) {
    return "agents may not override a wts lock (--force). The user locked the dev servers on purpose: tell them instead.";
  }
  if (mode === "run" && startsDevServer(cmd, oneShot)) {
    return "this repo's dev servers are managed by wts (wts.json). Do not start them yourself: call the wts_switch MCP tool (or run `wts switch`) to run them from your worktree, and wts_status / wts_logs to inspect. If wts refuses, tell the user.";
  }
  return null;
}

/** The directory a command runs in: a leading `cd <dir> &&` / `cd <dir>;` overrides the session cwd. */
export function commandDir(cmd: string, cwd: string): string {
  const m = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(&&|;)/.exec(cmd);
  return m ? path.resolve(cwd, m[1].replace(/^["']|["']$/g, "")) : cwd;
}

export interface HookConfig {
  mode: Mode;
  oneShot: OneShot;
}

/** The wts mode and one-shot commands of the worktree containing `dir`, or null when it has no (valid) wts.json. */
function configOf(dir: string): HookConfig | null {
  try {
    const cfg = loadConfig(worktreeRoot(dir));
    const oneShot: OneShot = {};
    for (const [name, s] of Object.entries(cfg.services)) if (s.oneShot) oneShot[name] = s.oneShot;
    return { mode: cfg.mode, oneShot };
  } catch {
    return null;
  }
}

interface HookInput {
  tool_name?: string;
  tool_input?: { command?: unknown };
  cwd?: string;
}

/** Decision for one PreToolUse event: exit code + message. */
export function decide(input: HookInput, config: (dir: string) => HookConfig | null = configOf): { code: 0 | 2; message?: string } {
  if (input.tool_name !== "Bash" && input.tool_name !== "PowerShell") return { code: 0 };
  const cmd = input.tool_input?.command;
  if (typeof cmd !== "string") return { code: 0 };
  if (!checkCommand(cmd)) return { code: 0 }; // cheap text check first: no git / config read for most commands
  const cfg = config(commandDir(cmd, input.cwd ?? process.cwd()));
  const reason = cfg ? checkCommand(cmd, cfg.mode, cfg.oneShot) : null;
  if (!reason) return { code: 0 };
  return { code: 2, message: `Blocked by wts: ${reason}` };
}

export async function runHook(): Promise<number> {
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const { code, message } = decide(JSON.parse(raw) as HookInput);
    if (message) process.stderr.write(message + "\n");
    return code;
  } catch {
    return 0;
  }
}
