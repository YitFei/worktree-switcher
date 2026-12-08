// Setting-dependent quoting came up twice (13d review M11: standard_conforming_strings; B3:
// client_encoding with backslash_quote = on). This test replays the reviewers' payloads through
// literal() and the marker, and reads each statement's bytes the way the server's lexer does in every
// client encoding wts could meet: UTF8, and the client-only encodings GBK, BIG5 and SJIS, whose second
// byte of a character can be 0x5C (\). A literal must end exactly where literal() ended it and carry
// the same value; otherwise a second statement could run. It runs on every CI build without a server;
// 13f runs the same payloads against a real postgres. The tool environment that pins the encoding is
// checked here too.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Conn } from "../src/db/dialect.js";
import { formatMarker, markerRefusal } from "../src/db/guards.js";
import { literal, pgEnv, psqlCall, snapshotCalls, sql } from "../src/db/postgres.js";
import { commandLine, toolEnv } from "../src/db/run-tool.js";

type Enc = "UTF8" | "GBK" | "BIG5" | "SJIS";
const ENCODINGS: Enc[] = ["UTF8", "GBK", "BIG5", "SJIS"];

/** Bytes of one character starting at `b[i]` in `enc` (how the lexer steps over a multibyte character). */
function charLen(b: Uint8Array, i: number, enc: Enc): number {
  const c = b[i];
  if (c < 0x80) return 1;
  switch (enc) {
    case "UTF8":
      return c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    case "GBK":
    case "BIG5":
      return c >= 0x81 && c <= 0xfe ? 2 : 1;
    case "SJIS":
      return (c >= 0x81 && c <= 0x9f) || (c >= 0xe0 && c <= 0xfc) ? 2 : 1;
  }
}

/**
 * Scan an E'...' literal that starts at byte `start` (the E), with backslash_quote = on: \ escapes
 * the next character, '' is a quote, any other ' ends it. Returns the index of the closing quote.
 */
function scanELiteral(b: Uint8Array, start: number, enc: Enc): number {
  assert.equal(String.fromCharCode(b[start], b[start + 1]), "E'");
  let i = start + 2;
  while (i < b.length) {
    if (b[i] === 0x5c) i += 1 + charLen(b, i + 1, enc);
    else if (b[i] === 0x27 && b[i + 1] === 0x27) i += 2;
    else if (b[i] === 0x27) return i;
    else i += charLen(b, i, enc);
  }
  return -1;
}

/** The value of the E'...' literal between `start` and its closing quote (\\ -> \, \' and '' -> '). */
function valueOf(b: Uint8Array, start: number, end: number): string {
  return Buffer.from(b.subarray(start + 2, end)).toString("latin1").replace(/\\(.)|''/g, (m, c: string | undefined) => (c ?? "'")).replace(/[\x80-\xff]+/g, (s) => Buffer.from(s, "latin1").toString("utf8"));
}

/** `statement` must hold `lit` once, and in every encoding the lexer must end it exactly where literal() did, with the same value. */
function assertSafe(statement: string, lit: string, expected: string, label: string) {
  const bytes = Buffer.from(statement, "utf8"); // psql receives the statement as UTF-8 bytes on stdin
  const start = Buffer.from(statement.slice(0, statement.indexOf(lit)), "utf8").length;
  const end = start + Buffer.from(lit, "utf8").length - 1;
  for (const enc of ENCODINGS) {
    assert.equal(scanELiteral(bytes, start, enc), end, `${label}: in ${enc} the literal ends early or late, so the rest of the line would run as SQL`);
    assert.equal(valueOf(bytes, start, end), expected, `${label}: in ${enc} the value changed`);
  }
}

// The payloads of both reviews (M11 and B3): quotes, backslashes, escape and Unicode forms, dollar
// quotes, comments, very long values, and CJK characters before \' (the B3 attack).
const PAYLOADS = [
  "'",
  "\\",
  String.raw`x\'; SELECT 4242 AS injected; --`,
  String.raw`\\'; SELECT 4242 AS injected; --`,
  String.raw`E'\x41'; SELECT 4242; --`,
  String.raw`\x27; SELECT 4242; --`,
  String.raw`\047; SELECT 4242; --`,
  String.raw`\u0027; SELECT 4242; --`,
  String.raw`U&'\0027'; SELECT 4242; --`,
  String.raw`' || U&'\0027' || '`,
  "$$; SELECT 4242; $$",
  "$x$'; SELECT 4242; $x$",
  "/* '; SELECT 4242; */",
  "-- '\\",
  "'".repeat(1000) + "\\".repeat(1000),
  "a".repeat(200_000) + String.raw`\'; SELECT 4242; --`,
  String.raw`表\'; SELECT 4242 AS injected; --`,
  String.raw`ー\'; SELECT 4242 AS injected; --`,
  String.raw`功\'; SELECT 4242 AS injected; --`,
];

test("payloads: each literal is refused (non-ASCII) or ends exactly where literal() ended it, with its value, in UTF8, GBK, BIG5 and SJIS", () => {
  let checked = 0;
  for (const p of PAYLOADS) {
    let lit: string;
    try {
      lit = literal(p);
    } catch (e) {
      assert.match((e as Error).message, /only printable ASCII/, JSON.stringify(p.slice(0, 40)));
      assert.match(p, /[^\x20-\x7e]/, "only non-ASCII or control characters may be refused");
      continue;
    }
    assertSafe(`SELECT ${lit};`, lit, p, JSON.stringify(p.slice(0, 40)));
    checked++;
  }
  assert.ok(checked >= 16, `${checked} payloads were sent`);
});

test("B3: a worktree path with a CJK character before \\' goes into the marker as ASCII; the COMMENT is safe in every encoding and the marker reads back", () => {
  for (const ch of ["表", "ー", "功", "ü", "😀"]) {
    const worktree = "C:\\wt\\" + ch + String.raw`\'; SELECT 4242 AS injected; --`;
    assert.ok(worktree.includes(ch) && worktree.includes(String.raw`\'`), worktree);
    const marker = { wts: "s1", worktree, database: "app_feat", source: "app", created: "2026-12-08T00:00:00.000Z" };
    const text = formatMarker(marker);
    assert.match(text, /^[\x20-\x7e]+$/, `the marker for ${ch} is plain ASCII`);
    const statement = sql.comment("app_feat", text);
    assertSafe(statement, literal(text), text, `marker with ${ch}`);
    assert.equal(markerRefusal(text, marker), null, `the marker for ${ch} matches its record after the round trip`);
  }
});

test("the scanner can say no: the quoting before the fix (raw CJK, \\ doubled) ends early in GBK, BIG5 or SJIS", () => {
  const old = String.raw`E'表\\''; SELECT 4242 AS injected; --'`; // c84887d's literal() of 表\'; SELECT ...
  const bytes = Buffer.from(old, "utf8");
  assert.equal(scanELiteral(bytes, 0, "UTF8"), bytes.length - 1);
  assert.ok(["GBK", "BIG5", "SJIS"].some((enc) => scanELiteral(bytes, 0, enc as Enc) < bytes.length - 1), "a multibyte encoding ends the old literal early");
});

test("B3/B4: every pg tool runs with PGCLIENTENCODING=UTF8 and search_path pinned to pg_catalog; inherited PG* variables are dropped (host) and passed by name only (docker)", () => {
  const PW = "pw-123";
  const host: Conn = { url: "", info: { host: "localhost", port: 5432, database: "app", user: "wts_app", password: PW }, dockerPort: 5432 };
  const docker: Conn = { ...host, docker: "dev-pg", dockerTarget: { container: "dev-pg", endpoint: "npipe:////./pipe/docker_engine", engineId: "E1", containerId: "c".repeat(64), unset: [] } };
  const inherited = { PATH: "x", PGCLIENTENCODING: "GBK", PGOPTIONS: "-c backslash_quote=on", PGSERVICE: "evil", pgsslmode: "disable" };
  for (const conn of [host, docker]) {
    const { dump, restore } = snapshotCalls(conn, "app", "app_feat");
    for (const call of [psqlCall(conn, "app", "SELECT 1;"), dump, restore]) {
      assert.deepEqual(call.env, pgEnv(conn));
      const env = toolEnv(call, inherited);
      assert.equal(env.PGCLIENTENCODING, "UTF8");
      assert.equal(env.PGOPTIONS, "-c search_path=pg_catalog -c role=none");
      assert.equal(env.PGPASSWORD, PW);
      assert.equal(env.PGSERVICE, undefined);
      assert.equal(env.pgsslmode, undefined);
      assert.equal(env.PATH, "x");
      if (conn.docker) {
        const argv = commandLine(call);
        for (const name of ["PGCLIENTENCODING", "PGOPTIONS", "PGPASSWORD"]) assert.ok(argv.join(" ").includes(`-e ${name} `), `${name} is passed into the container`);
        assert.ok(!argv.some((a) => a.includes(PW) || /^PG\w+=/.test(a)), argv.join(" "));
      }
    }
  }
});
