/**
 * agent-id-resolution.test.ts — a caller-supplied agent id may be a unique
 * prefix of at least 4 characters, on every surface that takes one.
 *
 * The ids a human and a model read are the 8-character prefixes the transcript
 * prints, so an exact-only lookup made the printed id unusable. The resolver
 * lives on the manager; each surface resolves, then applies its own rule — steering
 * is open, resuming stays with the owner. Exact ids keep their old meaning, an
 * ambiguous prefix is refused with its candidates named, and `getRecord` stays
 * the exact identity lookup.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { canResume, endedParentText, notFoundText } from "../src/agent-access.js";
import { ambiguousAgentIdText, idPrefixNote, resolveAgentRecord } from "../src/agent-id.js";
import { AgentManager } from "../src/agent-manager.js";
import { runAgent, setDefaultMaxTurns } from "../src/agent-runner.js";
import { type EventBus, registerRpcHandlers, type SpawnCapable } from "../src/cross-extension-rpc.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.js";
import type { AgentRecord } from "../src/types.js";
import { agentIdOf, MANAGER_KEY, makePi, pendingRun, spawnCtx, textOf } from "./helpers/subagents-harness.js";

/** Two ids that share a 5-character prefix, so `065a8` is genuinely ambiguous. */
const A_ID = "065a8d25-aaaa-4aaa-8aaa-000000000001";
const B_ID = "065a8e11-bbbb-4bbb-8bbb-000000000002";
/** An id whose 4-character prefix is already unique. */
const C_ID = "7f3c21aa-cccc-4ccc-8ccc-000000000003";

function record(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    type: "general-purpose",
    description: `agent ${id}`,
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  };
}

function managerWith(records: AgentRecord[]): AgentManager {
  const manager = new AgentManager();
  manager.adoptInterrupted(records);
  return manager;
}

describe("AgentManager.resolveRecord", () => {
  const a = record(A_ID, { description: "scan deps", type: "Explore" });
  const b = record(B_ID, { description: "run tests" });
  const c = record(C_ID, { description: "third" });
  let manager: AgentManager;

  beforeEach(() => {
    manager = managerWith([a, b, c]);
  });

  it("resolves an exact id unchanged", () => {
    expect(manager.resolveRecord(A_ID)).toEqual({ record: a });
  });

  it("resolves a unique 8-character prefix", () => {
    expect(manager.resolveRecord(A_ID.slice(0, 8))).toEqual({ record: a });
  });

  it("resolves a unique 4-character prefix", () => {
    expect(manager.resolveRecord(C_ID.slice(0, 4))).toEqual({ record: c });
  });

  it("refuses a 3-character prefix", () => {
    expect(manager.resolveRecord(C_ID.slice(0, 3))).toBeUndefined();
  });

  it("refuses an ambiguous prefix and names both candidates in the error", () => {
    const resolved = manager.resolveRecord("065a8");
    expect(resolved && "ambiguous" in resolved ? resolved.ambiguous : []).toEqual([a, b]);

    const text = ambiguousAgentIdText("065a8", [a, b]);
    expect(text).toContain("065a8d25");
    expect(text).toContain("065a8e11");
    expect(text).toContain("scan deps");
    expect(text).toContain("run tests");
    expect(text).toContain("Use more characters");
  });

  it("matches case-insensitively after trimming", () => {
    expect(manager.resolveRecord(`  ${A_ID.slice(0, 8).toUpperCase()}  `)).toEqual({ record: a });
    expect(manager.resolveRecord(C_ID.slice(0, 4).toUpperCase())).toEqual({ record: c });
  });

  it("keeps getRecord an exact identity lookup", () => {
    expect(manager.getRecord(A_ID.slice(0, 8))).toBeUndefined();
    expect(manager.getRecord(A_ID)).toBe(a);
  });
});

// #365: a miss for a query too short to be an id prefix says so, so a model that
// abbreviated an id to three characters is told why nothing resolved.
describe("idPrefixNote", () => {
  const note = " An id prefix needs at least 4 characters.";

  it("notes a query shorter than the prefix floor, and nothing at or above it", () => {
    expect(idPrefixNote("a")).toBe(note);
    expect(idPrefixNote("abc")).toBe(note);
    // A 4-character query is a legal prefix: a miss is a miss, not a length problem.
    expect(idPrefixNote("abcd")).toBe("");
    expect(idPrefixNote(A_ID)).toBe("");
  });

  it("notes a padded short query by its trimmed length", () => {
    expect(idPrefixNote("  abc  ")).toBe(note);
    expect(idPrefixNote("  abcd  ")).toBe("");
  });

  it("says nothing for an empty or blank query", () => {
    expect(idPrefixNote("")).toBe("");
    expect(idPrefixNote("   ")).toBe("");
    expect(idPrefixNote("\n\t")).toBe("");
  });

  it("lands in the not-found text every surface answers with", () => {
    expect(notFoundText("abc")).toContain(`it exited.${note} Nothing was delivered.`);
    expect(notFoundText("abcd")).not.toContain("An id prefix needs at least");
    expect(notFoundText("")).not.toContain("An id prefix needs at least");
  });
});

describe("resume ownership", () => {
  it("lets only the owner resume a settled record", () => {
    const child = record(B_ID, { parentAgentId: "parent-2", description: "other child" });
    expect(canResume(child, { agentId: "parent-1" })).toBe(false);
    expect(canResume(child, { agentId: "parent-2" })).toBe(true);
    expect(canResume(child, "main")).toBe(false);
    expect(canResume(record(A_ID), "main")).toBe(true);
  });

  it("treats an absent sender as the human at a UI surface, who may always resume", () => {
    expect(canResume(record(A_ID), undefined)).toBe(true);
    expect(canResume(record(A_ID, { parentAgentId: "parent-2" }), undefined)).toBe(true);
  });

  // Decision 3: a child never runs while its parent is finished. `canResume` lets the UI through without an owner,
  // so this is the check the human's resume takes before it, and the notice names the parent to go through instead.
  it("refuses the UI's resume of a nested record once its parent has ended, naming the parent", () => {
    const parent = record("parent-2", { description: "orchestrator" });
    const child = record(B_ID, { parentAgentId: "parent-2", description: "other child" });
    expect(endedParentText(child, parent)).toBeUndefined();

    parent.status = "completed";
    const refusal = endedParentText(child, parent) ?? "";
    expect(refusal).toContain('Agent "general-purpose" (id ' + B_ID + ') is nested under "parent-2"');
    expect(refusal).toContain("only its parent can continue it, and that parent has finished");
    expect(refusal).toContain('Send your instruction to "parent-2" instead');

    // A parent with no record left cannot be resumed at all, so nothing can continue the child.
    const gone = endedParentText(child, undefined) ?? "";
    expect(gone).toContain("is nested under parent-2, whose run ended and whose record is gone");
    expect(gone).toContain("Start a new Agent if its work is still needed");

    // A top-level record has no parent to defer to: its resume stays the UI's.
    expect(endedParentText(record(A_ID), undefined)).toBeUndefined();
  });
});

/** An in-process bus, the shape the RPC handlers register on. */
function createEventBus(): EventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(handler);
      return () => { listeners.get(event)?.delete(handler); };
    },
    emit(event, data) {
      for (const handler of listeners.get(event) ?? []) handler(data);
    },
  };
}

function nestedManager(records: AgentRecord[]): NestedAgentManager {
  return {
    spawn: () => "",
    deliver: vi.fn(async () => "delivered" as const),
    refusalOf: () => undefined,
    getRecord: (id: string) => records.find((candidate) => candidate.id === id),
    resolveRecord: (idOrPrefix: string) => resolveAgentRecord(records, idOrPrefix),
    isDraining: () => false,
    listAgents: () => records,
    sendToMain: () => "Message handed to the main session.",
  };
}

function nestedTool(records: AgentRecord[], parentAgentId: string, name: string) {
  const manager = nestedManager(records);
  const tool = createNestedSubagentTools({
    manager,
    root: manager,
    pi: {} as never,
    parentAgentId,
    depth: 1,
    maxSubagentDepth: 2,
    allowedSubagents: "all",
    configCwd: process.cwd(),
  }).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`the nested set has no ${name}`);
  return { tool, manager };
}

const nestedCtx = () => ({
  cwd: process.cwd(),
  model: undefined,
  modelRegistry: { find: () => undefined, getAvailable: () => [], getAll: () => [] },
  sessionManager: { getSessionId: () => "child-session" },
});

describe("nested SendMessage", () => {
  const child = record(A_ID, { parentAgentId: "parent-1", description: "scan deps" });
  const sibling = record(B_ID, { parentAgentId: "parent-2", description: "other parent's child" });

  it("delivers to the agent a prefix names", async () => {
    const { tool, manager } = nestedTool([child, sibling], "parent-1", "SendMessage");
    const result = await tool.execute("tc", { to: A_ID.slice(0, 8), message: "go on" }, undefined, undefined, nestedCtx() as never);

    expect(result.isError).toBe(false);
    // No usage callback: the manager reads its own records' sessions and folds each delta itself.
    expect(manager.deliver).toHaveBeenCalledWith(A_ID, "go on", { from: "parent-1", fromId: "parent-1", sender: { agentId: "parent-1" } });
  });
});

describe("RPC stop", () => {
  function rpcHarness(records: AgentRecord[]) {
    const events = createEventBus();
    const abort = vi.fn(() => true);
    const manager: SpawnCapable = {
      spawn: () => ({ id: "" }),
      resolveRecord: (idOrPrefix) => resolveAgentRecord(records, idOrPrefix),
      abort,
      consumeResult: () => true,
      steer: async () => "delivered",
    };
    registerRpcHandlers({ events, pi: {}, getCtx: () => ({}), manager });
    return { events, abort };
  }

  it("stops the agent a prefix names, not the prefix", async () => {
    const { events, abort } = rpcHarness([record(A_ID, { description: "scan deps" })]);
    const reply = vi.fn();
    events.on("subagents:rpc:stop:reply:req-1", reply);
    events.emit("subagents:rpc:stop", { requestId: "req-1", agentId: A_ID.slice(0, 8) });

    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    expect(reply).toHaveBeenCalledWith({ success: true });
    expect(abort).toHaveBeenCalledWith(A_ID, "stop", "rpc");
  });

  it("replies an error naming both candidates instead of throwing on an ambiguous prefix", async () => {
    const { events, abort } = rpcHarness([
      record(A_ID, { description: "scan deps" }),
      record(B_ID, { description: "run tests" }),
    ]);
    const reply = vi.fn();
    events.on("subagents:rpc:stop:reply:req-2", reply);
    events.emit("subagents:rpc:stop", { requestId: "req-2", agentId: "065a8" });

    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    const [envelope] = reply.mock.calls[0] as [{ success: boolean; error?: string }];
    expect(envelope.success).toBe(false);
    expect(envelope.error).toContain("065a8d25");
    expect(envelope.error).toContain("065a8e11");
    expect(abort).not.toHaveBeenCalled();
  });
});

describe("main tools", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;
  let tools: ReturnType<typeof makePi>["tools"];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-id-resolution-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-id-resolution-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    process.chdir(cwd);
    // A never-resolving run keeps the record running, so the report is the polling shape.
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const root = makePi();
    tools = root.tools;
    subagentsExtension(root.pi);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    setDefaultMaxTurns(undefined);
    vi.mocked(runAgent).mockReset();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("delivers to the agent a prefix names, not to the prefix", async () => {
    const spawned = await tools.get("Agent")!.execute(
      "spawn-tc",
      { prompt: "go", description: "scan deps", subagent_type: "general-purpose" },
      undefined, undefined, spawnCtx(cwd),
    );
    const id = agentIdOf(spawned);
    const manager = (globalThis as Record<symbol, unknown>)[MANAGER_KEY] as AgentManager;

    const sent = await tools.get("SendMessage")!.execute(
      "send-tc",
      { to: id.slice(0, 8), message: "go on" },
      undefined, undefined, spawnCtx(cwd),
    );

    expect((sent as { isError?: boolean }).isError).toBe(false);
    expect(manager.getRecord(id)?.pendingSteers).toEqual([{ text: "go on", from: "main" }]);
  });

  /** The live root's manager, the way a nested child reaches it. */
  function rootManager(): AgentManager {
    const impl = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:impl")] as
      | { root(): { manager: AgentManager } }
      | undefined;
    if (!impl) throw new Error("the extension published no impl route");
    return impl.root().manager;
  }

  it("refuses a SendMessage prefix that names two hand-overs, naming both", async () => {
    const manager = rootManager();
    manager.beginAdoption(A_ID);
    manager.beginAdoption(B_ID);

    const sent = await tools.get("SendMessage")!.execute(
      "send-tc",
      { to: "065a8", message: "go on" },
      undefined, undefined, spawnCtx(cwd),
    );

    expect((sent as { isError?: boolean }).isError).toBe(true);
    expect(textOf(sent)).toContain("matches 2 agents handing over");
    expect(textOf(sent)).toContain("065a8d25");
    expect(textOf(sent)).toContain("065a8e11");
  });

  it("parks a SendMessage prefix on the adopting id, not on the prefix", async () => {
    const manager = rootManager();
    manager.beginAdoption(A_ID);

    const sent = await tools.get("SendMessage")!.execute(
      "send-tc",
      { to: A_ID.slice(0, 8), message: "go on" },
      undefined, undefined, spawnCtx(cwd),
    );

    // "held" is the adoption window's outcome: the text is parked for the id the
    // hand-over will adopt. A prefix key parks nowhere and reports not-found.
    expect((sent as { isError?: boolean }).isError).toBe(false);
    expect(sent.details.sendOutcome).toBe("held");
  });

  it("refuses a SendMessage prefix that names two agents, and delivers nothing", async () => {
    const manager = (globalThis as Record<symbol, unknown>)[MANAGER_KEY] as {
      listAgents(): AgentRecord[];
    };
    // Two real spawns, renamed onto a shared 5-character prefix: the resolver is the
    // only thing under test here, and two agents spawned in the same millisecond are
    // the case a prefix has to refuse rather than guess.
    for (const description of ["scan deps", "run tests"]) {
      await tools.get("Agent")!.execute(
        "spawn-tc",
        { prompt: "go", description, subagent_type: "general-purpose" },
        undefined, undefined, spawnCtx(cwd),
      );
    }
    const [first, second] = manager.listAgents();
    first.id = A_ID;
    second.id = B_ID;

    const sent = await tools.get("SendMessage")!.execute(
      "send-tc",
      { to: "065a8", message: "go on" },
      undefined, undefined, spawnCtx(cwd),
    );

    expect((sent as { isError?: boolean }).isError).toBe(true);
    expect(textOf(sent)).toContain("065a8d25");
    expect(textOf(sent)).toContain("065a8e11");
    expect(first.pendingSteers).toBeUndefined();
    expect(second.pendingSteers).toBeUndefined();
  });
});
