// POSIX process helpers (design section 11, item 5): wts's process code is Windows-first; the
// database tools also run on Linux (the CI `db` job), where `killTree` needs its own branch.
import { execFileSync } from "node:child_process";

/** pid -> parent pid of every process, from `ps`. */
export type ProcessTable = Map<number, number>;

export function psTable(): ProcessTable {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const table: ProcessTable = new Map();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), Number(m[2]));
  }
  return table;
}

/** `pid` and all its descendants in `table`, parents before children. */
export function descendants(pid: number, table: ProcessTable): number[] {
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    for (const [child, parent] of table) if (parent === out[i] && !out.includes(child)) out.push(child);
  }
  return out;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already exited
  }
}

/**
 * Kill a process and all its descendants. The tree is stopped first (SIGSTOP), so no process in it
 * can start another child between reading the table and the kill; the table is read again for
 * children started before the stop; then every process gets SIGKILL (and SIGCONT, so a stopped
 * process dies at once). Ignores processes that are already gone.
 */
export function killTreePosix(pid: number, readTable: () => ProcessTable = psTable): void {
  let tree: number[];
  try {
    tree = descendants(pid, readTable());
  } catch {
    tree = [pid]; // no ps: at least the process itself
  }
  for (const p of tree) signal(p, "SIGSTOP");
  try {
    for (const p of descendants(pid, readTable())) if (!tree.includes(p)) tree.push(p);
  } catch {
    // keep the first list
  }
  for (const p of tree) signal(p, "SIGKILL");
  for (const p of tree) signal(p, "SIGCONT");
}
