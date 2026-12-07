# Demo: one button, several worktrees

This repository is its own demo. Two tiny servers live in `examples/demo` — Node only, no
dependencies:

| service | fixed port | shows |
|---|---|---|
| `web` (`web.cjs`) | 4173 | a button in the worktree's own colour, labelled with the worktree's name |
| `api` (`api.cjs`) | 4241 | JSON with the worktree it was started from, and its data folder |

and one per-worktree resource, `scratch` (`resource.cjs`): a folder of its own for each worktree
(under your temp folder, `wts-demo-scratch/<worktree>`), standing in for a database. wts runs
`node resource.cjs create "{worktree}"` before the worktree's servers first start; the script makes
the folder and prints `path=<folder>`, which the api gets as `DATA_DIR` (`{scratch.path}`) and
writes a line to on every request. `node resource.cjs drop "{scratch.path}"` deletes it.

The page also shows which api answered it, and through which address: `web.cjs` calls the api at
`API_URL`, which `wts.json` sets per worktree (`"API_URL": "http://localhost:{api.port}/"`).

A git worktree is a full copy of the repository, so **every worktree of this repo is a demo
worktree**. Each one picks its button colour from its folder name, so two worktrees look
different without any setup. Like Vite, each server takes the first free port from its fixed port
upward, so the same files work in both modes; when `PORT` is set (wts.json's `env`), they listen
exactly there.

## Run mode (the root `wts.json`) — wts starts and stops the servers

```sh
git clone https://github.com/YitFei/worktree-switcher.git wts && cd wts
npm install && npm run build && npm link      # makes `wts` available

git worktree add ../wts-a
git worktree add ../wts-b

cd ../wts-a && wts switch    # creates wts-a's folder, then http://localhost:4173 — a button labelled "wts-a"
cd ../wts-b && wts switch    # refresh — "wts-b" in another colour; wts-a's servers were stopped
wts status                   # who runs each port
wts restart                  # stop and start wts-b's servers again
wts stop                     # free both ports
```

## Proxy mode — you run the servers, wts forwards

Replace the root `wts.json` in each worktree with:

```json
{
  "mode": "proxy",
  "resources": {
    "scratch": { "dir": "examples/demo", "create": "node resource.cjs create \"{worktree}\"",
                 "drop": "node resource.cjs drop \"{scratch.path}\"" }
  },
  "services": {
    "api": { "dir": "examples/demo", "port": 4241, "targets": "4242-4299", "cmd": "node api.cjs",
             "env": { "PORT": "{self.port}", "DATA_DIR": "{scratch.path}" } },
    "web": { "dir": "examples/demo", "port": 4173, "targets": "4174-4199", "cmd": "node web.cjs",
             "env": { "PORT": "{self.port}", "API_URL": "http://localhost:{api.port}/" } }
  }
}
```

```sh
wts watch                                    # terminal 1: the floating button + the proxy on 4173 / 4241

cd ../wts-a && wts port                      # which ports wts-a should use, its env, and the commands
cd ../wts-a && wts env api -- node api.cjs                    # creates wts-a's folder, then listens on 4242
cd ../wts-a && wts env web -- node web.cjs                    # 4174, API_URL=http://localhost:4242/
cd ../wts-b && wts env api -- node api.cjs                    # 4243
cd ../wts-b && wts env web -- node web.cjs                    # 4175, API_URL=http://localhost:4243/

cd ../wts-a && wts switch    # http://localhost:4173 shows wts-a — instantly, nothing stopped
cd ../wts-b && wts switch    # refresh: wts-b; wts-a's servers keep running
wts status                   # every worktree's ports and which one is selected
```

Both worktrees run at the same time, each web calling its own api: open http://localhost:4174
(wts-a) and http://localhost:4175 (wts-b) side by side, e.g. for two test runs at once. Without
`env`, both pages would call the fixed api port 4241, i.e. whichever worktree is selected.

Each page also shows its api's data folder and how many requests it has seen: two worktrees never
share it.

Stop wts-b's `web.cjs` and refresh: the proxy answers with a page saying which server to start.

## Done with a worktree

```sh
cd ../wts-a && wts remove wts-b       # stops wts-b's servers, deletes its folder, forgets its ports
git worktree remove ../wts-b          # (or: wts remove wts-b --delete-worktree, from another worktree)

git worktree add ../wts-c && cd ../wts-c && wts port   # creates wts-c's folder
cd ../wts-a && git worktree remove --force ../wts-c    # deleted without wts remove: its folder stays
wts prune                             # deletes the folders of worktrees that are gone
```

When the last worktree's folder is dropped, `wts-demo-scratch` in your temp folder goes too.

## Simulate real work

In one worktree change the code — set `const COLOR = "red";` in `examples/demo/web.cjs`, or ask
an agent to — then `wts restart` (run mode) or restart that worktree's `web.cjs` (proxy mode).
The page shows that worktree's change; the other worktree keeps its own code.
