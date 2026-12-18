// Every message about a database passes through redact() before it is printed, thrown or written
// to resources.json: a connection string's password must never leave the process.

const MASK = "***";

/**
 * `text` with passwords removed: the password of a URI (`scheme://user:pw@host`), the value of
 * `Password=` / `Pwd=` in a key=value string, and every exact occurrence of `secrets` (the
 * resolved connection strings and their passwords, in case a tool echoes them in another form).
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  // Longest first, so a connection string is masked whole before its password inside it.
  for (const s of [...secrets].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length)) out = out.split(s).join(MASK);
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@]*@/gi, `$1${MASK}@`);
  out = out.replace(/\b(password|pwd)(\s*=\s*)("(?:[^"]|"")*"|'(?:[^']|'')*'|[^;\s]*)/gi, `$1$2${MASK}`);
  return out;
}
