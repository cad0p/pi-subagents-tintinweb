/**
 * status-note-wiring.test.ts — proves the status note actually reaches the
 * PARENT through the real handlers, not just that getStatusNote() returns a
 * string. Drives the registered `Agent` tool, then renders the same completion
 * notification the parent receives, for a turn-limit abort and a user stop.
 */
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { setQuietMs } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension, { formatTaskNotification } from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { MANAGER_KEY, makePi, pendingRun, settledRecord, textOf } from "./helpers/subagents-harness.js";

setQuietMs(20);

// The RPC channels are registered on the first bound session_start (#142), so a
// test that drives them must fire it first — as a real session always does. A
// sessionId-less ctx makes startScheduler short-circuit (no filesystem touch).
async function bind(lifecycle: Map<string, any>) {
  const bindCtx = ctx();
  bindCtx.sessionManager.getSessionId = vi.fn(() => undefined) as unknown as () => string; // the absent id is the point
  await lifecycle.get("session_start")({}, bindCtx);
}

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: "/tmp",
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as unknown as ExtensionContext;
}

/** The settled record's completion notification, as the parent receives it. */
function notificationOf(id: string): string {
  const manager = (globalThis as Record<symbol, { getRecord(id: string): AgentRecord | undefined }>)[MANAGER_KEY];
  const record = manager.getRecord(id);
  if (!record) throw new Error(`record ${id} should still be listed`);
  return formatTaskNotification(record, { failurePreviewMaxChars: 65536 }, false);
}

describe("status note reaches the parent through the real handlers", () => {
  afterEach(() => vi.restoreAllMocks());

  it("background turn-limit abort → the notification flags an incomplete outcome", async () => {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "partial work so far",
      session: { dispose: vi.fn(), agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }), sessionManager: { getSessionId: () => "child-session", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as unknown as AgentSession,
      aborted: true, // hard turn-limit abort
      steered: false,
    });
    const { pi, tools } = makePi();
    subagentsExtension(pi);

    const spawn = await tools.get("Agent").execute(
      "tc1",
      { prompt: "go", description: "d", subagent_type: "general-purpose" },
      undefined, undefined, ctx(),
    );
    const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
    expect(id, "spawn should surface an agent id").toBeTruthy();
    // Let the mocked run settle so the record reaches its terminal status.
    await settledRecord(id as string);

    const out = notificationOf(id as string);
    expect(out).toContain("hit the turn limit");      // getStatusNote("aborted") is wired in
    expect(out).toContain("partial work so far");     // partial result still delivered
    expect(out).not.toContain("STOPPED BY THE USER"); // not mislabelled as a user stop
  });

  it("background RPC stop → the notification names another extension as the stopper (not completed)", async () => {
    // A background agent that never settles on its own — only a stop ends it.
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));
    const { pi, tools, busHandlers, lifecycle } = makePi();
    subagentsExtension(pi);
    await bind(lifecycle); // register RPC channels via session_start (#142)

    const spawn = await tools.get("Agent").execute(
      "tc2",
      { prompt: "go", description: "d", subagent_type: "general-purpose" },
      undefined, undefined, ctx(),
    );
    const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
    expect(id, "background spawn should surface an agent id").toBeTruthy();

    // Another extension stops it over the RPC: manager.abort, as the viewer's stop key, but the note names the RPC.
    busHandlers.get("subagents:rpc:stop")?.({ requestId: "r1", agentId: id });

    const out = notificationOf(id as string);
    expect(out).toContain("STOPPED BY ANOTHER EXTENSION (subagents:rpc:stop)");
    expect(out).not.toContain("THE USER");
    expect(out).toContain("the task was NOT finished");
    expect(out).not.toContain("Done"); // not surfaced as a normal completion
  });

  it("the errored-wrap note reaches the parent in the notification, for a record the runAgent mock produces (#194)", async () => {
    // The mock writes the cap fields the settle path sets (it does not run that path), then fails the run.
    vi.mocked(runAgent).mockImplementation(async () => {
      const manager = (globalThis as Record<symbol, { listAgents(): AgentRecord[] }>)[MANAGER_KEY];
      const record = manager.listAgents().at(-1);
      if (!record) throw new Error("the running record should be listed");
      record.capMinutes = 2;
      record.limitReason = "time";
      record.timeLimit = "wrapped";
      return { responseText: "", session: { dispose: vi.fn(), agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }), sessionManager: { getSessionId: () => "child-session", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as unknown as AgentSession, aborted: false, steered: false, failure: "provider down" };
    });
    const { pi, tools } = makePi();
    subagentsExtension(pi);

    const spawn = await tools.get("Agent").execute(
      "tc1",
      { prompt: "go", description: "d", subagent_type: "general-purpose" },
      undefined, undefined, ctx(),
    );
    const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
    expect(id, "spawn should surface an agent id").toBeTruthy();
    await settledRecord(id as string);

    const out = notificationOf(id as string);
    expect(out).toContain("errored while wrapping up for the 2 min time limit; the report was not written");
    expect(out).toContain("provider down");
    expect(out).not.toContain("wrapped up");
  });
});
