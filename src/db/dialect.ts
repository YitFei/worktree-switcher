// What one database type knows (tools, SQL, marker, probe, connection-string format). The
// database driver (driver.ts) owns the order of the steps and every guard, once for all types; a
// dialect only does what it is asked. Dialects register in DIALECTS (postgres: 13d; mysql 13g, mssql 13h).
import { execFileSync } from "node:child_process";
import type { DbType } from "../config.js";
import { postgres } from "./postgres.js";

/** A parsed connection string. `password` is kept in memory only, for redact(). */
export interface ConnInfo {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
}

/** Where a dialect connects and how: the admin connection string, and docker mode when set. */
export interface Conn {
  /** The full connection string (a secret). */
  url: string;
  info: ConnInfo;
  docker?: string;
  dockerPort: number;
}

export interface Dialect {
  type: DbType;
  /** Longest database name the server accepts. */
  maxNameLength: number;
  /** The server's own databases, never a target (lower case). */
  systemDatabases: readonly string[];
  /** Local server names besides localhost, 127.0.0.1 and ::1 (e.g. mssql "." and "(local)"). */
  localHosts: readonly string[];
  /** Parse a connection string of this type. Throws on one it cannot read (the message must not carry the string). */
  parse(url: string): ConnInfo;
  /** `url` with only the database replaced, in its own format ({db.url}). */
  withDatabase(url: string, database: string): string;
  /** The tools exist and are new enough; throws naming what is missing. */
  checkTools(conn: Conn): Promise<void>;
  /** G1 probe: null when the connection's role cannot drop or alter `source`, else why it can. */
  canDropSource(conn: Conn, source: string): Promise<string | null>;
  exists(conn: Conn, database: string): Promise<boolean>;
  createDatabase(conn: Conn, database: string): Promise<void>;
  writeMarker(conn: Conn, database: string, marker: string): Promise<void>;
  /** The marker text, or null when the database has none. */
  readMarker(conn: Conn, database: string): Promise<string | null>;
  /** Copy `source` into the existing, empty `database`. Progress lines go to `log`. */
  snapshot(conn: Conn, source: string, database: string, timeoutSec: number, log: (line: string) => void): Promise<void>;
  dropDatabase(conn: Conn, database: string, opts: { force: boolean }): Promise<void>;
}

/** The dialect of each type. A type without one loads from wts.json but cannot be created yet. */
export const DIALECTS: Partial<Record<DbType, Dialect>> = { postgres };

/** The host ports a container publishes for its `containerPort` (docker port). Replaced by tests. */
export type DockerPorts = (container: string, containerPort: number) => Promise<number[]>;

export const dockerSources: { hostPorts: DockerPorts } = {
  hostPorts: async (container, containerPort) => {
    let out: string;
    try {
      out = execFileSync("docker", ["port", container, `${containerPort}/tcp`], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true });
    } catch {
      return [];
    }
    return out
      .split(/\r?\n/)
      .map((l) => Number(/:(\d+)\s*$/.exec(l)?.[1]))
      .filter((p) => Number.isInteger(p) && p > 0);
  },
};
