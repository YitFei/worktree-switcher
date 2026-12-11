// What one database type knows (tools, SQL, marker, probe, connection-string format). The
// database driver (driver.ts) owns the order of the steps and every guard, once for all types; a
// dialect only does what it is asked. Dialects register in DIALECTS (postgres: 13d; mysql: 13g; mssql 13h).
import type { DbType } from "../config.js";
import type { DockerTarget } from "./docker.js";
import { mssql } from "./mssql.js";
import { mysql } from "./mysql.js";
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
  /** The container, for messages; docker mode when set. */
  docker?: string;
  dockerPort: number;
  /** Docker mode: the checked local endpoint and the container's client variable names to clear (set by the driver after G5). */
  dockerTarget?: DockerTarget;
}

/** How the G1 probe treats a source it cannot find: "error" (create, setup; the default) or "pass" (drop). */
export interface ProbeOptions {
  missingSource?: "error" | "pass";
}

export interface Dialect {
  type: DbType;
  /** Longest database name the server accepts. */
  maxNameLength: number;
  /** The server's own databases, never a target (lower case). */
  systemDatabases: readonly string[];
  /** Local server names besides localhost, 127.0.0.1 and ::1 (e.g. mssql "." and "(local)"). */
  localHosts: readonly string[];
  /**
   * The snapshot creates the database itself (mssql RESTORE, inside the clone procedure): the driver
   * then skips createDatabase and writeMarker and passes the marker to the snapshot, which writes it
   * (README 2c, 6c, 7p).
   */
  createsBySnapshot?: boolean;
  /** Parse a connection string of this type. Throws on one it cannot read (the message must not carry the string). */
  parse(url: string): ConnInfo;
  /** `url` with only the database replaced, in its own format ({db.url}). */
  withDatabase(url: string, database: string): string;
  /** The tools exist and are new enough; throws naming what is missing. */
  checkTools(conn: Conn): Promise<void>;
  /**
   * G1 probe: null when the connection's role cannot drop or alter `source`, else why it can. A
   * source the probe cannot find is an error, unless `opts.missingSource` is "pass" (at drop, review
   * M12: a database that does not exist cannot be dropped): then every check that does not need the
   * source still runs, and so does every check of the source the role can still see.
   */
  canDropSource(conn: Conn, source: string, opts?: ProbeOptions): Promise<string | null>;
  exists(conn: Conn, database: string): Promise<boolean>;
  createDatabase(conn: Conn, database: string): Promise<void>;
  writeMarker(conn: Conn, database: string, marker: string): Promise<void>;
  /** The marker text, or null when the database has none. */
  readMarker(conn: Conn, database: string): Promise<string | null>;
  /**
   * Copy `source` into the existing, empty `database`; with createsBySnapshot, create `database`
   * and write `marker` into it. Progress lines go to `log`.
   */
  snapshot(conn: Conn, source: string, database: string, timeoutSec: number, log: (line: string) => void, marker?: string): Promise<void>;
  /** `marker`: the marker text the driver just checked (G3); a dialect that can drops only while it is unchanged (mssql: one batch). */
  dropDatabase(conn: Conn, database: string, opts: { force: boolean; marker?: string }): Promise<void>;
  /** What `wts db setup` needs of this type (8b); a type without it cannot be set up yet. */
  setup?: DialectSetup;
}

/** The restricted role setup makes or aligns (8b4), and what it reports about. */
export interface SetupRequest {
  role: string;
  /** The role's password: from the admin variable, or generated. Never printed. */
  password: string;
  source: string;
  /** The user of `from`, for the hardening warning (8b7). */
  fromUser: string;
  /** The `from` variable's name, for messages. */
  fromEnv: string;
  /** The resource's `name` template (mysql grants the copies by its fixed prefix). */
  nameTemplate: string;
  /** The admin variable's name, for the advice after a refused role (review M17). */
  adminEnv?: string;
  /** The role setup makes when the admin variable is not set (`wts_<source>`). */
  defaultRole?: string;
}

/** What setup read as the superuser; only the dialect that made it reads its fields. */
export interface SetupState {
  readonly type: DbType;
}

/** One step of 8b4. `sql` is run as the superuser; a step without it changes nothing. */
export interface SetupStep {
  status: "created" | "granted" | "aligned" | "unchanged";
  text: string;
  sql?: string;
}

/**
 * Setup's pieces for one type (8b, G8). The flow (commands/db.ts) owns the order, the report, the
 * superuser and every guard; the probe at the end is the dialect's `canDropSource`, the same one
 * create runs. The builders may emit only role creation, attribute and password alignment, and
 * GRANT: a static test refuses DROP, REVOKE, ALTER DATABASE and OWNER in any of them (G8 rule 3).
 */
export interface DialectSetup {
  /** The user the superuser prompt offers (postgres / sa / root). */
  superuserDefault: string;
  /** 8b2: the tools exist, without a server connection; e.g. "psql, pg_dump, pg_restore 16.4". */
  toolVersions(conn: Conn): Promise<string>;
  /**
   * 8b3, 8b4, 8b7, read-only as the superuser (connected to the source database). Throws when the
   * connection lacks the rights setup needs or the server is too old.
   */
  inspect(su: Conn, req: SetupRequest): Promise<SetupState>;
  /** 8b4: the steps from that state, in order. Pure. Throws to refuse an existing role it must not adopt (G8 rule 4). */
  plan(state: SetupState, req: SetupRequest): SetupStep[];
  /** Runs one step's statement as the superuser. */
  execute(su: Conn, statement: string): Promise<void>;
  /** 8b7: warnings, nothing changed. */
  warnings(state: SetupState, req: SetupRequest): string[];
  /** `--print-sql`: every statement setup may run, conditions as comments, the password as a placeholder. Pure. */
  printSql(req: Omit<SetupRequest, "password">): string[];
}

/** The dialect of each type. A type without one loads from wts.json but cannot be created yet. */
export const DIALECTS: Partial<Record<DbType, Dialect>> = { postgres, mysql, mssql };

// The docker helpers live in docker.ts; re-exported here for the callers and tests that import them from the dialect.
export { dockerSources } from "./docker.js";
