// Helper of test/ci/mssql.sh (CI db job, slice 13h). Connection strings (ADO.NET Key=Value) come
// from environment variables by name; the password reaches sqlcmd only through SQLCMDPASSWORD in
// the environment of `docker exec -e SQLCMDPASSWORD`, so nothing secret is put on a command line.
//   node ms.mjs pw VAR                    the password in $VAR
//   node ms.mjs sql VAR [DB] < sql        sqlcmd in the container as the user of $VAR, to DB (default: its database)
//   node ms.mjs sum VAR...                per variable: "<database> <rows> <sha256 of the rows>" of dbo.items
//   node ms.mjs marker-worktree           stdin: a wts marker; prints its worktree field
// Needs WTS_TEST_MS_CONTAINER (the service container's id).
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const SQLCMD = "/opt/mssql-tools18/bin/sqlcmd";

function conn(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  const kv = Object.fromEntries(
    v
      .split(";")
      .filter((p) => p.includes("="))
      .map((p) => [p.slice(0, p.indexOf("=")).trim().toLowerCase(), p.slice(p.indexOf("=") + 1).trim()]),
  );
  return { user: kv["user id"], password: kv.password, database: kv.database };
}

function sql(name, database, text) {
  const c = conn(name);
  const r = spawnSync(
    "docker",
    ["exec", "-i", "-e", "SQLCMDPASSWORD", process.env.WTS_TEST_MS_CONTAINER, SQLCMD, "-S", "tcp:127.0.0.1,1433", "-U", c.user, "-d", database ?? c.database, "-C", "-b", "-x", "-h", "-1", "-W", "-i", "/dev/stdin"],
    { input: `SET NOCOUNT ON;\n${text}\n`, encoding: "utf8", env: { ...process.env, SQLCMDPASSWORD: c.password } },
  );
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

const [cmd, ...args] = process.argv.slice(2);
const stdin = () => fs.readFileSync(0, "utf8");

switch (cmd) {
  case "pw":
    process.stdout.write(conn(args[0]).password);
    break;
  case "sql": {
    const r = sql(args[0], args[1], stdin());
    process.stdout.write(r.out);
    process.stderr.write(r.err);
    process.exit(r.code);
  }
  case "sum":
    for (const name of args) {
      const db = conn(name).database;
      const r = sql(name, undefined, "SELECT CAST(COUNT(*) AS varchar(10)) + ' ' + LOWER(CONVERT(varchar(64), HASHBYTES('SHA2_256', COALESCE((SELECT STRING_AGG(CAST(CONCAT(id, ':', name) AS nvarchar(max)), N',') WITHIN GROUP (ORDER BY id) FROM dbo.items), N'')), 2)) FROM dbo.items;");
      if (r.code !== 0) {
        process.stderr.write(r.out + r.err);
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
