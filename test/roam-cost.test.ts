import { describe, expect, it } from "vitest";
import type { Cost } from "../roam/contract.ts";
import { costOf, costsBelow } from "../roam/cost.ts";

const cost = (total: number): Cost => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, total });
const costs = (of: Record<string, number>) => new Map(Object.entries(of).map(([id, total]) => [id, cost(total)]));
const totals = (parents: Record<string, string>, of: Record<string, number>) =>
  Object.fromEntries(
    costsBelow(Object.fromEntries(Object.entries(parents).map(([id, parent]) => [id, { parent }])), costs(of)).map(({ conversation, cost }) => [conversation, cost.total]),
  );

describe("what a conversation's agents cost in Pi Roam", () => {
  it("counts every agent once for each conversation above it", () => {
    expect(totals({ alpha: "main", beta: "main", gamma: "alpha", delta: "gamma" }, { alpha: 1, beta: 2, gamma: 4, delta: 8 })).toEqual({ main: 15, alpha: 12, gamma: 8 });
  });

  it("counts an agent whose starter cost nothing yet, and leaves out one without a ledger", () => {
    expect(totals({ alpha: "main", gamma: "alpha" }, { gamma: 4 })).toEqual({ main: 4, alpha: 4 });
  });

  it("ends on rows that name each other", () => {
    expect(totals({ alpha: "beta", beta: "alpha" }, { alpha: 1, beta: 2 })).toEqual({ alpha: 2, beta: 1 });
  });

  it("adds a ledger's models and tools, and takes a missing one as nothing", () => {
    expect(costOf({ models: { a: { cost: cost(1) }, b: { cost: cost(2) } }, tools: { search: { cost: cost(4) } } })).toEqual(cost(7));
    expect(costOf(undefined).total).toBe(0);
  });
});
