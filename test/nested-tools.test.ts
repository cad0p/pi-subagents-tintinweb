/**
 * nested-tools.test.ts — the child-safe delegation tool set: depth gating,
 * the per-agent allowlist, ownership scoping, the shared model scope, usage
 * folding, and the result tool.
 *
 * The manager is faked so each tool's decision is asserted in isolation; the
 * real-session facts (which definition pi keeps, what the child's registry
 * holds) live in nested-injection-e2e.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentRecord } from "../src/agent-id.js";
import { getOrBuildAgentToolSpec, setAgentToolSpec, TASK_STOP_TOOL } from "../src/agent-tools-text.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents, setStrictAgentFiles } from "../src/custom-agents.js";
import { INHERIT_CONTEXT_REMOVED, ISOLATED_REMOVED } from "../src/invocation-config.js";
import { setScopeModelsEnabled } from "../src/model-scope.js";
import { createNestedSubagentTools, type NestedAgentManager, type NestedSpawnOptions } from "../src/nested-tools.js";
import { startPeerListener } from "../src/peer-transport.js";
import { loadSettings } from "../src/settings.js";
import type { AgentConfig, AgentRecord } from "../src/types.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";

const MODELS = [
  { id: "allowed", name: "Allowed", provider: "anthropic" },
  { id: "blocked", name: "Blocked", provider: "anthropic" },
];

let cwd: string;
let records: Map<string, AgentRecord>;
let spawns: Array<{ type: string; prompt: string; options: NestedSpawnOptions }>;
let manager: NestedAgentManager;
let registry: ReturnType<typeof fakeModelRegistry>;

/** A custom agent file in the branch's config root. */
function writeAgent(name: string, extra = ""): void {
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\ndescription: ${name}\ntools: read\n${extra}---\n${name}\n`);
}

function makeManager(): NestedAgentManager {
  return {
    spawn: (_pi, _ctx, type, prompt, options) => {
      const id = `child-${spawns.length + 1}`;
      spawns.push({ type, prompt, options });
      records.set(id, {
        id,
        type,
        name: options.name,
        description: options.description,
        status: "running",
        toolUses: 0,
        startedAt: Date.now(),
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
        compactionCount: 0,
        parentAgentId: options.parentAgentId,
        depth: options.depth,
        rootSessionId: options.rootSessionId,
        // What the real manager reports for every started run: the planned session file, known before the
        // session exists, so the spawn result can name it.
        sessionFile: join(cwd, "sessions", `${id}.jsonl`),
      });
      return id;
    },
    deliver: vi.fn(async () => "delivered" as const),
    refusalOf: () => undefined,
    // pi's restore warning for a reopen (#264): no test here observes one.
    modelFallbackOf: () => undefined,
    sendToMain: vi.fn(() => "Message handed to the main session."),
    noteOwnerReport: vi.fn(),
    getRecord: (id: string) => records.get(id),
    sessionFileOf: async (id: string) => records.get(id)?.sessionFile,
    resolveRecord: (idOrPrefix: string) => resolveAgentRecord([...records.values()], idOrPrefix),
    isDraining: () => false,
    listAgents: () => [...records.values()],
    abort: vi.fn(() => true),
    adoptingIdsFor: () => [],
  };
}

/**
 * The live root's manager while this parent drains: it lists what the reload created, owns delivery, and never
 * spawns — a nested spawn stays with the manager that owns its parent.
 */
function makeRoot(listed: AgentRecord[]): NestedAgentManager {
  return {
    spawn: () => {
      throw new Error("a nested spawn must stay with the manager that owns its parent");
    },
    deliver: vi.fn(async () => "delivered" as const),
    refusalOf: () => undefined,
    modelFallbackOf: () => undefined,
    sendToMain: vi.fn(() => "Message handed to the main session."),
    noteOwnerReport: vi.fn(),
    getRecord: (id: string) => listed.find((record) => record.id === id),
    sessionFileOf: async (id: string) => listed.find((record) => record.id === id)?.sessionFile,
    resolveRecord: (idOrPrefix: string) => resolveAgentRecord(listed, idOrPrefix),
    isDraining: () => false,
    listAgents: () => listed,
    abort: vi.fn(() => true),
    adoptingIdsFor: () => [],
  };
}

function ctx() {
  return {
    cwd,
    model: undefined,
    modelRegistry: registry,
    sessionManager: { getSessionId: () => "child-session", getLeafId: () => "entry-leaf" },
  };
}

function tools(opts: { allowed?: "all" | string[]; depth?: number; maxSubagentDepth?: number; configCwd?: string; cwdRoot?: string; extensionConfig?: Pick<AgentConfig, "extensions" | "excludeExtensions" | "extSelectors"> } = {}) {
  return createNestedSubagentTools({
    extensionConfig: opts.extensionConfig ?? { extensions: true },
    manager,
    root: manager,
    pi: {} as never,
    parentAgentId: "parent-1",
    depth: opts.depth ?? 1,
    maxSubagentDepth: opts.maxSubagentDepth ?? 2,
    allowedSubagents: opts.allowed ?? "all",
    configCwd: opts.configCwd ?? cwd,
    ...(opts.cwdRoot !== undefined ? { cwdRoot: opts.cwdRoot } : {}),
  });
}

async function run(toolIndex: number, params: Record<string, unknown>, signal?: AbortSignal) {
  const tool = tools()[toolIndex];
  return tool.execute("call-1", params, signal, undefined, ctx() as never);
}

const textOf = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "nested-tools-"));
  writeAgent("scout");
  writeAgent("reviewer");
  // Mirror production, where the extension reloads the process-global registry
  // from the config root at session start. The nested spawn no longer depends on
  // it — the resolved config is handed to the run — so a test that clears this
  // registration exercises the branch-only path.
  records = new Map();
  spawns = [];
  manager = makeManager();
  registry = fakeModelRegistry(MODELS, { authed: ["anthropic"] });
});

afterEach(() => {
  registerAgents(new Map());
  setScopeModelsEnabled(false);
  setStrictAgentFiles(false);
  rmSync(cwd, { recursive: true, force: true });
});

describe("nested Agent tool", () => {
  it("spawns a background child and returns its id with the branch metadata", async () => {
    records.set("parent-1", { id: "parent-1", status: "running", rootSessionId: "root-session" } as AgentRecord);

    const result = await run(0, { subagent_type: "scout", description: "find files", prompt: "Find them" });

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      type: "scout",
      prompt: "Find them",
      options: { depth: 2, parentAgentId: "parent-1", maxSubagentDepth: 2, configCwd: cwd, rootSessionId: "root-session" },
    });
    // The result names the child's planned session file, the path the record holds, and says the file appears
    // with the child's first message: the result is built before it exists.
    expect(textOf(result)).toContain("Session: " + join(cwd, "sessions", "child-1.jsonl") + " (written with the child's first message)\n");
  });

  it("names the child's type by its id, not its display name", async () => {
    writeAgent("design", `display_name: ${JSON.stringify("Design | Escalation")}\n`);

    const result = await run(0, { subagent_type: "design", description: "d", prompt: "p" });

    // The id subagent_type takes back, so a display name carrying the roster's own delimiter never leaks.
    expect(textOf(result)).toContain("Type: design\n");
    expect(textOf(result)).not.toContain("Design");
  });

  it("passes no parent model for an unpinned nested spawn", async () => {
    const parentModel = { provider: "anthropic", id: "allowed", name: "Parent" };
    const result = await tools()[0].execute(
      "call-1",
      { subagent_type: "scout", description: "d", prompt: "p" },
      undefined,
      undefined,
      { ...ctx(), model: parentModel } as never,
    );

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].options.model).toBeUndefined();
  });

  it("refuses a pin pi cannot resolve, before any record exists", async () => {
    writeAgent("broken-pin", "model: nope/x\n");

    const result = await run(0, { subagent_type: "broken-pin", description: "d", prompt: "p" });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toBe('Agent "broken-pin" refused: Model "nope/x" not found. Use --list-models to see available models.');
    expect(spawns).toHaveLength(0);
  });

  it("refuses a pin whose provider has no API key, before any record exists", async () => {
    // D7: the nested tool awaits, so its refusal is immediate — no record is created.
    writeAgent("cerebras-pin", "model: cerebras/keyed\n");
    registry = fakeModelRegistry([...MODELS, { id: "keyed", name: "Keyed", provider: "cerebras" }], { authed: [] });

    const result = await run(0, { subagent_type: "cerebras-pin", description: "d", prompt: "p" });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toBe('Agent "cerebras-pin" refused: No API key found for cerebras (model "cerebras/keyed"). Use /login to log into a provider via OAuth or API key.');
    expect(spawns).toHaveLength(0);
  });

  it("negative control: a checkAuth credential lets the same pin spawn", async () => {
    writeAgent("cerebras-pin", "model: cerebras/keyed\n");
    registry = fakeModelRegistry([...MODELS, { id: "keyed", name: "Keyed", provider: "cerebras" }], {
      authed: [],
      checkAuth: async () => ({ type: "api_key" }),
    });

    const result = await run(0, { subagent_type: "cerebras-pin", description: "d", prompt: "p" });

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].options.model).toMatchObject({ provider: "cerebras", id: "keyed" });
  });

  it("a pin's suffix sets the nested spawn's thinking level", async () => {
    writeAgent("suffix-pin", "model: anthropic/blocked:high\n");

    const result = await run(0, { subagent_type: "suffix-pin", description: "d", prompt: "p" });

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].options).toMatchObject({
      model: expect.objectContaining({ provider: "anthropic", id: "blocked" }),
      thinkingLevel: "high",
      invocation: expect.objectContaining({ thinking: "high" }),
    });
  });

  it("reports pi's custom-id warning in the nested result", async () => {
    writeAgent("custom-id", "model: anthropic/zz\n");

    const result = await run(0, { subagent_type: "custom-id", description: "d", prompt: "p" });

    expect(spawns).toHaveLength(1);
    expect(spawns[0].options.model).toMatchObject({ provider: "anthropic", id: "zz" });
    expect(textOf(result)).toContain('Warning: Model "zz" not found for provider "anthropic". Using custom model id.');
  });

  it("blocks at the depth cap", async () => {
    const result = await tools({ depth: 2, maxSubagentDepth: 2 })[0].execute(
      "call-1",
      { subagent_type: "scout", description: "d", prompt: "p" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toContain("depth=2, max=2");
    expect(spawns).toHaveLength(0);
  });

  it("rejects a type outside allowed_subagents", async () => {
    const result = await tools({ allowed: ["scout"] })[0].execute(
      "call-1",
      { subagent_type: "reviewer", description: "d", prompt: "p" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect(textOf(result)).toContain("not allowed");
    expect(spawns).toHaveLength(0);
  });

  it("rejects unknown and disabled types instead of falling back", async () => {
    writeAgent("off", "enabled: false\n");
    for (const type of ["missing", "off"]) {
      const result = await tools()[0].execute(
        "call-1",
        { subagent_type: type, description: "d", prompt: "p" },
        undefined,
        undefined,
        ctx() as never,
      );
      expect(textOf(result)).toContain("Unknown or disabled");
    }
    expect(spawns).toHaveLength(0);
  });

  it("resolves agents from its own config root, not the process-global registry", async () => {
    const workCwd = mkdtempSync(join(tmpdir(), "nested-tools-work-"));
    mkdirSync(join(workCwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(workCwd, ".pi", "agents", "intruder.md"), "---\ndescription: intruder\n---\nintruder\n");
    try {
      const tool = createNestedSubagentTools({
        manager,
        root: manager,
        pi: {} as never,
        parentAgentId: "parent-1",
        depth: 1,
        maxSubagentDepth: 2,
        allowedSubagents: "all",
        configCwd: cwd,
      })[0];
      const result = await tool.execute(
        "call-1",
        { subagent_type: "intruder", description: "d", prompt: "p" },
        undefined,
        undefined,
        { ...ctx(), cwd: workCwd } as never,
      );
      expect(textOf(result)).toContain("Unknown or disabled");
      expect(spawns).toHaveLength(0);
    } finally {
      rmSync(workCwd, { recursive: true, force: true });
    }
  });

  it("runs the branch's config even when the global registry cannot resolve the type", async () => {
    // runAgent would otherwise resolve the type against the process-global
    // registry and silently fall back to general-purpose (every tool) for an
    // agent that only exists in this branch's config root.
    registerAgents(new Map());
    const result = await run(0, { subagent_type: "scout", description: "d", prompt: "p" });

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].options.agentConfig?.name).toBe("scout");
  });

  it("drops the isolation parameter when worktree isolation is switched off", () => {
    const propertiesOf = (): Record<string, unknown> =>
      (tools()[0].parameters as { properties: Record<string, unknown> }).properties;
    try {
      setWorktreeIsolationEnabled(false);
      expect(propertiesOf()).not.toHaveProperty("isolation");
      setWorktreeIsolationEnabled(true);
      expect(propertiesOf()).toHaveProperty("isolation");
    } finally {
      setWorktreeIsolationEnabled(true);
    }
  });

  // The nested schema no longer declares `isolated`, but TypeBox accepts unknown
  // properties, so the child would otherwise silently get a fully-tooled agent
  // (issue #177). Refuse it by value, before any spawn or depth check.
  it("refuses the removed isolated parameter instead of spawning", async () => {
    const result = await run(0, { subagent_type: "scout", description: "d", prompt: "p", isolated: true });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toBe(ISOLATED_REMOVED);
    expect(spawns).toHaveLength(0);
  });

  // #366: the flag became a type. A nested caller still carrying it would get a fresh agent it
  // believes holds this conversation, so it is refused like `isolated` — in either spelling.
  it("refuses the removed inherit_context parameter, in both spellings", async () => {
    for (const params of [{ inherit_context: true }, { inherit_context: false }, { inheritContext: true }]) {
      const result = await run(0, { subagent_type: "scout", description: "d", prompt: "p", ...params });

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toBe(INHERIT_CONTEXT_REMOVED);
    }
    expect(spawns).toHaveLength(0);
  });

  // The type is the migration, and it is available to a parent that may spawn at all.
  it("spawns the fork type, and the definition lists it", async () => {
    const result = await run(0, { subagent_type: "fork", description: "d", prompt: "p" });

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].type).toBe("fork");
    expect((tools()[0].parameters as { properties: { subagent_type: { description: string } } }).properties.subagent_type.description)
      .toContain('"fork" starts a fork of you with this conversation');
  });

  // A fork is its caller (#366): a caller that narrowed its extensions gets a fork that loads the same set,
  // not the full one the fork type's own config would load.
  it("gives a fork its caller's extension selection", async () => {
    const narrowed = { extensions: ["web"], excludeExtensions: ["noisy"], extSelectors: ["ext:web/search"] };
    await tools({ extensionConfig: narrowed })[0].execute("call-1", { subagent_type: "fork", description: "d", prompt: "p" }, undefined, undefined, ctx() as never);
    await tools({ extensionConfig: narrowed })[0].execute("call-2", { subagent_type: "general-purpose", description: "d", prompt: "p" }, undefined, undefined, ctx() as never);

    expect(spawns[0].options.agentConfig).toMatchObject(narrowed);
    // Negative control: another type keeps its own config.
    expect(spawns[1].options.agentConfig?.extensions).not.toEqual(["web"]);
  });

  // `strictAgentFiles` refuses a removed-key agent at the top level. The nested
  // registry is built from the same config root and must apply the same policy,
  // or the agent comes back here — advertised, resolvable and spawnable as a
  // fully-tooled child, which is the silent upgrade the refusal exists to stop.
  it("applies strictAgentFiles' removed-key refusal to the nested registry", async () => {
    writeAgent("hermetic", "isolated: true\n");
    setStrictAgentFiles(true);

    const refused = await run(0, { subagent_type: "hermetic", description: "d", prompt: "p" });
    expect(textOf(refused)).toContain("Unknown or disabled");
    expect(spawns).toHaveLength(0);
    const available = (tools()[0].parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(available.subagent_type.description).not.toContain("hermetic");

    // With the setting off the file loads as before, carrying the warning.
    setStrictAgentFiles(false);
    const loaded = await run(0, { subagent_type: "hermetic", description: "d", prompt: "p" });
    expect(textOf(loaded)).toContain("Agent ID: child-1");
  });

  // The branch's config root is not the project's under worktree isolation: the
  // copy holds committed content only, and `.pi/subagents.json` is untracked
  // (this repo gitignores it; `/agents` writes it). A load that reads the
  // setting from the copy therefore sees the default while the checked-in agent
  // file it refuses sits right beside it — the parent's decision is the source,
  // which is what keeps README's "not advertised or spawnable as a nested child"
  // true for worktree branches too.
  it("applies the parent's strictAgentFiles to a worktree-isolated branch", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "nested-parent-"));
    const copy = mkdtempSync(join(tmpdir(), "nested-worktree-"));
    const agentDir = mkdtempSync(join(tmpdir(), "nested-agent-dir-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    // An empty global settings dir: otherwise a developer's own
    // ~/.pi/subagents.json could supply the value and pass this with the fix out.
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const agentFile = "---\ndescription: Was hermetic\nisolated: true\n---\n\nHermetic.\n";
      for (const root of [projectRoot, copy]) {
        mkdirSync(join(root, ".pi", "agents"), { recursive: true });
        writeFileSync(join(root, ".pi", "agents", "hermetic.md"), agentFile);
      }
      writeFileSync(join(projectRoot, ".pi", "subagents.json"), JSON.stringify({ strictAgentFiles: true }));

      // The shape of the bug: the parent project is strict, and the copy,
      // which cannot see that file, is not.
      expect(loadSettings(projectRoot)).toEqual({ strictAgentFiles: true });
      expect(loadSettings(copy)).toEqual({});
      // What the activation does with the parent's settings — the value the
      // nested registry has to inherit instead of re-reading the copy.
      setStrictAgentFiles(loadSettings(projectRoot).strictAgentFiles === true);

      const branch = () => tools({ configCwd: copy });
      const refused = await branch()[0].execute(
        "call-1",
        { subagent_type: "hermetic", description: "d", prompt: "p" },
        undefined,
        undefined,
        ctx() as never,
      );
      expect(textOf(refused)).toContain("Unknown or disabled");
      expect(spawns).toHaveLength(0);
      const schema = branch()[0].parameters as { properties: Record<string, { description?: string }> };
      expect(schema.properties.subagent_type.description).not.toContain("hermetic");

      // Not a blanket refusal: the copy's own file loads once the parent is not strict.
      setStrictAgentFiles(false);
      const loaded = await branch()[0].execute(
        "call-1",
        { subagent_type: "hermetic", description: "d", prompt: "p" },
        undefined,
        undefined,
        ctx() as never,
      );
      expect(textOf(loaded)).toContain("Agent ID: child-1");
    } finally {
      if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      for (const dir of [projectRoot, copy, agentDir]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies the shared scopeModels policy to a frontmatter-pinned model", async () => {
    writeAgent("pinned", "model: anthropic/blocked\n");
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/allowed"] }));
    setScopeModelsEnabled(true);

    // Warn-and-proceed, exactly like the top-level Agent tool: the nested spawn
    // still happens, and the warning rides back where the parent model can see it.
    const result = await run(0, { subagent_type: "pinned", description: "d", prompt: "p" });
    expect(spawns).toHaveLength(1);
    expect(spawns[0].options.model).toMatchObject({ provider: "anthropic", id: "blocked" });
    expect(textOf(result)).toContain("out-of-scope model");

    // In scope → no warning.
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/blocked"] }));
    const quiet = await run(0, { subagent_type: "pinned", description: "d", prompt: "p" });
    expect(textOf(quiet)).not.toContain("out-of-scope model");
  });

  it("reaches any agent in the process, and passes its own identity for the resume gate", async () => {
    // #302 D8: whole-process resolution. Ownership is the manager's gate at delivery, so a
    // settled sibling is *sent to* here and the manager's owner refusal comes back as the answer.
    records.set("sibling", { id: "sibling", status: "completed", parentAgentId: "other" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("resumed");
    const resumed = await run(2, { to: "sibling", message: "more" });
    expect(textOf(resumed)).toContain("had finished; resumed it");
    // No usage callback: the manager reads its own records' sessions and folds each delta into the
    // ancestors itself, so a nested tool has nothing to hand over.
    expect(manager.deliver).toHaveBeenCalledWith("sibling", "more", {
      from: "parent-1",
      fromId: "parent-1",
      sender: { agentId: "parent-1" },
    });
  });

  it("reports the manager's owner refusal for a settled agent this sender does not own", async () => {
    records.set("audit", { id: "audit-1", type: "scout", name: "audit", status: "completed", parentAgentId: "recon" } as AgentRecord);
    records.set("recon", { id: "recon", type: "scout", name: "recon", status: "running" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce(false);
    vi.spyOn(manager, "refusalOf").mockReturnValueOnce(
      'Agent "audit (scout)" (id audit-1) has finished; only its owner, recon, can resume it. Send your instruction to "recon" instead.',
    );
    const result = await run(2, { to: "audit", message: "again" });
    expect(textOf(result)).toContain("only its owner, recon, can resume it");
    expect((result as { isError?: boolean }).isError).toBe(true);
  });

  it("hands a message addressed to main to the manager's main-session delivery", async () => {
    const result = await run(2, { to: "main", message: "report" });
    expect(textOf(result)).toBe("Message handed to the main session.");
    expect(manager.sendToMain).toHaveBeenCalledWith(expect.anything(), "parent-1", "report", "parent-1");
    expect(manager.deliver).not.toHaveBeenCalled();
  });

  it("addresses the agent that spawned this one with @parent", async () => {
    // The set belongs to parent-1, so @parent is parent-1's own spawner.
    records.set("parent-1", { id: "parent-1", type: "scout", name: "lead", status: "running", parentAgentId: "root-1" } as AgentRecord);
    records.set("root-1", { id: "root-1", type: "scout", name: "root", status: "running" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("delivered");
    const result = await run(2, { to: "@parent", message: "status" });
    expect(textOf(result)).toContain("Message sent to agent root-1.");
    expect(manager.deliver).toHaveBeenCalledWith("root-1", "status", {
      from: "lead",
      fromId: "parent-1",
      sender: { agentId: "parent-1" },
    });
  });

  it("refuses a message to itself", async () => {
    records.set("parent-1", { id: "parent-1", type: "scout", name: "lead", status: "running" } as AgentRecord);
    const result = await run(2, { to: "lead", message: "hello" });
    expect(textOf(result)).toBe('"lead" is you; a message to yourself is not delivered.');
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(manager.deliver).not.toHaveBeenCalled();
  });

  it("broadcasts a wildcard to running and queued agents only, never resuming one", async () => {
    records.set("parent-1", { id: "parent-1", type: "scout", name: "lead", status: "running" } as AgentRecord);
    records.set("run-1", { id: "run-1", type: "scout", name: "voice-a", status: "running" } as AgentRecord);
    records.set("queued-1", { id: "queued-1", type: "scout", name: "voice-b", status: "queued" } as AgentRecord);
    records.set("done-1", { id: "done-1", type: "scout", name: "voice-c", status: "completed" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("delivered").mockResolvedValueOnce("queued");

    const result = await run(2, { to: "voice-*", message: "status" });

    // The label carries the type id, the value subagent_type takes — not the type's display name.
    expect(textOf(result)).toBe("Sent to 2 agents:\n- voice-a (scout): delivered\n- voice-b (scout): queued");
    expect(manager.deliver).toHaveBeenCalledTimes(2);
    expect(manager.deliver).toHaveBeenLastCalledWith("queued-1", "status", {
      from: "lead",
      fromId: "parent-1",
      sender: { agentId: "parent-1" },
      allowResume: false,
    });
  });

  it("refuses a wildcard that reaches nothing, naming who could have matched", async () => {
    records.set("done-1", { id: "done-1", type: "scout", name: "voice-c", status: "completed" } as AgentRecord);
    const result = await run(2, { to: "voice-*", message: "status" });
    expect(textOf(result)).toContain('No running or queued agent matches "voice-*". Nothing was delivered. None are running or queued.');
    expect(manager.deliver).not.toHaveBeenCalled();
  });

  it("tells a nested parent that an interrupted child was resumed after a crash", async () => {
    records.set("child-3", { id: "child-3", status: "interrupted", parentAgentId: "parent-1" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("resumedAfterCrash");
    const result = await run(2, { to: "child-3", message: "continue" });
    expect(textOf(result)).toContain("was interrupted; resumed it from its transcript with a note on what interrupted it");
    expect(textOf(result)).not.toContain("had finished");
  });

  it("reports a delivery the manager refuses as an error", async () => {
    records.set("child-2", { id: "child-2", status: "completed", parentAgentId: "parent-1" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce(false);
    const result = await run(2, { to: "child-2", message: "more" });
    expect(textOf(result)).toContain("Nothing was delivered to agent");
    expect((result as { isError?: boolean }).isError).toBe(true);
  });

  it("T9: the nested SendMessage names the manager's refusal reason", async () => {
    records.set("child-2", { id: "child-2", status: "completed", parentAgentId: "parent-1" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce(false);
    vi.spyOn(manager, "refusalOf").mockReturnValueOnce("branch pi-agent-x is gone");
    const result = await run(2, { to: "child-2", message: "more" });
    expect(textOf(result)).toBe("Nothing was delivered to agent child-2: branch pi-agent-x is gone");
  });
});

describe("nested roster / steer / stop tools", () => {
  it("SendMessage hands the message to manager.deliver and reports the outcome", async () => {
    records.set("ready", { id: "ready", status: "running", parentAgentId: "parent-1" } as AgentRecord);
    records.set("pending", { id: "pending", status: "queued", parentAgentId: "parent-1" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("delivered").mockResolvedValueOnce("queued");

    expect(textOf(await run(2, { to: "ready", message: "focus" }))).toContain("Message sent to agent ready.");
    expect(manager.deliver).toHaveBeenLastCalledWith("ready", "focus", {
      from: "parent-1",
      fromId: "parent-1",
      sender: { agentId: "parent-1" },
    });
    expect(textOf(await run(2, { to: "pending", message: "focus" }))).toContain("queued");
  });

  it("resolves a target by name, in any case", async () => {
    records.set("run-1", { id: "run-1", type: "scout", name: "Audit", status: "running" } as AgentRecord);
    vi.mocked(manager.deliver).mockResolvedValueOnce("delivered");
    const result = await run(2, { to: "AUDIT", message: "focus" });
    expect(textOf(result)).toContain("Message sent to agent run-1.");
    expect(manager.deliver).toHaveBeenLastCalledWith("run-1", "focus", {
      from: "parent-1",
      fromId: "parent-1",
      sender: { agentId: "parent-1" },
    });
  });

  it("frames the message with this tool set's owner, not its long id", async () => {
    const ownerId = "parent-0000000001";
    records.set("child-9", { id: "child-9", status: "running", parentAgentId: ownerId } as AgentRecord);
    const scoped = createNestedSubagentTools({
      manager,
      root: manager,
      pi: {} as never,
      parentAgentId: ownerId,
      depth: 1,
      maxSubagentDepth: 2,
      allowedSubagents: "all",
      configCwd: cwd,
    });
    await scoped[2].execute("call-1", { to: "child-9", message: "focus" }, undefined, undefined, ctx() as never);
    expect(manager.deliver).toHaveBeenLastCalledWith("child-9", "focus", {
      from: "parent-0",
      fromId: "parent-0",
      sender: { agentId: ownerId },
    });
  });

  it("reads the roster and delivers through the live root while this parent drains", async () => {
    // A draining activation still holds this parent, so its own manager cannot see what the reload created. The
    // roster and every delivery go to the live root, which lists the draining pools and forwards delivery to them.
    records.set("parent-1", { id: "parent-1", name: "lead", status: "running" } as AgentRecord);
    const fresh = { id: "fresh-1", name: "fresh", status: "running", type: "scout", description: "post reload" } as AgentRecord;
    const root = makeRoot([fresh]);
    const draining = createNestedSubagentTools({
      manager,
      root,
      pi: {} as never,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 2,
      allowedSubagents: "all",
      configCwd: cwd,
    });

    const roster = textOf(await draining[1].execute("call-1", {}, undefined, undefined, ctx() as never));
    expect(roster).toContain("Name: fresh");
    expect(roster).not.toContain("Name: lead");

    const sent = textOf(await draining[2].execute("call-1", { to: "fresh", message: "go" }, undefined, undefined, ctx() as never));
    expect(sent).toBe("Message sent to agent fresh-1.");
    expect(root.deliver).toHaveBeenCalledWith("fresh-1", "go", { from: "lead", fromId: "parent-1", sender: { agentId: "parent-1" } });
    expect(manager.deliver).not.toHaveBeenCalled();

    // The spawn stays with the manager that owns the parent, so the child is paused, stopped and resumed with it.
    const spawned = textOf(
      await draining[0].execute("call-1", { subagent_type: "scout", description: "d", prompt: "p" }, undefined, undefined, ctx() as never),
    );
    expect(spawned).toContain("Agent ID: child-1");
  });

  it("refuses a nested name the live root already holds, which this draining manager cannot see", async () => {
    // A draining activation's pool holds this parent, so its manager lists no record the reload created — and
    // cannot see a name that activation reserved. The root lists both, and is where the name is checked.
    records.set("parent-1", { id: "parent-1", name: "lead", status: "running" } as AgentRecord);
    const holder = { id: "holder-1", type: "scout", name: "audit", description: "the first audit", status: "running" } as AgentRecord;
    const draining = createNestedSubagentTools({
      manager,
      root: makeRoot([records.get("parent-1")!, holder]),
      pi: {} as never,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 2,
      allowedSubagents: "all",
      configCwd: cwd,
    });

    const refused = await draining[0].execute(
      "call-1",
      { subagent_type: "scout", description: "d", prompt: "p", name: "audit" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect((refused as { isError?: boolean }).isError).toBe(true);
    expect(textOf(refused)).toContain('Agent name "audit" is already used by agent audit');
    expect(textOf(refused)).toContain("holder-1");
    // Refused before the spawn: no second holder.
    expect(spawns).toHaveLength(0);
  });

});

describe("a fork's spawn pair (#267)", () => {
  /** The set a forked child gets: its agent never set allowed_subagents, so the pair is a declaration. */
  const forkTools = (carriesSpawnPair = true) =>
    createNestedSubagentTools({
      manager,
      root: manager,
      pi: {} as never,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 2,
      ...(carriesSpawnPair ? { carriesSpawnPair: true, fork: true } : {}),
      configCwd: cwd,
    });

  it("declares the parent's four tools although the agent never opted into nesting", () => {
    expect(forkTools().map((tool) => tool.name)).toEqual(["Agent", "ListAgents", "SendMessage", "TaskStop"]);
    // The definition is the root's own: the child's tool block is what the parent's cache prefix carries.
    expect(forkTools()[0].description).toBe(getOrBuildAgentToolSpec().description);
    // Negative control: without a fork the split is unchanged — the messaging pair only.
    expect(forkTools(false).map((tool) => tool.name)).toEqual(["ListAgents", "SendMessage"]);
  });

  it("captures the fork point with this call's id, read off the ctx before it awaits (#267 F7, #366)", async () => {
    // The leaf is the call's own tool result, as it is once pi has persisted the assistant message: the
    // anchor pairs it with the call id, and `forkPointOf` is what cuts back to the message before it.
    const spawned = await tools()[0].execute(
      "toolu_nested_1",
      { subagent_type: "fork", description: "d", prompt: "p" },
      undefined,
      undefined,
      { ...ctx(), sessionManager: { getSessionId: () => "child-session", getLeafId: () => "entry-tool-result" } } as never,
    );
    expect(textOf(spawned)).toContain("Agent ID: child-1");
    expect(spawns[0].type).toBe("fork");
    expect(spawns[0].options.forkAnchor).toEqual({ leafId: "entry-tool-result", toolCallId: "toolu_nested_1" });

    // A spawn of any other type carries no anchor at all: there is no cut to make.
    await tools()[0].execute("toolu_nested_2", { subagent_type: "scout", description: "d", prompt: "p" }, undefined, undefined, ctx() as never);
    expect(spawns[1].options.forkAnchor).toBeUndefined();
  });

  // #366: a fork is its caller, and a caller cannot be forked twice. Refused before the
  // allowed_subagents gate, so a working fork gets the reason it actually hit.
  it("refuses a fork of a fork, naming what to do instead", async () => {
    const result = await forkTools()[0].execute(
      "call-1",
      { subagent_type: "fork", description: "d", prompt: "p" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toBe("A fork cannot start a fork. Start another agent type, or do the work yourself.");
    expect(spawns).toHaveLength(0);
  });

  it("lets a fork start another type when it may", async () => {
    const result = await createNestedSubagentTools({
      manager,
      root: manager,
      pi: {} as never,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 2,
      allowedSubagents: "all",
      fork: true,
      configCwd: cwd,
    })[0].execute("call-1", { subagent_type: "scout", description: "d", prompt: "p" }, undefined, undefined, ctx() as never);

    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(spawns[0].type).toBe("scout");
  });

  it("answers a schedule request with the main-session reason, not the missing opt-in (#331 F6)", async () => {
    const result = await forkTools()[0].execute(
      "call-1",
      { subagent_type: "scout", description: "d", prompt: "p", schedule: "5m" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect(textOf(result)).toContain("Scheduling is available only from the main session");
    expect(textOf(result)).not.toContain("allowed_subagents");
  });

  it("refuses the spawn call, naming allowed_subagents, and starts nothing", async () => {
    const result = await forkTools()[0].execute(
      "call-1",
      { subagent_type: "scout", description: "d", prompt: "p" },
      undefined,
      undefined,
      ctx() as never,
    );

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toContain("did not set `allowed_subagents`");
    expect(spawns).toHaveLength(0);
  });
});

describe("nested tool set shape", () => {
  it("exposes exactly the child-safe tools, TaskStop included", () => {
    expect(tools().map((t) => t.name)).toEqual(["Agent", "ListAgents", "SendMessage", "TaskStop"]);
  });

  it("TaskStop stops through the live root and refuses a record outside the caller's subtree", async () => {
    records.set("parent-1", { id: "parent-1", type: "scout", description: "p", status: "running", toolUses: 0, startedAt: Date.now(), turnCount: 0 } as AgentRecord);
    records.set("grand", { id: "grand", name: "grand", type: "scout", description: "g", status: "running", toolUses: 0, startedAt: Date.now(), turnCount: 0, parentAgentId: "parent-1" } as AgentRecord);
    records.set("peer", { id: "peer", name: "peer", type: "scout", description: "s", status: "running", toolUses: 0, startedAt: Date.now(), turnCount: 0 } as AgentRecord);
    const stop = tools().find((tool) => tool.name === "TaskStop");

    const accepted = await stop!.execute("call-1", { task_id: "grand" }, undefined, undefined, ctx() as never);
    expect(manager.abort).toHaveBeenCalledWith("grand", "stop", { agentId: "parent-1" });
    expect(textOf(accepted)).toContain("the stop was accepted");

    const refused = await stop!.execute("call-1", { task_id: "peer" }, undefined, undefined, ctx() as never);
    expect((refused as { isError?: boolean }).isError).toBe(true);
    expect(textOf(refused)).toContain("its owner is main");
  });

  it("TaskStop takes task_id and carries the shared text (#303)", () => {
    const stop = tools().find((tool) => tool.name === "TaskStop");
    const schema = stop?.parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual(["task_id"]);
    expect(stop?.description).toBe(TASK_STOP_TOOL.description);
    expect(stop?.promptSnippet).toBe(TASK_STOP_TOOL.snippet);
    expect(stop?.label).toBe("TaskStop");
  });

  it("SendMessage takes to and message, and steer_subagent is gone", () => {
    expect(tools().map((tool) => tool.name)).not.toContain("steer_subagent");
    const send = tools().find((tool) => tool.name === "SendMessage");
    const schema = send?.parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual(["message", "to"]);
  });

  it("ListAgents takes no parameters", () => {
    const schema = tools().find((tool) => tool.name === "ListAgents")?.parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual([]);
  });

  it("offers no model, thinking, or run_in_background parameter", () => {
    const schema = tools()[0].parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual(
      ["cwd", "description", "isolation", "max_turns", "name", "prompt", "schedule", "subagent_type"],
    );
  });

  it("passes a name to the spawn options and reports it", async () => {
    const result = await run(0, { subagent_type: "scout", description: "d", prompt: "p", name: "audit" });
    expect(textOf(result)).toContain("Agent ID: child-1");
    expect(textOf(result)).toContain("Name: audit");
    expect(spawns[0].options.name).toBe("audit");
  });

  it("carries prompt snippets so the child's <tools> block can advertise them", () => {
    for (const tool of tools()) expect(tool.promptSnippet).toBeTruthy();
  });
});

// `loadCustomAgents` is exercised through the nested registry; pin that the
// allowlist parsing it feeds on accepts booleans (YAML `true`).
describe("allowed_subagents parsing", () => {
  it("maps YAML true to all and false to none", () => {
    writeAgent("yes", "allowed_subagents: true\n");
    writeAgent("no", "allowed_subagents: false\n");
    const agents = loadCustomAgents(cwd);
    expect(agents.get("yes")?.allowedSubagents).toBe("all");
    expect(agents.get("no")?.allowedSubagents).toBeUndefined();
  });

  it("keeps a csv list, and treats all/* as everything", () => {
    writeAgent("list", "allowed_subagents: scout, reviewer\n");
    writeAgent("star", "allowed_subagents: '*'\n");
    const agents = loadCustomAgents(cwd);
    expect(agents.get("list")?.allowedSubagents).toEqual(["scout", "reviewer"]);
    expect(agents.get("star")?.allowedSubagents).toBe("all");
  });

  it("parses a per-agent max_subagent_depth", () => {
    writeAgent("capped", "max_subagent_depth: 3\n");
    expect(loadCustomAgents(cwd).get("capped")?.maxSubagentDepth).toBe(3);
  });
});

describe("a nested send to another pi session", () => {
  it("delivers through the socket without reporting to the run cap or reaching deliver", async () => {
    const peerDir = mkdtempSync(join(tmpdir(), "nested-peers-"));
    const previous = process.env.PI_AGENTS_DIR;
    process.env.PI_AGENTS_DIR = peerDir;
    const pi = { sendMessage: () => {} } as unknown as ExtensionAPI;
    // The peer binds first, so the second listener is the one activePeer() reports: this process's own session.
    const listeners = [
      startPeerListener({
        pi,
        sessionId: "bbbb2222-0000-7000-8000-000000000002",
        name: "auditor",
        cwd: peerDir,
        policy: "accept",
        isShuttingDown: () => false,
      }),
      startPeerListener({ pi, sessionId: "aaaa1111-0000-7000-8000-000000000001", cwd: peerDir, policy: "accept", isShuttingDown: () => false }),
    ];
    try {
      for (let attempt = 0; attempt < 200 && listeners.some((listener) => listener.ref() === undefined); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const result = await run(2, { to: "session:auditor", message: "hello" });
      expect(textOf(result)).toContain('Message delivered to pi session "auditor"');
      // A cross-session message is not a report to this agent's owner, and it never touches the local delivery path.
      expect(manager.deliver).not.toHaveBeenCalled();
      expect(manager.noteOwnerReport).not.toHaveBeenCalled();
    } finally {
      for (const listener of listeners) listener.stop();
      if (previous === undefined) delete process.env.PI_AGENTS_DIR;
      else process.env.PI_AGENTS_DIR = previous;
      rmSync(peerDir, { recursive: true, force: true });
    }
  });
});


// #360: a `cwd` child runs in a target whose agents are the ones it can start, while every
// definition object it declares stays the root's. Last in the file: the freeze below is
// process-wide state the extension sets at registration and never clears.
describe("a cwd branch (#360)", () => {
  /** A target project with one agent file the caller's own config root does not have. */
  function makeTarget(): string {
    const target = mkdtempSync(join(tmpdir(), "nested-tools-target-"));
    mkdirSync(join(target, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(target, ".pi", "agents", "target-only.md"),
      "---\ndescription: Only the target defines this one.\ntools: read\n---\nYou exist only there.\n",
    );
    return target;
  }

  it("forwards the call's cwd to the spawn options, unresolved", async () => {
    const target = makeTarget();
    try {
      const result = await tools()[0].execute(
        "call-1",
        { subagent_type: "scout", description: "d", prompt: "p", cwd: target },
        undefined,
        undefined,
        ctx() as never,
      );
      expect(textOf(result)).toContain("Agent ID: child-1");
      // As given, not resolved: the manager resolves it against THIS child's directory and
      // checks it there, one rule for every surface (#360 D2/D4).
      expect(spawns[0].options.cwd).toBe(target);

      await tools()[0].execute("call-2", { subagent_type: "scout", description: "d", prompt: "p" }, undefined, undefined, ctx() as never);
      expect(spawns[1].options.cwd).toBeUndefined();
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("passes a relative cwd through for the manager to resolve", async () => {
    await run(0, { subagent_type: "scout", description: "d", prompt: "p", cwd: "../elsewhere" });
    expect(spawns[0].options.cwd).toBe("../elsewhere");
  });

  it("lists the target's types in its own description and keeps the root's objects", () => {
    const target = makeTarget();
    try {
      // The root freezes this spec when the main session registers its tools; a child spreads
      // that object, so a cwd branch can only swap the description.
      setAgentToolSpec(getOrBuildAgentToolSpec());
      const rootSpec = getOrBuildAgentToolSpec();
      expect(rootSpec.description).not.toContain("target-only");

      const branch = tools({ configCwd: target, cwdRoot: target })[0];
      expect(branch.description).toContain("- target-only: Only the target defines this one.");
      expect(branch.description).not.toContain("- scout:");

      // A branch that names no cwd keeps the caller's list, exactly as before #360.
      expect(tools({ configCwd: cwd })[0].description).toBe(rootSpec.description);

      // Same objects, not copies: the schema, guidelines and snippet a cwd branch declares are
      // literally the root's, so the two surfaces cannot drift.
      expect(branch.parameters).toBe(rootSpec.parameters);
      expect(branch.promptGuidelines).toBe(rootSpec.promptGuidelines);
      expect(branch.promptSnippet).toBe(rootSpec.promptSnippet);

      // A grandchild that names no cwd inherits the branch's target, so it gets the same spec.
      const grandchild = tools({ configCwd: target, cwdRoot: target, depth: 2 })[0];
      expect(grandchild.description).toBe(branch.description);
      expect(grandchild.parameters).toBe(branch.parameters);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});

