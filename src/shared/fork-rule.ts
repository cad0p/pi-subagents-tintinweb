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
 * Whether a fork that starts right before a reply must take that reply along. Asked with the roles of the messages
 * before the reply, newest first, until it answers; no answer at the chat's start is no.
 *
 * A fork starts with its chat's own request, or it can't use the cache point that request wrote. Anthropic takes a
 * later system message only at the end of a request or right before a reply, so pi sends it behind every message that
 * follows it. When the fork leaves the reply out, its own message is such a one: the system message then stands behind
 * it instead of before it, and the request differs from there on. The first system message always leads and doesn't move.
 */
export function replyStays(): (role: string) => boolean | undefined {
  let note = false;
  return (role) => {
    if (role === "system") note = true;
    else if (!note) return false;
    else if (role === "assistant") return true;
    return undefined;
  };
}

/** The result a fork gets for each call of a reply it took along: every request needs one, and the call isn't the fork's. */
export function closedCall(call: { id: string; name: string }, timestamp: number) {
  const text =
    "This call belongs to the chat you are a copy of, and its result goes there. Don't wait for it and don't make the call again.";
  return {
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp,
  };
}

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
