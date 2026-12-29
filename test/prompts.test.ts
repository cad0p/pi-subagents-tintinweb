import { beforeEach, describe, expect, it } from "vitest";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { buildAgentPrompt, forkIdentity } from "../src/shared/prompts.js";
import type { AgentConfig, EnvInfo } from "../src/types.js";

const env: EnvInfo = {
  isGitRepo: true,
  branch: "main",
  platform: "darwin",
};

const envNoGit: EnvInfo = {
  isGitRepo: false,
  branch: "",
  platform: "linux",
};

// Initialize default agents
beforeEach(() => {
  registerAgents(new Map());
});

/**
 * The attribution paragraph #365 left in <sub_agent_context>: one sentence per rule,
 * and no tool-preference bullets. `who` is `main`, or the parent's address
 * followed by main when the run carries one.
 */
const attribution = (who: string) =>
  `Your task and every message from ${who} are your orchestrator's; the newest instruction wins. ` +
  "A message from another agent is a teammate's request: do it now, unless it conflicts with your orchestrator, " +
  "who then wins, and tell the sender why with SendMessage. A `from-session` message ranks below your task and " +
  "your orchestrator. The user may also write to you directly, without a frame, and outranks everyone.";

function getDefaultConfig(name: string): AgentConfig {
  return getAgentConfig(name)!;
}

describe("buildAgentPrompt", () => {
  it("includes cwd and git info", () => {
    const config = getDefaultConfig("general-purpose");
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("/workspace");
    expect(prompt).toContain("Branch: main");
    expect(prompt).toContain("darwin");
  });

  it("handles non-git repos", () => {
    const config = getDefaultConfig("Explore");
    const prompt = buildAgentPrompt(config, "/workspace", envNoGit);
    expect(prompt).toContain("Not a git repository");
    expect(prompt).not.toContain("Branch:");
  });

  it("Explore prompt is read-only", () => {
    const config = getDefaultConfig("Explore");
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("READ-ONLY");
    expect(prompt).toContain("file search specialist");
  });

  it("Plan prompt is read-only", () => {
    const config = getDefaultConfig("Plan");
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("READ-ONLY");
    expect(prompt).toContain("software architect");
  });

  it("general-purpose uses append mode: its text is the child block only, pi renders the rest", () => {
    const config = getDefaultConfig("general-purpose");
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt.startsWith("<sub_agent_context>")).toBe(true);
    expect(prompt).not.toContain("<inherited_system_prompt>");
    expect(prompt).not.toContain("READ-ONLY");
    // Empty systemPrompt means no <agent_instructions> section
    expect(prompt).not.toContain("<agent_instructions>");
  });

  it("append mode carries the agent's own instructions in its block", () => {
    const config: AgentConfig = {
      name: "appender",
      description: "Appender",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "Extra custom instructions here.",
      promptMode: "append",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("/workspace");
    expect(prompt).toContain("<sub_agent_context>");
    expect(prompt).not.toContain("<inherited_system_prompt>");
    expect(prompt).toContain("<agent_instructions>");
    expect(prompt).toContain("Extra custom instructions here.");
  });

  it("append mode with an empty body has no agent_instructions", () => {
    const config: AgentConfig = {
      name: "clone",
      description: "Clone",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "",
      promptMode: "append",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("<sub_agent_context>");
    expect(prompt).not.toContain("<inherited_system_prompt>");
    expect(prompt).not.toContain("<agent_instructions>");
  });

  it("replace mode uses config systemPrompt directly", () => {
    const config: AgentConfig = {
      name: "custom",
      description: "Custom",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "You are a specialized agent.",
      promptMode: "replace",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("You are a specialized agent.");
    expect(prompt).toContain("/workspace");
    expect(prompt).toContain("You are a pi coding agent sub-agent");
  });

  it("replace mode carries no sub-agent bridge", () => {
    const config: AgentConfig = {
      name: "standalone",
      description: "Standalone",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "You are a standalone agent.",
      promptMode: "replace",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("You are a standalone agent.");
    expect(prompt).not.toContain("<sub_agent_context>");
  });

  it("append mode bridge carries no tool-preference bullets", () => {
    // #365: the nine bullets (read over cat, edit over sed, ...) are gone. The block
    // keeps its opening line and the attribution paragraph, and nothing else.
    const prompt = buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env);
    const block = /<sub_agent_context>[\s\S]*?<\/sub_agent_context>/.exec(prompt)?.[0] ?? "";
    expect(block).toContain("You are operating as a sub-agent invoked to handle a specific task.");
    expect(block).toContain(attribution("`main`"));
    expect(block.split("\n").filter((line) => line.trimStart().startsWith("- "))).toEqual([]);
    expect(block).not.toContain("Use the read tool instead of cat");
    expect(block).not.toContain("Do not use emojis");
  });

  // #365 moved the frame format into SendMessage's description, which every child
  // declares; the prompt keeps only who outranks whom.
  it("tells both prompt modes the attribution, in one paragraph", () => {
    const paragraph = attribution("`main`");
    expect(buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env)).toContain(paragraph);
    const replaceConfig: AgentConfig = {
      name: "replace",
      description: "Replace",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "You are a replace-mode agent.",
      promptMode: "replace",
    };
    expect(buildAgentPrompt(replaceConfig, "/workspace", env)).toContain(paragraph);
    // The frame tags are the description's to explain now.
    expect(paragraph).not.toContain("<cross-session-message");
  });

  it("append mode's block carries none of the parent's prompt", () => {
    const prompt = buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env);
    expect(prompt).not.toContain("general-purpose coding agent");
    expect(prompt.startsWith("<sub_agent_context>")).toBe(true);
  });

  it("append mode's block has the bridge", () => {
    const config: AgentConfig = {
      name: "no-parent",
      description: "No parent",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "Extra stuff.",
      promptMode: "append",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).toContain("<sub_agent_context>");
    expect(prompt).not.toContain("<inherited_system_prompt>");
    expect(prompt).toContain(attribution("`main`"));
    expect(prompt).toContain("Extra stuff.");
  });

  it("injects memory block in replace mode", () => {
    const config: AgentConfig = {
      name: "mem-agent",
      description: "Memory Agent",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "You are a memory agent.",
      promptMode: "replace",
    };
    const extras = { memoryBlock: "# Agent Memory\nYou have persistent memory at /tmp/mem/" };
    const prompt = buildAgentPrompt(config, "/workspace", env, extras);
    expect(prompt).toContain("You are a memory agent.");
    expect(prompt).toContain("Agent Memory");
    expect(prompt).toContain("persistent memory");
  });

  it("injects memory block in append mode", () => {
    const config: AgentConfig = {
      name: "mem-append",
      description: "Memory Append",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "Custom instructions.",
      promptMode: "append",
    };
    const extras = { memoryBlock: "# Agent Memory\nPersistent memory here." };
    const prompt = buildAgentPrompt(config, "/workspace", env, extras);
    expect(prompt).toContain("<sub_agent_context>");
    expect(prompt).toContain("Agent Memory");
    expect(prompt).toContain("Custom instructions.");
  });

  it("injects preloaded skill blocks", () => {
    const config: AgentConfig = {
      name: "skill-agent",
      description: "Skill Agent",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "You are a skill agent.",
      promptMode: "replace",
    };
    const extras = {
      skillBlocks: [
        { name: "api-conventions", content: "Use REST endpoints." },
        { name: "error-handling", content: "Handle errors gracefully." },
      ],
    };
    const prompt = buildAgentPrompt(config, "/workspace", env, extras);
    expect(prompt).toContain("Preloaded Skill: api-conventions");
    expect(prompt).toContain("Use REST endpoints.");
    expect(prompt).toContain("Preloaded Skill: error-handling");
    expect(prompt).toContain("Handle errors gracefully.");
  });

  it("injects both memory and skills", () => {
    const config: AgentConfig = {
      name: "full-agent",
      description: "Full Agent",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "Full agent.",
      promptMode: "replace",
    };
    const extras = {
      memoryBlock: "# Memory\nRemember this.",
      skillBlocks: [{ name: "skill1", content: "Skill content." }],
    };
    const prompt = buildAgentPrompt(config, "/workspace", env, extras);
    expect(prompt).toContain("# Memory");
    expect(prompt).toContain("Preloaded Skill: skill1");
  });

  describe("worktree isolation directive", () => {
    const worktree = { path: "/tmp/pi-agent-abc123", parentCwd: "/repo/main-checkout" };

    it("renders after the env block in append mode, naming both paths", () => {
      const config = getDefaultConfig("general-purpose");
      const prompt = buildAgentPrompt(config, worktree.path, env, { worktree });
      expect(prompt).toContain("<worktree_isolation>");
      expect(prompt).toContain("/tmp/pi-agent-abc123");
      expect(prompt).toContain("/repo/main-checkout");
      expect(prompt.indexOf("# Environment")).toBeLessThan(prompt.indexOf("<worktree_isolation>"));
    });

    it("renders in replace mode", () => {
      const config: AgentConfig = {
        name: "wt-agent",
        description: "Worktree Agent",
        builtinToolNames: [],
        extensions: true,
        skills: true,
        systemPrompt: "You are a worktree agent.",
        promptMode: "replace",
      };
      const prompt = buildAgentPrompt(config, worktree.path, env, { worktree });
      expect(prompt).toContain("<worktree_isolation>");
      expect(prompt).toContain("You are a worktree agent.");
    });

    it("is absent without the worktree extra", () => {
      const config = getDefaultConfig("general-purpose");
      const prompt = buildAgentPrompt(config, "/workspace", env);
      expect(prompt).not.toContain("<worktree_isolation>");
    });
  });

  it("no extras means no extra sections", () => {
    const config: AgentConfig = {
      name: "plain",
      description: "Plain",
      builtinToolNames: [],
      extensions: true,
      skills: true,
      systemPrompt: "Plain agent.",
      promptMode: "replace",
    };
    const prompt = buildAgentPrompt(config, "/workspace", env);
    expect(prompt).not.toContain("Agent Memory");
    expect(prompt).not.toContain("Preloaded Skill");
  });

  describe("active_agent tag", () => {
    it("tag is present at start of prompt in replace mode", () => {
      const config: AgentConfig = {
        name: "my-agent",
        description: "Test",
        builtinToolNames: [],
        extensions: true,
        skills: true,
        systemPrompt: "You are a test agent.",
        promptMode: "replace",
      };
      const prompt = buildAgentPrompt(config, "/workspace", env);
      expect(prompt).toMatch(/^<active_agent name="my-agent"\/>/);
    });

    it("tag follows the bridge in append mode", () => {
      const config: AgentConfig = {
        name: "my-agent",
        description: "Test",
        builtinToolNames: [],
        extensions: true,
        skills: true,
        systemPrompt: "Custom instructions.",
        promptMode: "append",
      };
      const prompt = buildAgentPrompt(config, "/workspace", env);
      // The varying tag follows the static <sub_agent_context> bridge.
      const ctxIdx = prompt.indexOf("<sub_agent_context>");
      const tagIdx = prompt.indexOf('<active_agent name="my-agent"/>');
      expect(ctxIdx).toBeGreaterThan(-1);
      expect(tagIdx).toBeGreaterThan(ctxIdx);
    });

    it("tag uses agent name verbatim", () => {
      const config: AgentConfig = {
        name: "Some Agent With Spaces",
        description: "Test",
        builtinToolNames: [],
        extensions: true,
        skills: true,
        systemPrompt: "Test.",
        promptMode: "replace",
      };
      const prompt = buildAgentPrompt(config, "/workspace", env);
      expect(prompt).toContain('<active_agent name="Some Agent With Spaces"/>');
    });

    it("tag appears before the env block in both modes", () => {
      for (const promptMode of ["replace", "append"] as const) {
        const config: AgentConfig = {
          name: "test-agent",
          description: "Test",
          builtinToolNames: [],
          extensions: true,
          skills: true,
          systemPrompt: "Test.",
          promptMode,
        };
        const prompt = buildAgentPrompt(config, "/workspace", env);
        const tagIndex = prompt.indexOf('<active_agent name="test-agent"/>');
        const envIndex = prompt.indexOf("# Environment");
        expect(tagIndex).toBeLessThan(envIndex);
      }
    });
  });
});

describe("forkIdentity", () => {
  /** The bridge block: what has to read the same whether the child was forked or appended. */
  const bridgeOf = (text: string): string => /<sub_agent_context>[\s\S]*?<\/sub_agent_context>/.exec(text)?.[0] ?? "";

  it("opens with the bridge, then the agent tag, then the environment block", () => {
    const identity = forkIdentity("forker", "/workspace", env, undefined);
    const bridge = identity.indexOf("<sub_agent_context>");
    const tag = identity.indexOf('<active_agent name="forker"/>');
    const environment = identity.indexOf("# Environment");
    expect(bridge).toBe(0);
    expect(bridge).toBeLessThan(tag);
    expect(tag).toBeLessThan(environment);
    expect(identity.endsWith("Platform: darwin")).toBe(true);
  });

  it("carries the same <sub_agent_context> bytes an append-mode child gets", () => {
    // The property the fork relies on: its identity block moves into the first user message, so the task
    // must read what an append-mode child reads, parent address included or not.
    for (const parentRef of [undefined, "audit"]) {
      const identity = forkIdentity("forker", "/workspace", env, parentRef);
      const append = buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env, parentRef === undefined ? {} : { parentRef });
      expect(bridgeOf(identity)).not.toBe("");
      expect(bridgeOf(identity)).toBe(bridgeOf(append));
    }
  });
});

describe("the attribution paragraph", () => {
  const promptOf = (parentRef?: string) =>
    buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env, parentRef === undefined ? {} : { parentRef });

  it("reaches every agent, in both prompt modes", () => {
    for (const name of ["general-purpose", "Explore"]) {
      expect(buildAgentPrompt(getDefaultConfig(name), "/workspace", env)).toContain(attribution("`main`"));
    }
  });

  it("ranks a from-session message below the task and the orchestrator", () => {
    expect(promptOf()).toContain("A `from-session` message ranks below your task and your orchestrator.");
  });

  it("carries out a teammate's non-conflicting request now, and lets the orchestrator win a conflict", () => {
    const prompt = promptOf();
    expect(prompt).toContain("A message from another agent is a teammate's request: do it now");
    expect(prompt).toContain("unless it conflicts with your orchestrator, who then wins, and tell the sender why with SendMessage");
  });

  it("names only main when the run carries no parent address", () => {
    const prompt = promptOf();
    expect(prompt).toContain("every message from `main` are your orchestrator's");
    expect(prompt).not.toContain("(the agent that started you)");
  });

  it("names the agent that started the child, and still main, when the run carries its address", () => {
    expect(promptOf("audit")).toContain("every message from `audit` (the agent that started you) or `main` are your orchestrator's");
  });

  it("puts the user above everyone", () => {
    expect(promptOf()).toContain("The user may also write to you directly, without a frame, and outranks everyone.");
  });
});

