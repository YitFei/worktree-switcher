// Splitting the command line before option parsing. Pure: no I/O here.

/** `wts env` options that come before the command. */
const ENV_OPTIONS = new Set(["--dotenv", "--help", "-h"]);

export interface SplitArgv {
  /** What wts parses as its own options and positionals. */
  argv: string[];
  /** `wts env <service> <command...>`: the command, passed on untouched. */
  run?: string[];
}

/**
 * Find the command of `wts env <service> [--] <command...>`.
 *
 * The `--` is optional on purpose: in PowerShell the npm `wts.ps1` shim never sees the first `--`
 * (PowerShell removes it), so `wts env api -- node api.cjs` arrives as `env api node api.cjs` and
 * `wts env web -- npm run dev -- --port 5175` as `env web npm run dev -- --port 5175`. So after
 * `env`, wts takes only its own options and the service name; a `--` there is dropped, and the
 * first other word starts the command, with everything after it (later `--` included) untouched.
 * cmd.exe and POSIX shells keep the `--`, which gives the same result.
 *
 * Other commands are parsed as they are (a `--` ends wts's options, as usual).
 */
export function splitArgv(all: string[]): SplitArgv {
  const at = all.findIndex((a) => !a.startsWith("-"));
  if (at < 0 || all[at] !== "env") return { argv: all };
  let service = false;
  for (let i = at + 1; i < all.length; i++) {
    const a = all[i];
    if (a === "--") return { argv: all.slice(0, i), run: all.slice(i + 1) };
    if (ENV_OPTIONS.has(a)) continue;
    if (a.startsWith("-")) continue; // not an env option: parseArgs reports it
    if (!service) {
      service = true;
      continue;
    }
    return { argv: all.slice(0, i), run: all.slice(i) };
  }
  return { argv: all };
}
