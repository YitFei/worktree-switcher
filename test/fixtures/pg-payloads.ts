// The quoting payloads of the 13d reviews, shared by test/db-quoting.test.ts (bytes scanned as the
// server's lexer would, every CI build) and test/db-live-postgres.test.ts (a real server, CI db job).
// The payloads of both reviews (M11 and B3): quotes, backslashes, escape and Unicode forms, dollar
// quotes, comments, very long values, and CJK characters before \' (the B3 attack).
export const PAYLOADS: string[] = [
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
