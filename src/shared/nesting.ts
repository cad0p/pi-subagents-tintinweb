/**
 * nesting.ts — whether a helper may start another agent, and which types it may name: one rule for every host.
 *
 * A host keeps the facts (how deep a helper sits, what its file allows) where its helpers live; what they mean is
 * decided here, in the sentences the pi CLI answers with.
 */
import { getAvailableTypesIn, isValidTypeIn, resolveTypeIn } from "./agent-types.js";
import { isForkType } from "./default-agents.js";
import type { AgentConfig } from "./types.js";

/** What decides a helper's own `Agent` calls. */
export type Nesting = {
  /** The caller's own depth: a main session is 0, the helpers it starts are 1. */
  readonly depth: number;
  readonly maxSubagentDepth: number;
  /** The types its file lets it start; undefined: it never opted in. */
  readonly allowedSubagents?: AgentConfig["allowedSubagents"];
  /** The caller is itself a fork. */
  readonly fork?: boolean;
};

/** The depth limit a helper runs under: its own file may only tighten the one it inherits. */
export function nestedMaxDepth(inherited: number, own: number | undefined): number {
  return own === undefined ? inherited : Math.min(inherited, own);
}

/** The types this helper's own calls may name, or why it may start none of this kind. */
export function nestedTypes({ fork, allowedSubagents }: Nesting, requested: string): { allowed: "all" | string[] } | { refusal: string } {
  if (fork === true && isForkType(requested))
    return { refusal: "A fork cannot start a fork. Start another agent type, or do the work yourself." };
  if (allowedSubagents === undefined)
    return {
      refusal: "Nested subagent call blocked: this agent did not set `allowed_subagents`, so it cannot spawn. Complete the task directly.",
    };
  return { allowed: allowedSubagents };
}

/** Why the caller sits too deep to start an agent, or undefined. */
export function depthRefusal({ depth, maxSubagentDepth }: Pick<Nesting, "depth" | "maxSubagentDepth">): string | undefined {
  return depth >= maxSubagentDepth
    ? `Nested subagent call blocked (depth=${depth}, max=${maxSubagentDepth}). Complete the task directly.`
    : undefined;
}

/**
 * The type a helper's call names. An unknown one is refused: `fallbackSubagent` is for the main session, since a
 * fallback here would hand a helper a type its file doesn't allow.
 */
export function resolveNestedTypeIn(
  registry: Map<string, AgentConfig>,
  requested: string,
  allowedSubagents: "all" | string[],
): { type: string } | { refusal: string } {
  const allowed = allowedSubagents === "all" ? undefined : new Set(allowedSubagents.map((name) => resolveTypeIn(registry, name) ?? name));
  const type = resolveTypeIn(registry, requested);
  if (!type || !isValidTypeIn(registry, type)) {
    const available = getAvailableTypesIn(registry).filter((name) => allowed === undefined || allowed.has(name));
    return { refusal: `Unknown or disabled nested agent type: "${requested}". Available: ${available.join(", ") || "none"}.` };
  }
  if (allowed !== undefined && !allowed.has(type))
    return { refusal: `Nested agent type "${type}" is not allowed for this parent. Allowed: ${[...allowed].join(", ")}.` };
  return { type };
}
