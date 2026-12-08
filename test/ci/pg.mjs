// Helper of test/ci/postgres.sh (CI db job, slice 13f). Connection strings come from environment
// variables by name and passwords reach psql only through PGPASSWORD, so nothing secret is put on
// a command line or printed.
//   node pg.mjs pw VAR                      the password in $VAR (for PGPASSWORD=$(...))
//   node pg.mjs psql VAR [DB] < sql         psql as the user of $VAR, to DB (default: its database)
//   node pg.mjs sum VAR...                  per variable: "<database> <rows> <md5 of the rows>" of public.items
//   node pg.mjs marker-worktree             stdin: a wts marker; prints its worktree field
import { spawnSync } from "node:child_process";
import fs from "node:fs";

function url(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return new URL(v);
}

function psql(name, database, sql) {
  const u = url(name);
  const db = database ?? decodeURIComponent(u.pathname.slice(1));
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", u.hostname, "-p", u.port || "5432", "-U", decodeURIComponent(u.username), "-d", db, "-f", "-"], {
    input: sql,
    encoding: "utf8",
    env: { ...process.env, PGPASSWORD: decodeURIComponent(u.password), PGCLIENTENCODING: "UTF8", PGOPTIONS: "-c search_path=pg_catalog -c role=none" },
  });
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

const [cmd, ...args] = process.argv.slice(2);
const stdin = () => fs.readFileSync(0, "utf8");

switch (cmd) {
  case "pw":
    process.stdout.write(decodeURIComponent(url(args[0]).password));
    break;
  case "psql": {
    const r = psql(args[0], args[1], stdin());
    process.stdout.write(r.out);
    process.stderr.write(r.err);
    process.exit(r.code);
  }
  case "sum":
    for (const name of args) {
      const db = decodeURIComponent(url(name).pathname.slice(1));
      const r = psql(name, undefined, "SELECT count(*) || ' ' || coalesce(md5(string_agg(t::text, ',' ORDER BY id)), '-') FROM public.items t;");
      if (r.code !== 0) {
        process.stderr.write(r.err);
        process.exit(1);
      }
      console.log(`${db} ${r.out.trim()}`);
    }
    break;
  case "marker-worktree": {
    const text = stdin().trim();
    const prefix = "wts-owner:v1:";
    if (!text.startsWith(prefix)) throw new Error(`not a wts marker: ${text.slice(0, 40)}`);
    process.stdout.write(JSON.parse(text.slice(prefix.length)).worktree);
    break;
  }
  default:
    throw new Error(`unknown command ${cmd}`);
}
