/**
 * turn-limit.ts — how a turn limit ends an agent, the one rule of every host. At the limit it is told to wrap up, and
 * only `graceTurns` later is it stopped. An agent that has answered is done: it is neither told nor stopped.
 *
 * The CLI counts pi's turns (`src/agent-runner.ts`), a durable host its tool rounds (`src/durable/turn-limit.ts`).
 */

import { DEFAULT_SETTINGS, type SubagentsSettings } from "./settings.js";

/** What an agent is told when it reaches its limit. */
export const WRAP_UP_TEXT = "You have reached your turn limit. Wrap up immediately — provide your final answer now.";

/** The turn after which an agent is told to wrap up, and the one after which it is stopped. */
export type TurnLimit = { wrapUpAt: number; stopAt: number };

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** `maxTurns` is the agent file's or the call's; without one the person's `defaultMaxTurns` counts. undefined: no limit. */
export function turnLimitOf(
  maxTurns: number | undefined,
  settings: Pick<SubagentsSettings, "defaultMaxTurns" | "graceTurns">,
): TurnLimit | undefined {
  const limit = normalizeMaxTurns(maxTurns ?? settings.defaultMaxTurns);
  if (limit === undefined) return undefined;
  const wrapUpAt = Math.floor(limit);
  return { wrapUpAt, stopAt: wrapUpAt + Math.max(1, settings.graceTurns ?? DEFAULT_SETTINGS.graceTurns) };
}

/** What happens to an agent whose turn number `count` has ended. `calledTools`: that turn wasn't its answer. */
export function afterTurn(
  turn: { count: number; calledTools: boolean; told: boolean },
  limit: TurnLimit,
): "wrap-up" | "stop" | undefined {
  if (!turn.calledTools) return undefined;
  if (!turn.told) return turn.count >= limit.wrapUpAt ? "wrap-up" : undefined;
  return turn.count >= limit.stopAt ? "stop" : undefined;
}
