import { Type } from "@sinclair/typebox";
import type { AgentConfig, IsolationMode, ThinkingLevel } from "./types.js";

/**
 * The model-facing `isolation` parameter.
 *
 * Shape matters more than wording here. As a single-value optional literal,
 * models that fill every optional parameter had only `"worktree"` available to
 * fill it with, and kept spawning worktrees across consecutive turns while their
 * own reasoning said to omit the field. Every other optional parameter has an
 * inert filler; this one did not. `"off"` is listed first and described as the
 * default so the harmless value is the obvious one to reach for.
 *
 * The wording opens like Claude Code's own `isolation` parameter ("Isolation
 * mode."), with one description on the union rather than per-value ones. It
 * names the default, then what a worktree is: the copy lacks uncommitted
 * changes (the specific trap of a fresh copy), is removed at the end, and its
 * changes land on a branch the result names. Deliberately
 * absent is any "only use a worktree when…" restriction: the tool states the
 * capability and stops, and a second legal value is what lets a model decline
 * one, not being told to.
 */
const isolationParamShape = {
  isolation: Type.Optional(
    Type.Union([Type.Literal("off"), Type.Literal("worktree")], {
      description:
        'Isolation mode. Default "off". "worktree" runs the agent in a temporary git worktree for parallel edits: a copy of the repo without uncommitted changes, removed at the end, its changes committed to a branch named in the result.',
    }),
  ),
};

/**
 * Build the `isolation` parameter for a tool schema, or nothing when the
 * project disabled worktrees (`worktreeIsolation: false`).
 *
 * Dropping the field beats accepting it and quietly downgrading. The setting is
 * for a project whose model passes `"worktree"` on *every* call, so a
 * per-result "isolation was disabled" note would be noise on every result and
 * would keep raising the salience of a capability that isn't there. With no
 * field there is nothing to pass, nothing to drop, and nothing to explain — the
 * same trade `scheduleParam` makes for disabled scheduling, at zero LLM-context
 * cost. The resolver gate and the `agent-manager` check still cover the paths a
 * schema can't reach: agent files, the scheduler, and cross-extension RPC.
 *
 * Like `scheduleParam`, this is read once at tool registration — flipping the
 * setting needs a new pi session for the schema to change.
 */
export function isolationParam(enabled: boolean): Partial<typeof isolationParamShape> {
  return enabled ? isolationParamShape : {};
}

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
