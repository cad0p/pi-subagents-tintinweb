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
import { type ForkSettings, forkToolMismatch } from "../src/fork.js";
import { type ForkSpawnRequest, forkSpawnRefusal, NOTHING_TO_FORK } from "../src/shared/index.js";

function request(overrides: Partial<ForkSpawnRequest> = {}): ForkSpawnRequest {
  return {
    childDepth: 1,
    maxSubagentDepth: 2,
    isolation: undefined,
    ...overrides,
  };
}

describe("forkSpawnRefusal", () => {
  it("allows a fork whose spawn shape is the caller's", () => {
    expect(forkSpawnRefusal(request())).toBeUndefined();
    // Any isolation but worktree leaves the fork where the caller is.
    expect(forkSpawnRefusal(request({ isolation: "off" }))).toBeUndefined();
  });

  it("refuses a leaf, and says which depth and cap", () => {
    expect(forkSpawnRefusal(request({ childDepth: 2, maxSubagentDepth: 2 }))).toBe(
      "Cannot start a fork: the fork would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop. Start another agent type instead.",
    );
    expect(forkSpawnRefusal(request({ childDepth: 3, maxSubagentDepth: 3 }))).toContain("(depth 3 of 3)");
  });

  // A fork with any `cwd` is refused earlier, by normalizeSpawnCwd (#360).
  it("refuses a worktree", () => {
    expect(forkSpawnRefusal(request({ isolation: "worktree" }))).toBe(
      "Cannot start a fork: the fork would run in a worktree, so its working directory and system prompt would differ. Start another agent type instead.",
    );
  });

  it("names every applicable reason, in one text, in a fixed order", () => {
    const text = forkSpawnRefusal(request({ childDepth: 2, isolation: "worktree" }));
    expect(text).toBe(
      "Cannot start a fork: the fork would be at the nesting depth cap (depth 2 of 2), so it would not carry Agent or TaskStop; " +
        "the fork would run in a worktree, so its working directory and system prompt would differ. " +
        "Start another agent type instead.",
    );
  });
});

it("says so when the call is the caller's first message", () => {
  expect(NOTHING_TO_FORK).toBe(
    "Cannot start a fork: your session has no message to fork from, only the call being made now. Start another agent type instead.",
  );
});

describe("forkToolMismatch", () => {
  const tools = ["read", "bash", "edit"];

  it("finds no difference when the child declares the same tools in the same order", () => {
    expect(forkToolMismatch(tools, tools)).toBeUndefined();
  });

  it("names the tools the child would miss, gain, or reorder", () => {
    expect(forkToolMismatch(["read"], tools)).toBe(
      "the child would not carry your tools (bash, edit), so its tool block would differ from yours",
    );
    expect(forkToolMismatch([...tools, "web"], tools)).toBe(
      "the child would carry tools you do not have (web), so its tool block would differ from yours",
    );
    expect(forkToolMismatch(["bash", "read", "edit"], tools)).toBe(
      "the child would declare your tools in a different order (bash, read, edit), so its tool block would differ from yours",
    );
  });
});

describe("forkPreflight", () => {
  function subject(overrides: Partial<ForkPreflightSubject> = {}): ForkPreflightSubject {
    return {
      getActiveToolNames: () => ["read", "bash"],
      ...overrides,
    };
  }

  const fork: ForkSettings = { noSkills: true, noContextFiles: true, tools: ["read", "bash"] };

  it("allows a fork that declares the parent's tools", () => {
    expect(forkPreflight(subject(), fork)).toEqual({});
  });

  // #372: the pre-flight ran before the child's before_agent_start handlers, so an extension that edits the prompt
  // there (a classification guideline rewriting a section) read as a difference pi never sent. A real one shows as a
  // cache miss on the child's first request instead.
  it("neither refuses nor warns on a system prompt that differs from the copied one", () => {
    // A session shaped as pi's: the copy's replay carries a section the rebuilt prompt lacks.
    const session = {
      ...subject({ model: { provider: "opencode-go", id: "deepseek-v4.1-flash" } }),
      messages: [{ role: "system", content: "", sections: { preamble: "P", rules: "R" }, timestamp: 0 }, { role: "user", content: "task" }],
      systemPrompt: "P",
    };
    expect(forkPreflight(session, fork, { parentModel: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" } })).toEqual({});
    expect(forkPreflight(session, fork)).toEqual({});
  });

  it("refuses a tool difference whatever the model", () => {
    const result = forkPreflight(subject({ getActiveToolNames: () => ["bash", "read"] }), fork);
    expect(result.refusal).toBe(
      "Cannot start a fork: the child would declare your tools in a different order (bash, read), so its tool block would differ from yours. Start another agent type instead.",
    );
    expect(result.warning).toBeUndefined();
  });

  // #267 §5/Q5: a pinned fork runs on its own model and pays the cache miss knowingly. A provider
  // keys its cache per model, so a tool difference on another model would protect nothing and must
  // not refuse the spawn.
  it("skips the tool check on another model, and keeps it on the same one", () => {
    // The proof's pair: the parent on Anthropic, the pinned fork on another provider.
    const parentModel = { provider: "anthropic", modelId: "claude-haiku-5-5" };
    const pin = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
    // A reordered tool block is no reason to refuse the pin.
    const pinned = subject({ getActiveToolNames: () => ["bash", "read"], model: pin });
    expect(forkPreflight(pinned, fork, { parentModel, pinned: true })).toEqual({});

    // An UNPINNED fork that landed on another model anyway — pi could not restore the copy's, no auth
    // for its provider — forks too, but says so: nothing else tells its owner the prefix is cold (#331 F8).
    const fellBack = forkPreflight(pinned, fork, { parentModel });
    expect(fellBack.refusal).toBeUndefined();
    expect(fellBack.warning).toContain("the child runs opencode-go/deepseek-v4.1-flash, not anthropic/claude-haiku-5-5");
    expect(fellBack.warning).toContain("cannot reuse that prefix's cache");

    // The child on the parent's model again: the same difference refuses.
    expect(forkPreflight(pinned, fork, { parentModel: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" }, pinned: true }).refusal)
      .toContain("in a different order");
    // An unknown parent model (a fork with no copied file, an older branch) keeps the check.
    expect(forkPreflight(pinned, fork).refusal).toContain("in a different order");
  });
});
