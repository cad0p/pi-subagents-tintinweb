/**
 * tool-parity.test.ts — one definition per orchestration tool (#304, AC1/AC4).
 *
 * The root registers `Agent`, `ListAgents`, `SendMessage` and `TaskStop` from a
 * frozen spec; a child spreads the same objects. This test activates the real
 * extension (mock pi, hermetic settings) and builds the nested set on top, then
 * compares `{name, label, description, promptSnippet, promptGuidelines,
 * parameters}` tool by tool, with scheduling on and off, and with worktree
 * isolation on and off.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { AgentToolParams } from "../src/agent-tools-text.js";
import { runInChildSessionContext } from "../src/child-context.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.js";
import type { AgentRecord } from "../src/types.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";

/** The four orchestration tools, in the one relative order both surfaces declare them. */
const PARITY_TOOLS = ["Agent", "ListAgents", "SendMessage", "TaskStop"];

function makePi() {
  const tools = new Map<string, { name: string; label: string; description: string; promptSnippet?: string; promptGuidelines?: string[]; parameters: unknown; execute: (...args: never[]) => unknown }>();
  const handlers = new Map<string, (...args: never[]) => unknown>();
  return {
    pi: {
      registerTool: vi.fn((tool: (typeof tools) extends Map<string, infer T> ? T : never) => {
        tools.set(tool.name, tool);
      }),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      on: vi.fn((event: string, handler: (...args: never[]) => unknown) => {
        handlers.set(event, handler);
      }),
      events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
      appendEntry: vi.fn(),
      sendMessage: vi.fn(),
    } as never,
    tools,
    handlers,
  };
}

/** The manager surface the nested set reads; nothing here spawns. */
function fakeManager(spawns: unknown[]): NestedAgentManager {
  const records: AgentRecord[] = [];
  return {
    spawn: (_pi, _ctx, type, prompt, options) => {
      const id = `child-${spawns.length + 1}`;
      spawns.push({ type, prompt, options });
      return id;
    },
    deliver: vi.fn(async () => "delivered" as const),
    refusalOf: () => undefined,
    modelFallbackOf: () => undefined,
    sendToMain: vi.fn(() => "Message handed to the main session."),
    getRecord: (id) => records.find((record) => record.id === id),
    resolveRecord: () => undefined,
    isDraining: () => false,
    listAgents: () => records,
    abort: vi.fn(() => true),
    adoptingIdsFor: () => [],
  } as unknown as NestedAgentManager;
}

describe("tool parity", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;
  let shutdown: (() => Promise<void>) | undefined;

  function setup(settings?: Record<string, unknown>) {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-parity-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-parity-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    if (settings) writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify(settings));
    process.chdir(tmpDir);

    const { pi, tools, handlers } = makePi();
    subagentsExtension(pi);
    shutdown = async () => {
      await (handlers.get("session_shutdown") as ((...args: never[]) => Promise<void>) | undefined)?.({}, { hasUI: false, ui: {} } as never);
    };
    return tools;
  }

  function nested(allowed: "all" | string[] | undefined, spawns: unknown[]) {
    const manager = fakeManager(spawns);
    return createNestedSubagentTools({
      manager,
      root: manager,
      pi: {} as never,
      parentAgentId: "parent-1",
      depth: 1,
      maxSubagentDepth: 2,
      ...(allowed === undefined ? {} : { allowedSubagents: allowed }),
      configCwd: tmpDir,
    });
  }

  /** The nested set as a name → definition map, the shape the root's registration gives. */
  function nestedMap(allowed: "all" | string[] | undefined, spawns: unknown[] = []) {
    return new Map(nested(allowed, spawns).map((tool) => [tool.name, tool]));
  }

  function definitionOf(tools: Map<string, { name: string }>, name: string) {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no ${name} registered`);
    return tool;
  }

  /** The Agent schema's property map — the object both surfaces declare. */
  function agentParams(surface: Map<string, { name: string }>) {
    return (definitionOf(surface, "Agent") as never as { parameters: { properties: Record<string, { description?: string }> } })
      .parameters.properties;
  }

  /** The subset D1 compares, with the schema as its JSON. */
  function comparable(tool: { name: string; label: string; description: string; promptSnippet?: string; promptGuidelines?: string[]; parameters: unknown }) {
    return JSON.parse(JSON.stringify({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      promptGuidelines: tool.promptGuidelines,
      parameters: tool.parameters,
    }));
  }

  function expectParity(root: ReturnType<typeof setup>, spawns: unknown[] = []) {
    const childTools = nested("all", spawns);
    expect(childTools.map((tool) => tool.name)).toEqual(PARITY_TOOLS);
    const child = new Map(childTools.map((tool) => [tool.name, tool]));
    for (const name of PARITY_TOOLS) {
      expect(comparable(definitionOf(child, name) as never)).toEqual(comparable(definitionOf(root, name) as never));
      // Byte-identical, not merely equal: for the frozen Agent spec and the shared
      // SendMessage schema it is literally the same object, so an edit to one
      // surface cannot leave the other behind.
      if (name === "Agent" || name === "SendMessage") {
        expect(definitionOf(child, name)?.parameters).toBe(definitionOf(root, name)?.parameters);
      }
    }
    // #360: `cwd` is ungated — one optional string on both surfaces whichever gate is
    // off. The checks it needs (path, self-cwd, worktree, fork, trust) refuse at execute,
    // so no model is taught a field that then silently disappears.
    for (const surface of [root, child]) {
      expect(agentParams(surface).cwd).toMatchObject({
        type: "string",
        description: "Path of an existing directory to run the agent in; the agent loads that project's config.",
      });
    }
    // The schema names no type: the list lives in the shared description and the
    // refusal (D3, AC4).
    const subagentType = (definitionOf(root, "Agent") as never as { parameters: { properties: Record<string, { description: string }> } })
      .parameters.properties.subagent_type.description;
    expect(subagentType).not.toContain("general-purpose");
    expect(subagentType).not.toContain("Explore");
    return child;
  }

  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    setWorktreeIsolationEnabled(true);
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("declares the same four definitions on both surfaces, in one order", () => {
    const root = setup();
    expect([...root.keys()].sort()).toEqual([...PARITY_TOOLS].sort());
    expectParity(root);
  });

  it("keeps parity with scheduling off: neither surface declares schedule", () => {
    const root = setup({ schedulingEnabled: false });
    expect(Object.keys((definitionOf(root, "Agent") as never as { parameters: { properties: Record<string, unknown> } }).parameters.properties))
      .not.toContain("schedule");
    expectParity(root);
  });

  it("keeps parity with worktree isolation off: neither surface declares isolation", () => {
    const root = setup({ worktreeIsolation: false });
    expectParity(root);
    expect(Object.keys((definitionOf(root, "Agent") as never as { parameters: { properties: Record<string, unknown> } }).parameters.properties))
      .not.toContain("isolation");
  });

  it("places cwd after isolation and before schedule, between the two gates", () => {
    // The parity cases above cover cwd with each gate off; this pins where the ungated
    // field sits, so a later parameter cannot land between it and the gate it follows.
    const root = setup();
    const names = Object.keys(agentParams(root));
    expect(names.indexOf("cwd")).toBe(names.indexOf("isolation") + 1);
    expect(names.indexOf("schedule")).toBe(names.indexOf("cwd") + 1);
    expect(Object.keys(agentParams(expectParity(root)))).toEqual(names);
  });

  it("a child activation does not re-freeze the spec: the next spawn spreads the root's", () => {
    // The root freezes the spec from the settings it reads at registration.
    const root = setup({ schedulingEnabled: true });
    const rootProperties = (definitionOf(root, "Agent") as never as { parameters: { properties: Record<string, unknown> } })
      .parameters.properties;
    expect(Object.keys(rootProperties)).toContain("schedule");

    // A later settings change: scheduling off, which drops the param. The live
    // session keeps the definition it registered — the spec is startup state.
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));

    // A child session re-runs this factory in the same process, with its own reads.
    // It must not replace the frozen spec the next spawn spreads.
    runInChildSessionContext(() => subagentsExtension(makePi().pi));

    const spawned = definitionOf(nestedMap("all"), "Agent");
    expect(comparable(spawned as never)).toEqual(comparable(definitionOf(root, "Agent") as never));
    expect(spawned.parameters).toBe(definitionOf(root, "Agent")?.parameters);
  });

  it("a child refuses schedule at execute, before anything else", async () => {
    setup();
    const spawns: unknown[] = [];
    const agentTool = definitionOf(nestedMap("all", spawns), "Agent");
    const result = await (agentTool as never as {
      execute: (id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    }).execute("call-1", { prompt: "go", description: "d", subagent_type: "general-purpose", schedule: "5m" }, undefined, undefined, { cwd: tmpDir, modelRegistry: {} });
    expect(result.content[0].text).toBe(
      'Scheduling is available only from the main session: a subagent cannot register a scheduled job. Omit "schedule" to start this agent now.',
    );
    expect(result.isError).toBe(true);
    expect(spawns).toHaveLength(0);
  });

  it("a disallowed type is refused at execute with the allowed list, and nothing spawns", async () => {
    setup();
    const spawns: unknown[] = [];
    const agentTool = definitionOf(nestedMap(["general-purpose"], spawns), "Agent");
    const result = await (agentTool as never as {
      execute: (id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown) => Promise<{ content: { text: string }[] }>;
    }).execute("call-1", { prompt: "go", description: "d", subagent_type: "Explore" }, undefined, undefined, { cwd: tmpDir, modelRegistry: {} });
    expect(result.content[0].text).toContain('Nested agent type "Explore" is not allowed for this parent. Allowed: general-purpose.');
    expect(spawns).toHaveLength(0);
  });

  it("an unknown type is refused at execute with the branch's available list", async () => {
    setup();
    const spawns: unknown[] = [];
    const agentTool = definitionOf(nestedMap("all", spawns), "Agent");
    const result = await (agentTool as never as {
      execute: (id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown) => Promise<{ content: { text: string }[] }>;
    }).execute("call-1", { prompt: "go", description: "d", subagent_type: "no-such-agent" }, undefined, undefined, { cwd: tmpDir, modelRegistry: {} });
    expect(result.content[0].text).toContain('Unknown or disabled nested agent type: "no-such-agent". Available:');
    expect(result.content[0].text).toContain("general-purpose");
    expect(spawns).toHaveLength(0);
  });

  it("a child without allowed_subagents declares only the messaging pair", () => {
    setup();
    const child = nested(undefined, []);
    expect(child.map((tool) => tool.name)).toEqual(["ListAgents", "SendMessage"]);
  });

  it("the schema's params stay inferred, not widened to TSchema", () => {
    // A spec typed with a bare TSchema collapses Static to unknown and this stops
    // compiling; the runtime assertion keeps the test meaningful either way.
    expectTypeOf<Static<AgentToolParams>["prompt"]>().toEqualTypeOf<string>();
    expectTypeOf<Static<AgentToolParams>["subagent_type"]>().toEqualTypeOf<string>();
    const schema = Type.Object({ prompt: Type.String() });
    expect(Object.keys(schema.properties)).toEqual(["prompt"]);
  });
});
