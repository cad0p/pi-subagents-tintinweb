/**
 * invocation-config.ts — what a call and an agent file resolve to together, and the parameters a call may no longer pass.
 */

import type { AgentConfig, IsolationMode, ThinkingLevel } from "./types.js";

/**
 * The removed `isolated` parameter (issue #177).
 *
 * TypeBox sets no `additionalProperties: false`, and cross-extension RPC
 * forwards its options verbatim, so a stale caller — a cached prompt, a
 * third-party extension still passing the old options — would otherwise be
 * accepted silently and get a fully-tooled agent that it asked to be hermetic.
 * Every entry point refuses the field with this one message instead.
 */
export const ISOLATED_REMOVED =
  'The "isolated" parameter was removed. For a hermetic agent, set `extensions: false`, `skills: false` and `scoped_models: false` in its agent file and omit `allowed_subagents`.';

/**
 * The removed `inherit_context` parameter (#366). Ignoring it would start a fresh agent the caller
 * believes has this conversation, so it is refused like `isolated`.
 */
export const INHERIT_CONTEXT_REMOVED =
  'The "inherit_context" parameter was removed. To fork this conversation, call Agent with subagent_type: "fork".';

/** The refusal message when unvalidated params still carry a removed parameter. */
export function removedParamError(params: unknown): string | undefined {
  if (params === null || typeof params !== "object") return undefined;
  if ("isolated" in params) return ISOLATED_REMOVED;
  // `inheritContext` is the RPC's spelling of the same removed option.
  if ("inherit_context" in params || "inheritContext" in params) return INHERIT_CONTEXT_REMOVED;
  return undefined;
}

interface AgentInvocationParams {
  max_turns?: number;
  /**
   * Untyped on purpose. The tool schema builds this field conditionally and
   * spreads it, which erases TypeBox's literal inference to `unknown`. The
   * resolver below narrows by comparison rather than trusting the declaration,
   * which also makes it safe for the cross-extension RPC path, where options
   * arrive unvalidated.
   */
  isolation?: unknown;
}

interface ResolveOptions {
  /**
   * Whether worktree isolation is permitted at all. False when the project set
   * `worktreeIsolation: false`, which drops a requested worktree rather than
   * failing the call: the fail-loud precedent covers spawns that *cannot* work,
   * while this one is the user opting out, and throwing would break exactly the
   * calls the `"off"` value exists to tolerate. Defaults to allowed.
   */
  worktreeAllowed?: boolean;
}

export function resolveAgentInvocationConfig(
  agentConfig: AgentConfig | undefined,
  params: AgentInvocationParams,
  opts?: ResolveOptions,
): {
  modelInput?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  isolation?: IsolationMode;
} {
  // Precedence first, collapse second — reversing these loses the veto, since
  // an agent file's "off" only outranks a caller's "worktree" while it is still
  // a value. Everything downstream then sees "worktree" or nothing at all.
  const requested = agentConfig?.isolation ?? params.isolation;
  const isolation = requested === "worktree" && opts?.worktreeAllowed !== false ? "worktree" : undefined;

  return {
    modelInput: agentConfig?.model,
    thinking: agentConfig?.thinking,
    maxTurns: agentConfig?.maxTurns ?? params.max_turns,
    isolation,
  };
}
