/**
 * fork-agent-file.test.ts — the inherit_context gate against agents loaded from FILES (#267).
 *
 * The visual proof found the gate refusing every file-defined agent: `parseToolsField` materialises
 * the full built-in tool list for an omitted `tools:`, and the gate read that list as a declaration
 * of a restricted set. `tools: "*"` was refused the same way, and an omitted `prompt_mode` parsed to
 * `replace`, which the gate read as an own prompt even with no body.
 *
 * These rows write real agent files, load them with `loadCustomAgents`, and run the gate the Agent
 * tool runs (`AgentManager.spawn`, which is handed the same resolved config) — omitted `tools:` and
 * `tools: "*"` fork, an explicit restricted list is refused.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { type InheritContextRequest, inheritContextRefusal } from "../src/fork.js";
import type { AgentConfig } from "../src/types.js";

const mockPi = {} as never;
/** A live parent context: the manager snapshots its values in spawn(). */
const mockCtx = {
  cwd: "/tmp",
  sessionManager: {
    getSessionId: () => "parent-session",
    getSessionFile: () => undefined,
    getSessionDir: () => "/sessions",
    getLeafId: () => null,
    getBranch: () => [],
    getEntries: () => [],
    buildSessionProjection: () => ({ entries: [], messages: [] }),
  },
  getSystemPrompt: () => "parent prompt",
  isProjectTrusted: () => true,
  modelRegistry: { find: () => undefined, getAvailable: () => [] },
  ui: { theme: undefined },
} as never;

describe("inherit_context with an agent loaded from a file (#267)", () => {
  let tmp: string;
  let prevAgentDir: string | undefined;
  let manager: AgentManager | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "fork-agent-file-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    // Hermetic: no global agents, so only the files below are in the registry.
    process.env.PI_CODING_AGENT_DIR = join(tmp, "agent");
  });

  afterEach(() => {
    manager?.dispose();
    manager = undefined;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    registerAgents(new Map());
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Write one agent file, the way a user would: only what the row is about. */
  function writeAgent(name: string, frontmatter: string): void {
    const dir = join(tmp, ".pi", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), `---\ndescription: ${name}\ninherit_context: true\n${frontmatter}---\n`);
  }

  /** The agents the files define, loaded once per row. */
  function load(): (name: string) => AgentConfig {
    const agents = loadCustomAgents(tmp);
    registerAgents(agents);
    return (name) => {
      const config = agents.get(name);
      if (!config) throw new Error(`agent ${name} did not load`);
      return config;
    };
  }

  function request(agent: AgentConfig): InheritContextRequest {
    return { type: agent.name, agentConfig: agent, childDepth: 1, maxSubagentDepth: 2, isolation: undefined, cwd: undefined, parentCwd: tmp };
  }

  it("forks an agent whose file omits tools: and prompt_mode:, and one that says tools: \"*\"", () => {
    writeAgent("minimal", "");
    writeAgent("wildcard", 'tools: "*"\n');
    const agent = load();

    const minimal = agent("minimal");
    // The parser materialises both defaults; the gate must not read them as declarations.
    expect(minimal.builtinToolNames?.length).toBeGreaterThan(0);
    expect(minimal.toolsUnrestricted).toBe(true);
    expect(minimal.promptMode).toBe("replace");
    expect(minimal.promptModeDeclared).toBe(false);
    expect(inheritContextRefusal(request(minimal))).toBeUndefined();

    const wildcard = agent("wildcard");
    expect(wildcard.toolsUnrestricted).toBe(true);
    expect(inheritContextRefusal(request(wildcard))).toBeUndefined();
  });

  it("refuses an agent whose file lists a restricted tool set", () => {
    writeAgent("restricted", "tools: read, bash\n");
    const config = load()("restricted");
    // The list is a declaration, so it keeps no exemption flag.
    expect(config.toolsUnrestricted).toBeUndefined();
    expect(inheritContextRefusal(request(config))).toBe(
      'Cannot use inherit_context: agent "restricted" declares its own tool set (tools:), so its tools would differ from yours. Start it without inherit_context, or spawn a child with your tools and prompt.',
    );
  });

  it("still refuses a file that sets prompt_mode: replace or its own body", () => {
    writeAgent("declared-replace", "prompt_mode: replace\n");
    writeAgent("with-body", "prompt_mode: append\n---\nYou are someone else.\n");
    const agent = load();
    expect(inheritContextRefusal(request(agent("declared-replace")))).toContain("(prompt_mode: replace)");
    expect(inheritContextRefusal(request(agent("with-body")))).toContain("(systemPrompt)");
  });

  it("admits the loaded config through the gate the Agent tool runs, and refuses the restricted one", () => {
    writeAgent("minimal", "");
    writeAgent("restricted", "tools: read, bash\n");
    const agent = load();
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    // The tool hands spawn() the config the registry holds, which is this one.
    const id = manager.spawn(mockPi, mockCtx, "minimal", "go", { description: "fork", inheritContext: true, agentConfig: agent("minimal"), depth: 1, maxSubagentDepth: 2 });
    expect(manager.listAgents().map((record) => record.id)).toContain(id);

    expect(() =>
      manager.spawn(mockPi, mockCtx, "restricted", "go", { description: "fork", inheritContext: true, agentConfig: agent("restricted"), depth: 1, maxSubagentDepth: 2 }),
    ).toThrow(/^Cannot use inherit_context: agent "restricted" declares its own tool set \(tools:\)/);
  });
});
