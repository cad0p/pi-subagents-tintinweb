/**
 * profile-state.ts — what a session run as an agent profile is on: the rules of the label, of ctrl+space and of
 * ctrl+p, for the CLI (src/profile.ts) and for a host that has no pi session.
 */

/** The profile pi's settings describe, not an agent file. */
export const DEFAULT_PROFILE = "default";
/** The label once the session's model or thinking left what its profile allows. */
export const CUSTOM_PROFILE = "(custom)";

/** What a label compares against. `model: null` is a pinned model that no longer resolves: nothing equals it. */
export interface ProfilePins<M, L extends string = string> {
  model?: M | null;
  thinking?: L;
  /**
   * The profile owns the session's scope (`scoped_models: false` or a list, and always `default`),
   * so a model reached through it is inside the profile. False when the profile leaves the scope
   * alone: the live scope is then someone else's, and cycling onto it leaves the profile.
   */
  scope?: boolean;
}

/** The state a comparison reads: the session's current model, level and scope. */
export interface ProfileState<M, L extends string = string> {
  model: M | undefined;
  thinking: L;
  scope: readonly { model: M; thinkingLevel?: L }[];
}

/** How a host tells its models apart, and the level a model really runs at when one is asked of it. */
export interface ProfileModels<M, L extends string = string> {
  same(a: M, b: M | undefined): boolean;
  clamp(model: M, level: L): L;
}

/**
 * Whether `state` is inside what the pins allow: the pinned model at the pinned level (each clamped
 * as pi clamps), or — only when the profile owns the scope — any entry of the session's scope, at
 * its `:thinking` suffix when it has one, at any level when it does not. A field the profile does
 * not pin does not constrain.
 */
export function withinProfile<M, L extends string>(pins: ProfilePins<M, L>, state: ProfileState<M, L>, models: ProfileModels<M, L>): boolean {
  const { model, thinking, scope } = state;
  const modelOk = pins.model === undefined || (pins.model !== null && models.same(pins.model, model));
  const thinkingOk = !pins.thinking || !model || models.clamp(model, pins.thinking) === thinking;
  if (modelOk && thinkingOk) return true;
  if (!model || !pins.scope) return false;
  return scope.some((entry) => models.same(entry.model, model)
    && (!entry.thinkingLevel || models.clamp(model, entry.thinkingLevel) === thinking));
}

/** The profile after `current` in `order`, wrapping; a name no longer in the order restarts at the first. */
export function nextProfile(order: readonly string[], current: string): string | undefined {
  if (order.length === 0) return undefined;
  const index = order.indexOf(current);
  return order[(index + 1) % order.length];
}

/**
 * Where ctrl+p goes in a list of `length` models from `current` (-1: not in it), or undefined when there is nothing to
 * switch to. pi's own `getNextCycleIndex` (core/agent-session.js), which it does not export.
 */
export function nextModelIndex(current: number, length: number, direction: "forward" | "backward"): number | undefined {
  if (length === 0) return undefined;
  if (current === -1) return direction === "forward" ? 0 : length - 1;
  if (length === 1) return undefined;
  return direction === "forward" ? (current + 1) % length : (current - 1 + length) % length;
}
