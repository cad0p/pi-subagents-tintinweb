/**
 * spawn-cwd.ts — the checks on a caller's `cwd`: where an agent may be started.
 */

import { resolve } from "node:path";
import type { HostFiles } from "./host.js";
import { nodeFiles } from "./node-files.js";
import { type TrustHost, targetTrustRefusal } from "./project-trust.js";
import type { IsolationMode, SubagentType } from "./types.js";

/** A path's real path, or the path itself when it cannot be resolved. */
export function realOrSelf(path: string, files: HostFiles = nodeFiles): string {
  return files.real(path);
}

/**
 * The existence half of the `cwd` checks: at the spawn, and again when a queued spawn starts, since the directory
 * may be gone by then. Curated errors instead of TypeErrors from fs internals.
 */
export function assertSpawnCwdExists(cwd: string, files: HostFiles = nodeFiles): void {
  if (!files.exists(cwd)) throw new Error(`\`cwd\` does not exist: "${cwd}"`);
  if (!files.isDirectory(cwd)) throw new Error(`\`cwd\` is not a directory: "${cwd}"`);
}

/** What a `cwd` may not be combined with, as the spawn resolved it. */
export interface SpawnCwdContext {
  /** The spawning session's directory: a relative `cwd` resolves here, and naming it is refused. */
  baseCwd: string;
  isolation: IsolationMode | undefined;
  /** The agent file's own `isolation:`, which wins over the call's. */
  fileIsolation: IsolationMode | undefined;
  type: SubagentType;
  fork: boolean;
  /** Whether the project allows worktrees (`worktreeIsolation`). When it does not, a requested one is dropped, so it cannot clash. */
  worktreeIsolation: boolean;
}

/**
 * Resolve and check a caller's `cwd` (#360): one rule for the Agent tool on every surface, the cross-extension RPC
 * and a schedule registration. `undefined`/`null` mean unset (RPC callers send arbitrary JSON). Returns the absolute
 * path the run, the queue, the ledger and a job all carry, or throws the refusal.
 */
export function normalizeSpawnCwd(host: TrustHost, cwd: unknown, context: SpawnCwdContext): string | undefined {
  if (cwd == null) return undefined;
  if (typeof cwd !== "string") throw new Error(`\`cwd\` must be a path: "${String(cwd)}"`);
  const target = resolve(context.baseCwd, cwd);
  // Through the host's files: on a Pi whose server is another user, `statSync` here would answer for the wrong
  // machine (HostFiles carries the reason).
  assertSpawnCwdExists(target, host.files);
  if (realOrSelf(target, host.files) === realOrSelf(context.baseCwd, host.files)) throw new Error("`cwd` is this session's own directory; omit it.");
  if (context.isolation === "worktree" && context.worktreeIsolation) {
    throw new Error(
      context.fileIsolation === "worktree"
        ? `\`cwd\` cannot be combined with isolation "worktree": agent "${context.type}" sets isolation: worktree in its file.`
        : '`cwd` cannot be combined with isolation "worktree".',
    );
  }
  if (context.fork) throw new Error("`cwd` cannot be combined with a fork.");
  const refusal = targetTrustRefusal(host, target);
  if (refusal) throw new Error(refusal);
  return target;
}
