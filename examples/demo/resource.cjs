// Demo resource: a scratch folder per worktree, standing in for a database or a queue.
//   node resource.cjs create <worktree>   makes the folder and prints path=<folder>
//   node resource.cjs drop <folder>       deletes it
// wts runs these from wts.json's "resources" (create before the worktree's servers first start,
// drop on `wts remove` / `wts prune`) and hands {scratch.path} to the api's env.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const [action, arg] = process.argv.slice(2);
// Outside the worktree on purpose: like a database, it outlives a deleted worktree until dropped.
const root = path.join(os.tmpdir(), "wts-demo-scratch");

if (action === "create" && arg) {
  const dir = path.join(root, arg);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "created.txt"), `created for worktree ${arg} at ${new Date().toISOString()}\n`);
  console.log(`made ${dir}`);
  console.log(`path=${dir}`); // the value wts keeps: {scratch.path}
} else if (action === "drop" && arg) {
  const dir = path.resolve(arg);
  if (path.dirname(dir) !== root) {
    console.error(`refusing to delete ${dir}: not a demo scratch folder`);
    process.exit(1);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`deleted ${dir}`);
  // Leave nothing behind: the shared parent goes with the last worktree's folder.
  if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root);
} else {
  console.error("usage: node resource.cjs create <worktree> | drop <folder>");
  process.exit(2);
}
