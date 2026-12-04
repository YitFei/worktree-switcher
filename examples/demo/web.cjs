// Demo "frontend": a page with one button. Each worktree gets its own colour from its folder
// name, so after `wts switch` you see at a glance whose code runs on http://localhost:4173.
const http = require("node:http");
const path = require("node:path");

// Empty = colour picked from the worktree name. Set a colour (e.g. "red") to simulate a code change.
const COLOR = "";

const worktree = path.resolve(__dirname, "..", "..");
// Set per worktree by wts.json's env (`{api.port}`); the fixed port otherwise.
const API_URL = process.env.API_URL || "http://localhost:4241/";
const name = path.basename(worktree);
const PALETTE = ["#d73a49", "#0366d6", "#28a745", "#6f42c1", "#e36209", "#0598bc", "#d03592", "#735c0f", "#22863a", "#5a32a3"];
const color = COLOR || PALETTE[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length];

const server = http.createServer(async (req, res) => {
  let api = "not reachable";
  let data = "none";
  try {
    const j = await (await fetch(API_URL)).json();
    api = j.worktree;
    if (j.dataDir) data = `${j.dataDir} (${j.rows} requests so far)`;
  } catch {}
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>wts demo · ${name}</title>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0">
<div style="text-align:center">
  <button style="background:${color};color:white;font-size:2rem;padding:1rem 3rem;border:0;border-radius:8px">${name}</button>
  <p>web from <code>${worktree}</code></p>
  <p>api from <code>${api}</code> (via <code>${API_URL}</code>)</p>
  <p>api data folder <code>${data}</code></p>
</div>`);
});

/**
 * PORT (set by `wts env` from wts.json) is used as-is. Without it, like Vite: the first free port
 * from `port` upward (proxy mode keeps the fixed port busy).
 */
function listen(server, port, label, strict) {
  server.once("error", (e) => (e.code === "EADDRINUSE" && !strict && port < 65535 ? listen(server, port + 1, label) : console.error(e.message)));
  server.listen(port, () => console.log(`${label} listening on http://localhost:${port} from`, worktree));
}

listen(server, Number(process.env.PORT) || 4173, "web", !!process.env.PORT);
