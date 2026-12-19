/**
 * fork-refusal.test.ts — the fork gate (#304 AC6, #366).
 *
 * The predicate is pure, so every reason is pinned byte for byte, alone and
 * combined. A fork is allowed unless the spawn's own shape would make it
 * something other than the caller: a fork always takes the caller's model,
 * tools and prompt.
 */

import { describe, expect, it } from "vitest";
import { type ForkPreflightSubject, forkPreflight } from "../src/agent-runner.js";
import { type ForkSettings, type ForkSpawnRequest, forkPrefixMismatch, forkSpawnRefusal } from "../src/fork.js";

const CWD = "/work/project";

function request(overrides: Partial<ForkSpawnRequest> = {}): ForkSpawnRequest {
  return {
    childDepth: 1,
    maxSubagentDepth: 2,
    isolation: undefined,
    cwd: undefined,
    parentCwd: CWD,
    ...overrides,
  };
}

describe("forkSpawnRefusal", () => {
  it("allows a fork whose spawn shape is the caller's", () => {
    expect(forkSpawnRefusal(request())).toBeUndefined();
    // A cwd equal to the parent's is the same directory.
    expect(forkSpawnRefusal(request({ cwd: "/work/project/..//project" }))).toBeUndefined();
    // Any isolation but worktree leaves the fork where the caller is.
    expect(forkSpawnRefusal(request({ isolation: "off" }))).toBeUndefined();
    expect(forkSpawnRefusal(request({ isolation: "off", cwd: CWD }))).toBeUndefined();
  });

  it("refuses a leaf, and says which depth and cap", () => {
    expect(forkSpawnRefusal(request({ childDepth: 2, maxSubagentDepth: 2 }))).toBe(
      "Cannot start a fork: the fork would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop. Start another agent type instead.",
    );
    expect(forkSpawnRefusal(request({ childDepth: 3, maxSubagentDepth: 3 }))).toContain("(depth 3 of 3)");
  });

  it("refuses a worktree or a different cwd", () => {
    expect(forkSpawnRefusal(request({ isolation: "worktree" }))).toBe(
      "Cannot start a fork: the fork would run in a worktree, so its working directory and system prompt would differ. Start another agent type instead.",
    );
    expect(forkSpawnRefusal(request({ isolation: "off", cwd: "/elsewhere" }))).toBe(
      'Cannot start a fork: the fork would run at a different working directory ("/elsewhere"), so its prompt would differ. Start another agent type instead.',
    );
  });

  it("names every applicable reason, in one text, in a fixed order", () => {
    const text = forkSpawnRefusal(request({ childDepth: 2, isolation: "worktree", cwd: "/elsewhere" }));
    expect(text).toBe(
      "Cannot start a fork: the fork would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop; " +
        "the fork would run in a worktree, so its working directory and system prompt would differ. " +
        "Start another agent type instead.",
    );
  });
});

describe("forkPrefixMismatch", () => {
  const tools = ["read", "bash", "edit"];

  it("finds no difference when the child rebuilds the prompt it copied and declares the same tools", () => {
    expect(forkPrefixMismatch({ replayPrompt: "P", replaySections: { preamble: "P" }, rebuiltPrompt: "P", tools, expectedTools: tools })).toEqual({});
  });

  it("names the section the rebuilt prompt lost", () => {
    const mismatch = forkPrefixMismatch({
      replayPrompt: "P\n\nCTX",
      replaySections: { preamble: "P", project_context: "CTX" },
      rebuiltPrompt: "P",
      tools,
      expectedTools: tools,
    });
    expect(mismatch.system).toContain("section: project_context");
    expect(mismatch.tools).toBeUndefined();
  });

  it("names the tools the child would miss, gain, or reorder", () => {
    expect(forkPrefixMismatch({ replayPrompt: "P", replaySections: undefined, rebuiltPrompt: "P", tools: ["read"], expectedTools: tools }).tools)
      .toContain("would not carry your tools (bash, edit)");
    expect(forkPrefixMismatch({ replayPrompt: "P", replaySections: undefined, rebuiltPrompt: "P", tools: [...tools, "web"], expectedTools: tools }).tools)
      .toContain("would carry tools you do not have (web)");
    expect(forkPrefixMismatch({ replayPrompt: "P", replaySections: undefined, rebuiltPrompt: "P", tools: ["bash", "read", "edit"], expectedTools: tools }).tools)
      .toContain("in a different order (bash, read, edit)");
  });
});

describe("forkPreflight", () => {
  // A timestamp is what makes pi's replay see a system message at all: one without it and without
  // tool declarations reads as no head (transcript.js getCurrentSystemMessage).
  const system = (sections: Record<string, string | null>) => ({ role: "system", content: "", sections, timestamp: 0 });
  const task = { role: "user", content: "task" };

  function subject(overrides: Partial<ForkPreflightSubject> = {}): ForkPreflightSubject {
    return {
      messages: [system({ preamble: "P" }), task],
      systemPrompt: "P",
      getActiveToolNames: () => ["read", "bash"],
      ...overrides,
    };
  }

  const fork: ForkSettings = { noSkills: true, noContextFiles: true, tools: ["read", "bash"] };

  it("allows a fork that rebuilds the prompt it copied", () => {
    expect(forkPreflight(subject(), fork)).toEqual({});
    // A parent that patched its own prompt is the same case: the rebuild produces the patched text,
    // so the replay and the rebuild are equal and pi appends no patch.
    expect(forkPreflight(subject({ messages: [system({ preamble: "P", tools: "T" }), task], systemPrompt: "P\n\nT" }), fork)).toEqual({});
  });

  it("refuses a prompt mismatch on a model that would rewrite the copied head", () => {
    const dropped = subject({ messages: [system({ preamble: "P", project_context: "CTX" }), task], systemPrompt: "P" });
    const result = forkPreflight(dropped, fork);
    expect(result.refusal).toMatch(/^Cannot start a fork: the child.s system prompt would differ from yours/);
    expect(result.refusal).toContain("section: project_context");
    expect(result.refusal?.endsWith("Start another agent type instead.")).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  it("warns instead where the model keeps mid-conversation system messages", () => {
    const dropped = subject({
      messages: [system({ preamble: "P", project_context: "CTX" }), task],
      systemPrompt: "P",
      model: { compat: { supportsMidConvoSystemMessages: true } },
    });
    const result = forkPreflight(dropped, fork);
    expect(result.refusal).toBeUndefined();
    expect(result.warning).toContain("the copied prefix stays byte-identical");
  });

  it("refuses a tool difference whatever the model", () => {
    const result = forkPreflight(subject({ getActiveToolNames: () => ["bash", "read"] }), fork);
    expect(result.refusal).toContain("in a different order");
    expect(result.warning).toBeUndefined();
  });

  // #267 §5/Q5: a pinned fork runs on its own model and pays the cache miss knowingly. A provider
  // keys its cache per model, so a prompt or tool difference on another model would protect nothing
  // and must not refuse the spawn.
  it("skips both checks on another model, and keeps them on the same one", () => {
    // The proof's pair: the parent on Anthropic, the pinned fork on another provider.
    const parentModel = { provider: "anthropic", modelId: "claude-haiku-5-5" };
    const pin = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
    // A dropped section and a reordered tool block are no reason to refuse the pin.
    const pinned = subject({
      messages: [system({ preamble: "P", rules: "R" }), task],
      systemPrompt: "P",
      getActiveToolNames: () => ["bash", "read"],
      model: pin,
    });
    expect(forkPreflight(pinned, fork, { parentModel, pinned: true })).toEqual({});

    // An UNPINNED fork that landed on another model anyway — pi could not restore the copy's, no auth
    // for its provider — forks too, but says so: nothing else tells its owner the prefix is cold (#331 F8).
    const fellBack = forkPreflight(pinned, fork, { parentModel });
    expect(fellBack.refusal).toBeUndefined();
    expect(fellBack.warning).toContain("the child runs opencode-go/deepseek-v4.1-flash, not anthropic/claude-haiku-5-5");
    expect(fellBack.warning).toContain("cannot reuse that prefix's cache");

    // The child on the parent's model again: the same differences refuse.
    const sameModel = subject({
      messages: [system({ preamble: "P", rules: "R" }), task],
      systemPrompt: "P",
      model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
    });
    // A model without mid-conversation system messages rewrites the head with the patch: refused.
    expect(forkPreflight(sameModel, fork, { parentModel: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" } }).refusal)
      .toContain("the child's system prompt would differ from yours (section: rules)");
    // A tool difference is refused too on the same model, whatever the prompt.
    expect(forkPreflight(pinned, fork, { parentModel: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" }, pinned: true }).refusal)
      .toContain("in a different order");
    // An unknown parent model (a fork with no copied file, an older branch) keeps today's checks.
    expect(forkPreflight(sameModel, fork).refusal).toContain("section: rules");
  });
});
