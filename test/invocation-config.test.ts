import { describe, expect, it } from "vitest";
import { INHERIT_CONTEXT_REMOVED, ISOLATED_REMOVED, removedParamError, resolveAgentInvocationConfig } from "../src/invocation-config.js";
import type { AgentConfig } from "../src/types.js";

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "Explore",
    description: "Explore",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    systemPrompt: "Test agent",
    promptMode: "replace",
    ...overrides,
  };
}

// TypeBox accepts unknown properties and the RPC forwards options verbatim, so
// the removed flags have to be refused by value, not by schema.
describe("removedParamError", () => {
  it("refuses the removed isolated flag with the migration recipe", () => {
    for (const isolated of [true, false]) {
      expect(removedParamError({ isolated })).toBe(ISOLATED_REMOVED);
    }
    expect(ISOLATED_REMOVED).toContain("extensions: false");
    expect(ISOLATED_REMOVED).toContain("skills: false");
    expect(ISOLATED_REMOVED).toContain("scoped_models: false");
    expect(ISOLATED_REMOVED).toContain("allowed_subagents");
  });

  // #366: the parameter became a type. Ignoring it would start a fresh agent the
  // caller believes carries this conversation.
  it("refuses the removed inherit_context flag with the fork migration recipe", () => {
    for (const inherit_context of [true, false]) {
      expect(removedParamError({ inherit_context })).toBe(INHERIT_CONTEXT_REMOVED);
    }
    // The RPC's camelCase spelling of the same removed option.
    for (const inheritContext of [true, false, undefined]) {
      expect(removedParamError({ inheritContext })).toBe(INHERIT_CONTEXT_REMOVED);
    }
    expect(INHERIT_CONTEXT_REMOVED).toContain('subagent_type: "fork"');
  });

  it("names the isolated flag first when both removed flags are present", () => {
    expect(removedParamError({ inherit_context: true, isolated: true })).toBe(ISOLATED_REMOVED);
  });

  it("leaves every other call alone", () => {
    expect(removedParamError({ subagent_type: "general-purpose" })).toBeUndefined();
    expect(removedParamError({ subagent_type: "fork" })).toBeUndefined();
    expect(removedParamError({})).toBeUndefined();
    expect(removedParamError(undefined)).toBeUndefined();
    expect(removedParamError(null)).toBeUndefined();
    expect(removedParamError("isolated")).toBeUndefined();
  });
});

describe("resolveAgentInvocationConfig", () => {
  it("prefers agent config over tool-call params for locked fields", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        model: "provider/config-model",
        thinking: "high",
        maxTurns: 42,
        isolation: "worktree",
      }),
      {
        max_turns: 1,
        isolation: "worktree",
      },
    );

    expect(resolved.modelInput).toBe("provider/config-model");
    expect(resolved.thinking).toBe("high");
    expect(resolved.maxTurns).toBe(42);
    expect(resolved.isolation).toBe("worktree");
  });

  it("uses tool-call params when no agent config is available", () => {
    const resolved = resolveAgentInvocationConfig(undefined, {
      max_turns: 3,
      isolation: "worktree",
    });

    expect(resolved.modelInput).toBeUndefined();
    expect(resolved.thinking).toBeUndefined();
    expect(resolved.maxTurns).toBe(3);
    expect(resolved.isolation).toBe("worktree");
  });

  // #366: the fork is a type, not a config default — the resolver carries no
  // inheritContext field for a spawn to read.
  it("carries no fork flag: the spawn's type decides", () => {
    const resolved = resolveAgentInvocationConfig(makeConfig(), {});
    expect("inheritContext" in resolved).toBe(false);
  });

  // "off" exists so a model that cannot bring itself to omit an optional field
  // has a legal way to say no (#231). It is an input spelling only — the
  // resolver collapses it to undefined so no consumer downstream grows a branch.
  it('collapses a param isolation of "off" to undefined', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: undefined }), { isolation: "off" });
    expect(resolved.isolation).toBeUndefined();
  });

  // Agent config outranks tool-call params, so "off" in frontmatter is the only
  // way to veto a caller's worktree — before #231 no value could do this.
  it('lets a config isolation of "off" veto a param "worktree"', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: "off" }), { isolation: "worktree" });
    expect(resolved.isolation).toBeUndefined();
  });

  it('still honours a param "worktree" when the config leaves isolation unset', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: undefined }), { isolation: "worktree" });
    expect(resolved.isolation).toBe("worktree");
  });

  it("drops worktree isolation when the project disallows it", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({ isolation: "worktree" }),
      { isolation: "worktree" },
      { worktreeAllowed: false },
    );
    expect(resolved.isolation).toBeUndefined();
  });

  it("keeps worktree isolation when the project allows it", () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: "worktree" }), {}, { worktreeAllowed: true });
    expect(resolved.isolation).toBe("worktree");
  });
});
