/**
 * clear-completed-wiring.test.ts — reproduces issue #108 end-to-end through the
 * REAL session lifecycle handlers.
 *
 * Bug: a background agent that has COMPLETED but whose result the LLM hasn't read
 * yet (resultConsumed=false) was wiped by clearCompleted() on session_start /
 * session_before_switch, so the next read found nothing. The fix makes both
 * handlers call clearCompleted(true), preserving unread records (the 10-minute
 * timer evicts them later). Since #302 the read surfaces are the roster and the
 * RPC `consume` verb, so the record itself is what these tests inspect.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { setQuietMs } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { MANAGER_KEY, settledRecord, textOf } from "./helpers/subagents-harness.js";

setQuietMs(20);

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>(); // pi.on(...) — session_start, session_before_switch, session_shutdown
  const events = new Map<string, any>(); // pi.events.on(...) — subagents:rpc:*, etc.
  const pi = {
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: {
      emit: vi.fn(),
      on: vi.fn((event: string, handler: any) => {
        events.set(event, handler);
        return vi.fn();
      }),
    },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle, events };
}

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: process.cwd(),
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}


/** The manager registry this activation published. */
function recordOf(id: string): AgentRecord | undefined {
  const manager = (globalThis as Record<symbol, { getRecord(id: string): AgentRecord | undefined } | undefined>)[MANAGER_KEY];
  return manager?.getRecord(id);
}

// Spawn a real background agent and drive it to status "completed" with
// resultConsumed=false (only a read surface sets that flag for background).
async function spawnCompletedBackgroundAgent(tools: Map<string, any>): Promise<string> {
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "THE-RESULT-PAYLOAD",
    session: { dispose: vi.fn(), agent: { state: { isStreaming: false }, hasQueuedMessages: () => false, peekQueuedMessages: () => [] }, clearQueue: () => ({ steering: [], followUp: [] }), sessionManager: { getSessionId: () => "child-session", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as any,
    aborted: false,
    steered: false,
  });
  const spawn = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "Review monero_en.rs in depth", subagent_type: "general-purpose" },
    undefined,
    undefined,
    ctx(),
  );
  const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
  expect(id, "background spawn should surface an agent id").toBeTruthy();
  await settledRecord(id as string);
  return id as string;
}

describe("issue #108: unread completed background agents survive session events", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    // Hermetic cwd + global dir, scheduling off, so session_start doesn't spin a
    // scheduler or touch the dev's filesystem — isolates the clearCompleted path.
    tmpDir = mkdtempSync(join(tmpdir(), "pi-108-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-108-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("session_before_switch (user switches sessions) does NOT wipe the unread result", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    // The exact #108 trigger: a session switch fires before the LLM read the result.
    await lifecycle.get("session_before_switch")?.();

    const record = recordOf(id);
    expect(record, "an unread settled record survives a session switch").toBeDefined();
    expect(record?.result).toContain("THE-RESULT-PAYLOAD");
    expect(textOf(await tools.get("ListAgents").execute("tc-read", {}, undefined, undefined, ctx()))).toContain("THE-RESULT-PAYLOAD");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("session_start (/resume) does NOT wipe the unread result", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    await lifecycle.get("session_start")?.({}, ctx());

    expect(recordOf(id), "an unread settled record survives a resume").toBeDefined();
    expect(textOf(await tools.get("ListAgents").execute("tc-read", {}, undefined, undefined, ctx()))).toContain("THE-RESULT-PAYLOAD");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("once consumed, a session switch DOES evict it — the fix stays surgical, no leak", async () => {
    const { pi, tools, lifecycle, events } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    // A caller that already showed the model the result marks it read over the RPC verb.
    await lifecycle.get("session_start")?.({}, ctx());
    await events.get("subagents:rpc:consume")?.({ requestId: "c1", agentId: id });
    expect(recordOf(id)?.resultConsumed).toBe(true);

    // Now a session switch SHOULD clean it up (consumed records are not preserved).
    await lifecycle.get("session_before_switch")?.();

    expect(recordOf(id), "a consumed settled record is evicted").toBeUndefined();
    expect(textOf(await tools.get("ListAgents").execute("tc-read2", {}, undefined, undefined, ctx()))).not.toContain(id);

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });
});
