/**
 * worktree.ts — Git worktree isolation for agents, as the pi CLI runs it: the rules of `shared/worktree.ts`, each step
 * done at once with a child process, and this process's switch.
 *
 * Creates a temporary git worktree so the agent works on an isolated copy of the repo.
 * On completion, if no changes were made, the worktree is cleaned up.
 * If changes exist, a branch is created and returned in the result.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { DEFAULT_SETTINGS } from "./shared/settings.js";
import { realOrSelf } from "./shared/spawn-cwd.js";
import {
  cleanupWorktreeSteps,
  createWorktreeSteps,
  pruneWorktreesSteps,
  recreateWorktreeSteps,
  validateWorktreeSteps,
  type WorktreeCleanupResult,
  type WorktreeInfo,
  type WorktreeRecord,
  type WorktreeStep,
  type WorktreeSteps,
} from "./shared/worktree.js";

export type { WorktreeCleanupResult, WorktreeInfo, WorktreeRecord };
export { realOrSelf };

/**
 * Project-wide switch for worktree isolation (`worktreeIsolation` in
 * subagents.json). Default `true` — unchanged behaviour.
 *
 * The `"off"` isolation value gives a model a legal way to decline a worktree,
 * but it still depends on the model choosing it. This is the deterministic half
 * of the same fix: on a large repo where every worktree costs real time and
 * disk, turning it off means no caller can create one, whatever it passes.
 */
let worktreeIsolationEnabled = DEFAULT_SETTINGS.worktreeIsolation;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
  worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
  return worktreeIsolationEnabled;
}

/** One step, done now. */
function doStep(step: WorktreeStep): string | boolean {
  if ("exists" in step) return existsSync(step.exists);
  if ("real" in step) return realOrSelf(step.real);
  return execFileSync("git", [...step.git], { cwd: step.cwd, stdio: "pipe", timeout: step.timeoutMs }).toString().trim();
}

/** Runs a rule to its end before it returns; a failed step is the rule's to handle. */
function run<T>(steps: WorktreeSteps<T>): T {
  let at = steps.next();
  while (!at.done) {
    let answer: string | boolean;
    try {
      answer = doStep(at.value);
    } catch (err) {
      at = steps.throw(err);
      continue;
    }
    at = steps.next(answer);
  }
  return at.value;
}

/**
 * Create a temporary git worktree for an agent.
 * Returns the worktree path, or undefined if not in a git repo.
 */
export function createWorktree(cwd: string, agentId: string): WorktreeInfo | undefined {
  return run(createWorktreeSteps(cwd, agentId, tmpdir()));
}

/** Why the directory at `worktree.path` is not this agent's own worktree, or undefined when it is. */
export function validateWorktree(worktree: WorktreeRecord, anchor: string): string | undefined {
  return run(validateWorktreeSteps(worktree, anchor));
}

/** Recreate a removed worktree at its recorded path. Returns git's reason on failure and never throws. */
export function recreateWorktree(worktree: WorktreeRecord, anchor: string, branch: string | undefined): string | undefined {
  return run(recreateWorktreeSteps(worktree, anchor, branch));
}

/**
 * Clean up a worktree after agent completion: its changes go to a branch, the copy is removed — and stays when git
 * could not save them, with the reason, as on Pi Roam. A settle therefore never loses work: either the branch has it
 * or the copy it is in is still there, and the answer says which.
 */
export function cleanupWorktree(cwd: string, worktree: WorktreeRecord, agentDescription: string): WorktreeCleanupResult {
  return run(cleanupWorktreeSteps(cwd, worktree, agentDescription, { keepOnFailure: true }));
}

/**
 * Prune any orphaned worktrees (crash recovery).
 */
export function pruneWorktrees(cwd: string): void {
  run(pruneWorktreesSteps(cwd));
}
