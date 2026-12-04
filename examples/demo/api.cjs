// Demo "backend": tells which worktree it was started from, and which data folder it uses.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const worktree = path.resolve(__dirname, "..", "..");
// Set per worktree by wts.json's env ({scratch.path}, the folder its resource created); none otherwise.
const DATA_DIR = process.env.DATA_DIR || null;

const server = http.createServer((req, res) => {
  // Like a database: each request leaves a row in this worktree's own folder.
  let rows = null;
  if (DATA_DIR) {
    const file = path.join(DATA_DIR, "requests.log");
    fs.appendFileSync(file, `${new Date().toISOString()}\n`);
    rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ worktree, pid: process.pid, dataDir: DATA_DIR, rows }));
});

/**
 * PORT (set by `wts env` from wts.json) is used as-is. Without it, like Vite: the first free port
 * from `port` upward (proxy mode keeps the fixed port busy).
 */
function listen(server, port, label, strict) {
  server.once("error", (e) => (e.code === "EADDRINUSE" && !strict && port < 65535 ? listen(server, port + 1, label) : console.error(e.message)));
  server.listen(port, () => console.log(`${label} listening on http://localhost:${port} from`, worktree));
}

listen(server, Number(process.env.PORT) || 4241, "api", !!process.env.PORT);
