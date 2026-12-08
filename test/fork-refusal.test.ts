/**
 * fork-refusal.test.ts — the `inherit_context` gate (#304 AC6).
 *
 * The predicate is pure, so every reason is pinned byte for byte, alone and
 * combined. A fork is allowed only when the child would get the parent's tools
 * and prompt.
 */

import { describe, expect, it } from "vitest";
import { inheritContextRefusal, type InheritContextRequest } from "../src/fork.js";
import type { AgentConfig } from "../src/types.js";

const CWD = "/work/project";

/** A general-purpose-shaped config: no `tools:`, no own prompt. */
function config(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "general-purpose",
    description: "General-purpose agent",
    extensions: true,
    skills: true,
    systemPrompt: "",
    promptMode: "append",
    ...overrides,
  };
}

function request(overrides: Partial<InheritContextRequest> = {}): InheritContextRequest {
  return {
    type: "general-purpose",
    agentConfig: config(),
    childDepth: 1,
    maxSubagentDepth: 2,
    isolation: undefined,
    cwd: undefined,
    parentCwd: CWD,
    ...overrides,
  };
}

describe("inheritContextRefusal", () => {
  it("allows a child that would get the parent's tools and prompt", () => {
    expect(inheritContextRefusal(request())).toBeUndefined();
    // The opt-in is not a reason: a fork's tool set is the parent's (#304 Q1).
    expect(inheritContextRefusal(request({ agentConfig: config({ allowedSubagents: "all" }) }))).toBeUndefined();
    // `skills: false` only stops the loader re-loading; the prompt text still matches.
    expect(inheritContextRefusal(request({ agentConfig: config({ skills: false }) }))).toBeUndefined();
    // A cwd equal to the parent's is the same directory.
    expect(inheritContextRefusal(request({ cwd: "/work/project/..//project" }))).toBeUndefined();
    // An unknown type has no config to differ with.
    expect(inheritContextRefusal(request({ type: "gone", agentConfig: undefined }))).toBeUndefined();
  });

  it("refuses a leaf, and says which depth and cap", () => {
    expect(inheritContextRefusal(request({ childDepth: 2, maxSubagentDepth: 2 }))).toBe(
      "Cannot use inherit_context: the child would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop. Start it without inherit_context, or spawn a child with your tools and prompt.",
    );
    // The agent's own cap tightens the inherited one.
    expect(inheritContextRefusal(request({ agentConfig: config({ maxSubagentDepth: 1 }) }))).toContain("(depth 1 of 1)");
  });

  it("refuses a declared tool set and names the knobs", () => {
    expect(inheritContextRefusal(request({ agentConfig: config({ builtinToolNames: ["read"] }) }))).toBe(
      'Cannot use inherit_context: agent "general-purpose" declares its own tool set (tools:), so its tools would differ from yours. Start it without inherit_context, or spawn a child with your tools and prompt.',
    );
    const all = inheritContextRefusal(request({
      agentConfig: config({ builtinToolNames: ["read"], extSelectors: ["ext:foo"], disallowedTools: ["bash"], extensions: false, excludeExtensions: ["x"] }),
    }));
    expect(all).toContain("(tools:, tools: ext:, disallowed_tools:, extensions:, exclude_extensions:)");
  });

  it("refuses an own prompt and names the knobs", () => {
    expect(inheritContextRefusal(request({ agentConfig: config({ promptMode: "replace" }) }))).toBe(
      'Cannot use inherit_context: agent "general-purpose" has its own system prompt (prompt_mode: replace), so its prompt would differ from yours. Start it without inherit_context, or spawn a child with your tools and prompt.',
    );
    const all = inheritContextRefusal(request({
      agentConfig: config({ promptMode: "replace", systemPrompt: "body", memory: "project", skills: ["a"] }),
    }));
    expect(all).toContain("(prompt_mode: replace, systemPrompt, memory, skills:)");
  });

  it("refuses a worktree or a different cwd", () => {
    expect(inheritContextRefusal(request({ isolation: "worktree" }))).toBe(
      "Cannot use inherit_context: the child would run in a worktree, so its working directory and system prompt would differ. Start it without inherit_context, or spawn a child with your tools and prompt.",
    );
    expect(inheritContextRefusal(request({ isolation: "off", cwd: "/elsewhere" }))).toBe(
      'Cannot use inherit_context: the child would run at a different working directory ("/elsewhere"), so its prompt would differ. Start it without inherit_context, or spawn a child with your tools and prompt.',
    );
  });

  it("names every applicable reason, in one text, in a fixed order", () => {
    const text = inheritContextRefusal(request({
      type: "Explore",
      agentConfig: config({ name: "Explore", builtinToolNames: ["read"], systemPrompt: "body" }),
      childDepth: 2,
    }));
    expect(text).toBe(
      'Cannot use inherit_context: the child would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop; ' +
        'agent "Explore" declares its own tool set (tools:), so its tools would differ from yours; ' +
        'agent "Explore" has its own system prompt (systemPrompt), so its prompt would differ from yours. ' +
        "Start it without inherit_context, or spawn a child with your tools and prompt.",
    );
  });
});
