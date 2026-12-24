/**
 * fork-rule.ts — when a fork of the caller is refused, and in which words (#304, #366).
 */

import type { IsolationMode } from "./types.js";

/** Everything the gate reads: values the caller already resolved. */
export interface ForkSpawnRequest {
  /** Nesting depth of the fork being spawned. */
  childDepth: number;
  /** The caller's cap. */
  maxSubagentDepth: number;
  /** Resolved by the Agent tool, passed through by the RPC. */
  isolation: IsolationMode | undefined;
}

/** The sentence every fork refusal ends with: the way out. */
const REFUSAL_TAIL = "Start another agent type instead.";

/** A fork refusal naming what would differ. */
export function forkRefusal(difference: string): string {
  return `Cannot start a fork: ${difference}. ${REFUSAL_TAIL}`;
}

/** A caller whose first message is the call itself has nothing before it. */
export const NOTHING_TO_FORK = forkRefusal("your session has no message to fork from, only the call being made now");

/**
 * Why this fork would not be the caller, or undefined when it would be. A fork always takes the
 * caller's model, tools and prompt (#366), so only the spawn's own shape can make it differ. Every
 * applicable reason is listed, so a call that trips two names both.
 */
export function forkSpawnRefusal(request: ForkSpawnRequest): string | undefined {
  const reasons: string[] = [];
  if (request.childDepth >= request.maxSubagentDepth) {
    reasons.push(
      `the fork would be at the nesting depth cap (depth ${request.childDepth} of ${request.maxSubagentDepth}), so it would not carry Agent or TaskStop`,
    );
  }
  if (request.isolation === "worktree") {
    reasons.push("the fork would run in a worktree, so its working directory and system prompt would differ");
  }
  if (reasons.length === 0) return undefined;
  return forkRefusal(reasons.join("; "));
}
