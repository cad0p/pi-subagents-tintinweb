/**
 * nesting.ts — whether a helper may start another agent, for a host that keeps depth and allowed types itself.
 */
import { describe, expect, it } from "vitest";
import { type AgentConfig, depthRefusal, nestedMaxDepth, nestedTypes, resolveNestedTypeIn } from "../src/shared/index.js";

const registry = new Map(["worker", "reader", "off"].map((name) => [name, { name, enabled: name !== "off" } as AgentConfig]));

describe("nesting", () => {
  it("needs the caller's own file to allow it, and never lets a fork start a fork", () => {
    const at = { depth: 1, maxSubagentDepth: 3 };
    expect(nestedTypes(at, "worker")).toMatchObject({ refusal: expect.stringContaining("did not set `allowed_subagents`") });
    expect(nestedTypes({ ...at, allowedSubagents: ["worker"] }, "worker")).toEqual({ allowed: ["worker"] });
    expect(nestedTypes({ ...at, allowedSubagents: "all", fork: true }, "Fork")).toMatchObject({
      refusal: expect.stringContaining("A fork cannot start a fork"),
    });
    expect(nestedTypes({ ...at, allowedSubagents: "all", fork: true }, "worker")).toEqual({ allowed: "all" });
  });

  it("stops at the limit, which a file may only tighten", () => {
    expect(depthRefusal({ depth: 1, maxSubagentDepth: 2 })).toBeUndefined();
    expect(depthRefusal({ depth: 2, maxSubagentDepth: 2 })).toContain("(depth=2, max=2)");
    expect([nestedMaxDepth(2, undefined), nestedMaxDepth(2, 1), nestedMaxDepth(2, 5)]).toEqual([2, 1, 2]);
  });

  it("refuses an unknown, disabled or not allowed type instead of falling back", () => {
    expect(resolveNestedTypeIn(registry, "READER", "all")).toEqual({ type: "reader" });
    expect(resolveNestedTypeIn(registry, "nobody", ["worker"])).toEqual({
      refusal: 'Unknown or disabled nested agent type: "nobody". Available: worker.',
    });
    expect(resolveNestedTypeIn(registry, "off", "all")).toMatchObject({ refusal: expect.stringContaining("Available: worker, reader.") });
    expect(resolveNestedTypeIn(registry, "reader", ["Worker"])).toEqual({
      refusal: 'Nested agent type "reader" is not allowed for this parent. Allowed: worker.',
    });
  });
});
