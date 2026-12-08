// The SCRAM-SHA-256 verifier postgres stores for a password (RFC 5802 / RFC 7677, the format of
// pg_authid.rolpassword). `wts db setup` sends the verifier, never the password: a string "already
// in ... SCRAM-encrypted format ... is stored as-is", while a plain password "might also be logged"
// (CREATE ROLE docs, decision 7i). node:crypto only, no dependency.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

/** postgres' default scram_iterations. */
const ITERATIONS = 4096;
/** The highest iteration count wts recomputes when it compares a stored verifier (a cost limit). */
const MAX_ITERATIONS = 1_000_000;

/**
 * The verifier of `password`: `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`. Only
 * printable ASCII passwords are accepted, where SASLprep (which the server applies) changes nothing.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = ITERATIONS): string {
  if (!/^[\x20-\x7e]+$/.test(password)) throw new Error("the password must be printable ASCII (wts makes no SASLprep)");
  const salted = pbkdf2Sync(Buffer.from(password, "utf8"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Whether `verifier` (as stored by the server) belongs to `password`; false for any other format (md5, none). */
export function scramMatches(verifier: string, password: string): boolean {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.exec(verifier);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > MAX_ITERATIONS || !/^[\x20-\x7e]+$/.test(password)) return false;
  const again = Buffer.from(scramVerifier(password, Buffer.from(m[2], "base64"), Number(m[1])));
  const stored = Buffer.from(verifier);
  return again.length === stored.length && timingSafeEqual(again, stored);
}
