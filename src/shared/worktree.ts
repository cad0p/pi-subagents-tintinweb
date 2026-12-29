/**
 * worktree.ts — a helper's own copy of the repo: how a git worktree is made, checked, made again and cleaned up.
 *
 * The rules only. Each one is a generator that YIELDS what it needs from the machine (a git command, whether a path is
 * there) and is given the answer, or has the failure thrown into it: the pi CLI runs them at once with child processes
 * (`src/worktree.ts`), a durable host through the machine's own environment, which answers later
 * (`src/durable/worktree.ts`). So both make the same copy, keep the same branch and say the same.
 */

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

export interface WorktreeInfo {
  /** Absolute path to the worktree directory (the copied repo's root). */
  path: string;
  /** Branch name created for this worktree (if changes exist). */
  branch: string;
  /** Commit SHA that the worktree was created from. */
  baseSha: string;
  /**
   * Absolute git common dir of the repo the copy belongs to (`.git`, or a bare
   * repo's root). Anchors every later git call, so a repo the copy came from
   * that is deleted after the run settles cannot strand the copy.
   */
  commonDir: string;
}

/**
 * A worktree as it is recorded on a run or in a ledger. `commonDir` is absent
 * on a record recovered from a ledger written before it was captured; a resume
 * of that record is refused instead of run outside the copy.
 */
export type WorktreeRecord = Omit<WorktreeInfo, "commonDir"> & { commonDir?: string };

export interface WorktreeCleanupResult {
  /** Whether changes were found in the worktree. */
  hasChanges: boolean;
  /** Branch name if changes were committed. */
  branch?: string;
  /** Worktree path if it was kept. */
  path?: string;
  /** Why the copy was left where it is (`keepOnFailure`): its work isn't on a branch. */
  failure?: string;
}

/**
 * What a rule asks of the machine: a git command (answered with what it printed, trimmed; thrown when it failed, with
 * git's `stderr` on the error), whether `exists` is there, or the `real` path of one.
 */
export type WorktreeStep =
  | { readonly git: readonly string[]; readonly cwd: string; readonly timeoutMs: number }
  | { readonly exists: string }
  | { readonly real: string };

/** A rule at work: its steps, and what it comes to. */
export type WorktreeSteps<T> = Generator<WorktreeStep, T, string | boolean>;

function* git(cwd: string, args: readonly string[], timeoutMs = 5000): WorktreeSteps<string> {
  return String(yield { git: args, cwd, timeoutMs });
}

function* real(path: string): WorktreeSteps<string> {
  return String(yield { real: path });
}

/** The `Agent` tool's refusal when no copy could be made: a run never goes on in the shared folder instead. */
export const WORKTREE_REFUSAL =
  'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
  "Initialize git and commit at least once, or omit `isolation`.";

/**
 * Create a temporary git worktree for an agent, in `tmp`.
 * Returns the worktree, or undefined if not in a git repo.
 */
export function* createWorktreeSteps(cwd: string, agentId: string, tmp: string): WorktreeSteps<WorktreeInfo | undefined> {
  // Verify we're in a git repo with at least one commit (HEAD must exist)
  let baseSha: string;
  let commonDir: string;
  try {
    yield* git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    baseSha = yield* headSha(cwd);
    // Resolved here, not by `--path-format=absolute` (git >= 2.31): git prints a
    // relative common dir when asked from inside a subdirectory, which would
    // otherwise resolve against the wrong cwd later.
    commonDir = resolve(cwd, yield* git(cwd, ["rev-parse", "--git-common-dir"]));
  } catch {
    return undefined;
  }

  const branch = `pi-agent-${agentId}`;
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmp, `pi-agent-${agentId}-${suffix}`);

  try {
    // Create detached worktree at HEAD
    yield* git(cwd, ["worktree", "add", "--detach", worktreePath, "HEAD"], 30000);
    return { path: worktreePath, branch, baseSha, commonDir };
  } catch {
    // If worktree creation fails, return undefined: the caller refuses the run
    return undefined;
  }
}

/** The first line git wrote to stderr: the reason a recreation or validation failed. */
function gitReason(err: unknown): string {
  const stderr = (err as { stderr?: Buffer | string | null }).stderr;
  const text = (stderr ? String(stderr) : String(err)).trim();
  return text.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "git failed";
}

/** The worktree checkout's HEAD. */
function* headSha(path: string): WorktreeSteps<string> {
  return yield* git(path, ["rev-parse", "HEAD"]);
}

/** The branch the worktree is checked out on, or undefined when it is detached. */
function* worktreeBranch(path: string): WorktreeSteps<string | undefined> {
  const name = yield* git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return name === "HEAD" ? undefined : name;
}

/**
 * Whether a directory at `worktree.path` is this agent's own worktree. An
 * existing path is never trusted on its existence alone: a leftover directory,
 * or another repo's worktree, would run the resumed child outside its
 * isolation. It must share `anchor` (the repo's common dir); a copy whose
 * registration git pruned no longer resolves one, so it is refused too.
 *
 * The recorded base commit is left alone: a crashed run may have committed in
 * the leftover copy, and those commits are only kept (on a branch) if the next
 * settle still sees them ahead of the base.
 */
export function* validateWorktreeSteps(worktree: WorktreeRecord, anchor: string): WorktreeSteps<string | undefined> {
  const notOurs = `${worktree.path} exists and is not this agent's worktree`;
  try {
    const commonDir = resolve(worktree.path, yield* git(worktree.path, ["rev-parse", "--git-common-dir"]));
    return (yield* real(commonDir)) === (yield* real(anchor)) ? undefined : notOurs;
  } catch {
    return notOurs;
  }
}

/**
 * Recreate a removed worktree at its recorded path: on `branch` when a settle
 * kept one, else detached at the base commit. Returns git's reason on failure and
 * never throws; `baseSha` becomes the created checkout's HEAD, so a resumed run
 * that changes nothing is removed instead of authoring a branch.
 */
export function* recreateWorktreeSteps(
  worktree: WorktreeRecord,
  anchor: string,
  branch: string | undefined,
): WorktreeSteps<string | undefined> {
  try {
    // A registration the removed copy left behind would block the add at the same path.
    yield* git(anchor, ["worktree", "prune"]);
    yield* git(
      anchor,
      branch
        ? ["worktree", "add", worktree.path, branch]
        : ["worktree", "add", "--detach", worktree.path, worktree.baseSha],
      30000,
    );
    if (branch) worktree.branch = branch;
    worktree.baseSha = yield* headSha(worktree.path);
    return undefined;
  } catch (err) {
    return gitReason(err);
  }
}

/**
 * Clean up a worktree after agent completion.
 * - If no changes: remove worktree entirely.
 * - If changes exist: create a branch, commit changes, return branch info.
 * - If the copy is already on a branch (a resume recreated it on the branch its
 *   first settle kept): keep that name, no second branch, and remove the copy.
 *
 * When git fails on the way the copy is removed all the same, unless `keepOnFailure`: then it stays, with the reason.
 */
export function* cleanupWorktreeSteps(
  cwd: string,
  worktree: WorktreeRecord,
  agentDescription: string,
  options: { keepOnFailure?: boolean } = {},
): WorktreeSteps<WorktreeCleanupResult> {
  if (!(yield { exists: worktree.path })) {
    return { hasChanges: false };
  }

  try {
    const kept = yield* worktreeBranch(worktree.path);
    // Check for uncommitted changes in the worktree
    const status = yield* git(worktree.path, ["status", "--porcelain"], 10000);
    // A clean copy can still be ahead of its base: the agent committed its own
    // work (detached, or on a branch it checked out). Read HEAD before the
    // preservation commit below moves it.
    const moved = (yield* headSha(worktree.path)) !== worktree.baseSha;

    if (status) {
      // Changes exist — stage, commit, and create a branch
      yield* git(worktree.path, ["add", "-A"], 10000);
      // Truncate description for commit message (no shell sanitization needed — git gets its arguments as they are)
      const safeDesc = agentDescription.slice(0, 200);
      const commitMsg = `pi-agent: ${safeDesc}`;
      yield* git(worktree.path, ["commit", "--no-verify", "-m", commitMsg], 10000);
    } else if (kept === undefined && !moved) {
      // Detached at its base: nothing to keep
      yield* removeWorktree(cwd, worktree.path);
      return { hasChanges: false };
    }

    // A checkout on a branch (a resumed copy) keeps the branch its settle gave it.
    if (kept !== undefined) {
      worktree.branch = kept;
      worktree.baseSha = yield* headSha(worktree.path);
      yield* removeWorktree(cwd, worktree.path);
      return { hasChanges: Boolean(status) || moved, branch: kept, path: worktree.path };
    }

    // Create a branch pointing to the worktree's HEAD.
    // If the branch already exists, append a suffix to avoid overwriting previous work.
    let branchName = worktree.branch;
    try {
      yield* git(worktree.path, ["branch", branchName]);
    } catch {
      // Branch already exists — use a unique suffix
      branchName = `${worktree.branch}-${Date.now()}`;
      yield* git(worktree.path, ["branch", branchName]);
    }
    // Update branch name in worktree info for the caller
    worktree.branch = branchName;

    // Remove the worktree (branch persists in main repo)
    yield* removeWorktree(cwd, worktree.path);

    return {
      hasChanges: true,
      branch: worktree.branch,
      path: worktree.path,
    };
  } catch (err) {
    if (options.keepOnFailure) return { hasChanges: true, path: worktree.path, failure: gitReason(err) };
    // Best effort cleanup on error
    yield* removeWorktree(cwd, worktree.path);
    return { hasChanges: false };
  }
}

/**
 * What a settled run's answer ends with, so whoever started the agent finds its work; "" when there is nothing to say.
 * `earlier` is the branch an earlier run of the same agent left.
 */
export function worktreeNote(cleaned: WorktreeCleanupResult | undefined, earlier?: string): string {
  if (cleaned?.failure) {
    return `\n\n---\nIts changes could not be saved to a branch (${cleaned.failure}). They are still in its worktree: \`${cleaned.path}\`.`;
  }
  if (!cleaned?.branch) return "";
  if (cleaned.hasChanges) {
    return `\n\n---\nChanges saved to branch \`${cleaned.branch}\`. Merge with: \`git merge ${cleaned.branch}\``;
  }
  return earlier === cleaned.branch
    ? `\n\n---\nNo new changes; this agent's earlier changes are on branch \`${cleaned.branch}\`.`
    : "";
}

/**
 * Force-remove a worktree.
 */
function* removeWorktree(cwd: string, worktreePath: string): WorktreeSteps<void> {
  try {
    yield* git(cwd, ["worktree", "remove", "--force", worktreePath], 10000);
  } catch {
    // If git worktree remove fails, try pruning
    yield* pruneWorktreesSteps(cwd);
  }
}

/**
 * Prune any orphaned worktrees (crash recovery).
 */
export function* pruneWorktreesSteps(cwd: string): WorktreeSteps<void> {
  try {
    yield* git(cwd, ["worktree", "prune"]);
  } catch { /* ignore */ }
}
