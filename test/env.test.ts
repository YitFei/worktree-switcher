import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { checkTemplate, mergeEnv, parseTemplate, render, renderEnv, shellJoin, toDotenv } from "../src/env.js";
import { WtsError } from "../src/errors.js";
import { startHint } from "../src/ports.js";

const scope = { services: ["api", "web"], self: true };
const vars = { worktree: "C:\\dev\\MyApp-feature", ports: { api: 4242, web: 4174 } };

test("parses templates into text and tokens; {{ and }} are literal braces", () => {
  assert.deepEqual(parseTemplate("http://localhost:{api.port}/x"), ["http://localhost:", { token: "api.port" }, "/x"]);
  assert.deepEqual(parseTemplate("{worktree}"), [{ token: "worktree" }]);
  assert.deepEqual(parseTemplate('{{"a": {self.port}}}'), ['{"a": ', { token: "self.port" }, "}"]);
  assert.deepEqual(parseTemplate("no tokens"), ["no tokens"]);
  assert.deepEqual(parseTemplate(""), []);
});

test("rejects unclosed and stray braces", () => {
  assert.throws(() => parseTemplate("http://{api.port"), /unclosed/);
  assert.throws(() => parseTemplate("{a{b}"), /unclosed/);
  assert.throws(() => parseTemplate("x}"), /stray/);
});

test("known tokens pass, unknown tokens are errors", () => {
  for (const ok of ["{worktree}", "{self.port}", "{api.port}", "x-{web.port}-{worktree}", "{{literal}}"]) checkTemplate(ok, scope);
  const bad: [string, RegExp][] = [
    ["{db.url}", /no service "db"/],
    ["{api.url}", /provides only \{api.port\}/],
    ["{self.url}", /provides only \{self.port\}/],
    ["{port}", /unknown token \{port\}/],
    ["{}", /unknown token/],
    ["{Worktree}", /unknown token/],
  ];
  for (const [t, re] of bad) assert.throws(() => checkTemplate(t, scope), re, t);
  assert.throws(() => checkTemplate("{self.port}", { ...scope, self: false }), /only allowed in a service's env/);
});

test("renders a worktree's values: folder name, own port, other services' ports", () => {
  assert.equal(render("{worktree}", vars), "MyApp-feature");
  assert.equal(render("http://localhost:{api.port}/", { ...vars, self: "web" }), "http://localhost:4242/");
  assert.equal(render("{self.port}", { ...vars, self: "web" }), "4174");
  assert.deepEqual(renderEnv({ PORT: "{self.port}", API_URL: "http://localhost:{api.port}" }, { ...vars, self: "web" }), {
    PORT: "4174",
    API_URL: "http://localhost:4242",
  });
  assert.deepEqual(renderEnv(undefined, vars), {});
});

test("rendering fails clearly when a value is not known", () => {
  assert.throws(() => renderEnv({ API_URL: "{api.port}" }, { ...vars, ports: { web: 4174 } }), /env API_URL: .*no port for service "api"/);
  assert.throws(() => render("{self.port}", vars), /only known inside a service's env/);
});

test("wts.json env: parsed, checked at load time", () => {
  const c = parseConfig(
    JSON.stringify({ services: { api: { port: 5241, cmd: "x" }, web: { port: 5173, cmd: "y", env: { API_URL: "http://localhost:{api.port}", PORT: "{self.port}" } } } }),
    "wts.json",
  );
  assert.deepEqual(c.services.web.env, { API_URL: "http://localhost:{api.port}", PORT: "{self.port}" });
  assert.equal(c.services.api.env, undefined);
  assert.equal(c.services.api.oneShot, undefined); // default: none allowed
  const o = parseConfig(JSON.stringify({ services: { api: { port: 1, cmd: "x", oneShot: ["dotnet run --migrate"] } } }), "wts.json");
  assert.deepEqual(o.services.api.oneShot, ["dotnet run --migrate"]);

  const bad: [object, RegExp][] = [
    [{ web: { port: 1, cmd: "x", env: { A: "{db.url}" } } }, /services\.web\.env\.A: unknown token \{db\.url\}: no service or resource "db"/],
    [{ web: { port: 1, cmd: "x", env: { A: "{web.port" } } }, /services\.web\.env\.A: unclosed/],
    [{ web: { port: 1, cmd: "x", env: { A: 1 } } }, /env must be an object/],
    [{ web: { port: 1, cmd: "x", env: { "BAD-NAME": "x" } } }, /env must be an object/],
    [{ web: { port: 1, cmd: "x", env: ["A=1"] } }, /env must be an object/],
    [{ self: { port: 1, cmd: "x" } }, /reserved/],
    [{ api: { port: 1, cmd: "x", oneShot: "dotnet run --migrate" } }, /services.api.oneShot must be an array/],
    [{ api: { port: 1, cmd: "x", oneShot: [""] } }, /services.api.oneShot must be an array/],
  ];
  for (const [services, re] of bad) {
    assert.throws(() => parseConfig(JSON.stringify({ services }), "wts.json"), (e: unknown) => e instanceof WtsError && re.test(e.message), JSON.stringify(services));
  }
});

test("dotenv output quotes values only when needed", () => {
  assert.equal(toDotenv({ PORT: "4174", URL: "http://localhost:4242/" }), "PORT=4174\nURL=http://localhost:4242/");
  assert.equal(toDotenv({ DIR: "C:\\data\\wt-a" }), "DIR=C:\\data\\wt-a"); // Windows paths stay readable and literal
  assert.equal(toDotenv({ A: "has space", B: 'q"uote', C: "C:\\My Data" }), "A='has space'\nB='q\"uote'\nC='C:\\My Data'");
  assert.equal(toDotenv({ D: "it's", E: "two\nlines" }), 'D="it\'s"\nE="two\\nlines"');
  assert.equal(toDotenv({}), "");
});

test("wts env -- <cmd>: each argument reaches the program unchanged", () => {
  assert.equal(shellJoin(["npm", "run", "dev", "--", "--port", "5175"], true), "npm run dev -- --port 5175");
  assert.equal(shellJoin(["node", "-e", "console.log(1)"], true), 'node -e "console.log(1)"');
  assert.equal(shellJoin(["a b", 'say "hi"', "C:\\dir\\", ""], true), '"a b" "say \\"hi\\"" C:\\dir\\ ""');
  assert.equal(shellJoin(["C:\\my dir\\"], true), '"C:\\my dir\\\\"');
  assert.equal(shellJoin(["node", "-e", "console.log('a b')"], false), "node -e 'console.log('\\''a b'\\'')'");

  // For real, through the platform's shell (what `wts env` uses): the words come back as they went in.
  const words = ["a b", 'say "hi"', "x&y", "C:\\my dir\\", "(1)"];
  const script = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
  const r = spawnSync(shellJoin([process.execPath, "-e", script, ...words]), { shell: true, encoding: "utf8" });
  assert.deepEqual(JSON.parse(r.stdout), words, r.stderr);
});

test("merging env on Windows replaces a name regardless of case", () => {
  assert.deepEqual(mergeEnv({ Path: "a", X: "1" }, { PATH: "b" }, true), { X: "1", PATH: "b" });
  assert.deepEqual(mergeEnv({ Path: "a" }, { PATH: "b" }, false), { Path: "a", PATH: "b" });
});

test("start hint: always wts env <service> -- <command>, no cd; own cmd only with an env, else the framework command with the port", () => {
  // cmd without env: the cmd cannot know the assigned port, so the hint must name it.
  assert.equal(startHint("web", "vite", 5275, { cmd: "npm run dev" }), "wts env web -- npm run dev -- --port 5275 --strictPort");
  assert.match(startHint("web", undefined, 4174, { cmd: "node web.cjs" }), /port 4174: wts env web -- <your start command>/);
  assert.equal(startHint("web", undefined, 4174, { cmd: "node web.cjs", envNames: ["PORT"] }), "wts env web -- node web.cjs");
  assert.equal(startHint("web", "vite", 5275, { envNames: ["API_URL"] }), "wts env web -- npm run dev -- --port 5275 --strictPort");
  assert.equal(startHint("web", "cra", 3001, { envNames: ["PORT"] }), "wts env web -- npm start");
  assert.match(startHint("web", "cra", 3001), /add "PORT": "\{self\.port\}" to services\.web\.env .*port is 3001.*wts env web -- npm start/);
  assert.match(startHint("api", undefined, 5343, { envNames: ["X"] }), /with its env: wts env api -- <your start command>/);
  for (const h of [startHint("web", "vite", 1), startHint("api", "dotnet", 1), startHint("web", "next", 1)]) {
    assert.doesNotMatch(h, /&&|;|\bcd\b/, h); // nothing a shell would read differently
  }
});
