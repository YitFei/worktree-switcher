// Helper of test/ci/mysql.sh (CI db-mysql job, slice 13g). Connection strings come from environment
// variables by name; a password reaches the mysql client only through an option file (mode 0600,
// removed after), so nothing secret is put on a command line or printed.
//   node my.mjs pw VAR                    the password in $VAR
//   node my.mjs sql VAR [DB] < sql        mysql as the user of $VAR (to DB, default: none), batch output
//   node my.mjs sum VAR...                per variable: "<database> <rows> <md5 of the rows>" of items
//   node my.mjs schema VAR DB             mysqldump --no-data with routines, triggers, events (stdout)
//   node my.mjs marker-worktree           stdin: a wts marker (hex); prints its worktree field
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function url(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return new URL(v);
}

function run(tool, name, args, input) {
  const u = url(name);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-ci-"));
  const file = path.join(dir, "c.cnf");
  fs.writeFileSync(file, `[client]\npassword="${decodeURIComponent(u.password)}"\n`, { mode: 0o600 });
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^MYSQL/i.test(k)));
    const r = spawnSync(tool, [`--defaults-file=${file}`, "--protocol=TCP", `--host=${u.hostname}`, `--port=${u.port || "3306"}`, `--user=${decodeURIComponent(u.username)}`, "--default-character-set=utf8mb4", ...args], { input, encoding: "utf8", env: { ...env, MYSQL_TEST_LOGIN_FILE: `${file}.none` } });
    return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const [cmd, ...args] = process.argv.slice(2);
const stdin = () => fs.readFileSync(0, "utf8");
const exit = (r) => {
  process.stdout.write(r.out);
  process.stderr.write(r.err);
  process.exit(r.code);
};

switch (cmd) {
  case "pw":
    process.stdout.write(decodeURIComponent(url(args[0]).password));
    break;
  case "sql":
    exit(run("mysql", args[0], ["--batch", "--skip-column-names", ...(args[1] ? [`--database=${args[1]}`] : [])], stdin()));
    break;
  case "sum":
    for (const name of args) {
      const db = decodeURIComponent(url(name).pathname.slice(1));
      const r = run("mysql", name, ["--batch", "--skip-column-names", `--database=${db}`], "SET SESSION group_concat_max_len = 1073741824;\nSELECT CONCAT(COUNT(*), ' ', COALESCE(MD5(GROUP_CONCAT(CONCAT_WS(',', id, HEX(name)) ORDER BY id SEPARATOR ';')), '-')) FROM items;\n");
      if (r.code !== 0) exit(r);
      console.log(`${db} ${r.out.trim()}`);
    }
    break;
  case "schema":
    exit(run("mysqldump", args[0], ["--no-data", "--routines", "--triggers", "--events", "--skip-dump-date", "--skip-comments", "--no-tablespaces", "--set-gtid-purged=OFF", args[1]]));
    break;
  case "marker-worktree": {
    const text = Buffer.from(stdin().trim(), "hex").toString("utf8");
    const prefix = "wts-owner:v1:";
    if (!text.startsWith(prefix)) throw new Error(`not a wts marker: ${text.slice(0, 40)}`);
    process.stdout.write(JSON.parse(text.slice(prefix.length)).worktree);
    break;
  }
  default:
    throw new Error(`unknown command ${cmd}`);
}
