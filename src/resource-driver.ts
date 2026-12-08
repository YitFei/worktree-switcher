// One interface for every kind of per-worktree resource. The flow around it (when to create,
// resources.json, the lock, remove and prune, liveSharer) lives once in commands/resources.ts; a
// driver only knows how to create, drop and describe its own kind. Kinds: "command" (the
// project's own create and drop commands, commands/resource-command.ts) and "database" (a typed
// resource: a snapshot made by wts itself).
import type { ResourceConfig, ResourceKind } from "./config.js";
import type { CtxWithConfig } from "./context.js";
import type { ResourceRecord } from "./resources.js";

export interface DropOptions {
  /** `wts remove --force`: the driver may end what still uses the resource. */
  force: boolean;
}

/**
 * null: dropped (or already gone). `failed`: the drop did not happen and may be retried by `wts
 * prune`; `what` is the command or target shown with the reason. `refused`: a guard said no; a
 * person must look, and wts never turns it into a drop.
 */
export type DropOutcome = null | { failed: string; what?: string } | { refused: string };

export interface ResourceDriver {
  kind: ResourceKind;
  /**
   * Create `name` for `ctx.current` from its wts.json entry and return the record to keep. Throws
   * a WtsError when it was not created; nothing that needs its values may start then.
   */
  create(ctx: CtxWithConfig, name: string, cfg: ResourceConfig): Promise<ResourceRecord>;
  /** Drop `name` of `worktree` as recorded in `rec`. Prints its own progress; never throws for a failed drop. */
  drop(ctx: CtxWithConfig, worktree: string, name: string, rec: ResourceRecord, opts: DropOptions): Promise<DropOutcome>;
  /** The values `{<name>.<key>}` renders to for this record. */
  values(rec: ResourceRecord): Record<string, string>;
  /** A short description of the record, e.g. "values: path, token". */
  describe(rec: ResourceRecord): string;
  /**
   * What a drop of `rec` for `worktree` would act on (for a command resource, the drop command as
   * rendered). Two records with the same target are the same resource (liveSharer). May throw
   * when it cannot be worked out.
   */
  target(ctx: CtxWithConfig, worktree: string, name: string, rec: ResourceRecord): string;
}
