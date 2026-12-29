/** turn-limit.ts — when an agent is told to wrap up, when it is stopped, and that one that has answered is neither. */
import { describe, expect, it } from "vitest";
import { afterTurn, turnLimitOf } from "../src/shared/index.js";

describe("turnLimitOf", () => {
  it("takes the agent's own limit, else the person's default, and adds the grace turns", () => {
    expect(turnLimitOf(3, { defaultMaxTurns: 9, graceTurns: 2 })).toEqual({ wrapUpAt: 3, stopAt: 5 });
    expect(turnLimitOf(undefined, { defaultMaxTurns: 9 })).toEqual({ wrapUpAt: 9, stopAt: 14 });
  });

  it("has none for 0 and for nothing set", () => {
    expect(turnLimitOf(0, { defaultMaxTurns: 9 })).toBeUndefined();
    expect(turnLimitOf(undefined, {})).toBeUndefined();
    expect(turnLimitOf(undefined, { defaultMaxTurns: 0 })).toBeUndefined();
  });
});

describe("afterTurn", () => {
  const limit = { wrapUpAt: 2, stopAt: 4 };
  const walk = (turns: boolean[]) => {
    let told = false;
    return turns.map((calledTools, index) => {
      const next = afterTurn({ count: index + 1, calledTools, told }, limit);
      told ||= next === "wrap-up";
      return next;
    });
  };

  it("tells an agent that still works at its limit once, and stops it after the grace turns", () => {
    expect(walk([true, true, true, true])).toEqual([undefined, "wrap-up", undefined, "stop"]);
  });

  it("leaves an agent alone whose answer is the turn at the limit, or its last grace turn", () => {
    expect(walk([true, false])).toEqual([undefined, undefined]);
    expect(walk([true, true, true, false])).toEqual([undefined, "wrap-up", undefined, undefined]);
  });

  it("tells one that works on after an answer past its limit", () => {
    expect(walk([true, false, true])).toEqual([undefined, undefined, "wrap-up"]);
  });
});
