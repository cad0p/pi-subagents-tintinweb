import { Type } from "@sinclair/typebox";
import { AGENT_FIELD_TEXT } from "./shared/agent-tool.js";

export { INHERIT_CONTEXT_REMOVED, ISOLATED_REMOVED, removedParamError, resolveAgentInvocationConfig } from "./shared/invocation-config.js";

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
      description: AGENT_FIELD_TEXT.isolation,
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
