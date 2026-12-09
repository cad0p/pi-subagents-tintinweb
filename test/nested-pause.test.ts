import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type ExtensionContext, type SessionEntry, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentRecord } from "../src/agent-id.js";
import { AgentManager, setQuietMs } from "../src/agent-manager.js";
import { createTaskStopTool, resolveStopTarget } from "../src/agent-stop.js";
import { listSubagentWork } from "../src/background-work.js";
import { replayLedger } from "../src/ledger.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { getStatusNote } from "../src/status-note.js";
import { finishedStatus } from "../src/ui/agent-display.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(), createChildSession: vi.fn(actual.createChildSession) };
});

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { attachSessionLifecycle, type ChildSessionSettings, createChildSession, type RunOptions, resumeAgent, runAgent } from "../src/agent-runner.js";

// Settles wait a quiet window; a few ms keeps the suite fast (production keeps 1000 ms).
setQuietMs(20);

const mockPi = {} as unknown as Parameters<AgentManager["spawn"]>[0];
const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as unknown as ExtensionContext;
const theme: Theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as Theme;

const mockSession = (sessionManager?: unknown) => ({
  getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
  dispose: vi.fn(),
  subscribe: () => () => {},
  sessionId: "child-session-id",
  isStreaming: false,
  agent: { state: { isStreaming: false }, hasQueuedMessages: () => false },
  clearQueue: () => ({ steering: [], followUp: [] }),
  sendCustomMessage: () => Promise.resolve(),
  prompt: vi.fn(() => Promise.resolve()),
  sessionManager: sessionManager ?? { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] },
}) as unknown as AgentSession;

/** Host a child the way the runner does: settings first, then the session with its lifecycle. */
const hostChild = (opts: RunOptions, session: AgentSession) => {
  opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
  opts.onSessionCreated?.(session, attachSessionLifecycle(session));
};

/** A run that completes at once. */
const resolvedRun = (session: AgentSession = mockSession()) =>
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
    hostChild(opts, session);
    return { responseText: "done", session, aborted: false, steered: false } as unknown as Awaited<ReturnType<typeof runAgent>>;
  });

/** A run that never settles until its signal aborts, like a live child. */
const hangingRun = (session: AgentSession = mockSession()) =>
  vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
    hostChild(opts, session);
    return new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }) as never;
  });

let manager: AgentManager;
let root: string;

/** A child session backed by a real file, so a resume can reopen it and a removal can unlink it. */
const sessionWithFile = (): { session: AgentSession; file: string } => {
  const sessionManager = SessionManager.create(root, join(root, "sessions"));
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
  return { session: mockSession(sessionManager), file: sessionManager.getSessionFile()! };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nested-pause-"));
  manager = new AgentManager();
});

afterEach(async () => {
  await manager.dispose(false);
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createChildSession).mockReset();
  rmSync(root, { recursive: true, force: true });
});

/** A parent that runs to completion at once, plus a child that hangs until it is ended. */
const parentAndChild = async (parentSession: AgentSession = mockSession(), childSession: AgentSession = mockSession()) => {
  resolvedRun(parentSession);
  const parent = manager.spawn(mockPi, ctx, "general-purpose", "p", { description: "p" });
  hangingRun(childSession);
  const child = manager.spawn(mockPi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
  await manager.getRecord(parent)!.promise;
  await manager.getRecord(child)!.promise?.catch(() => {});
  return { parent, child };
};

describe("nested pause — a parent's end pauses its children", () => {
  it("an explicit stop of a parent kills its subtree transitively", async () => {
    hangingRun();
    const l1 = manager.spawn(mockPi, ctx, "general-purpose", "p", { description: "l1" });
    const l2 = manager.spawn(mockPi, ctx, "general-purpose", "c", { description: "l2", parentAgentId: l1, depth: 2 });
    const l3 = manager.spawn(mockPi, ctx, "general-purpose", "g", { description: "l3", parentAgentId: l2, depth: 3 });

    manager.abort(l1);
    await manager.getRecord(l1)!.promise;
    await manager.getRecord(l2)!.promise?.catch(() => {});
    await manager.getRecord(l3)!.promise?.catch(() => {});

    for (const id of [l2, l3]) {
      expect(manager.getRecord(id)).toMatchObject({ status: "stopped", ownerAborted: true, endedBy: "stop" });
    }
    expect(manager.getRecord(l1)!.result).toContain(`stopped with parent: ${l2}`);
  });

  it("abortAll kills the subtree and marks the settles as a shutdown stop", async () => {
    const appendEntry = vi.fn();
    const pi = { appendEntry } as unknown as Parameters<AgentManager["spawn"]>[0];
    hangingRun();
    const l1 = manager.spawn(pi, ctx, "general-purpose", "p", { description: "l1" });
    const l2 = manager.spawn(pi, ctx, "general-purpose", "c", { description: "l2", parentAgentId: l1, depth: 2 });

    expect(manager.abortAll()).toBe(2);
    await manager.getRecord(l2)!.promise?.catch(() => {});

    expect(manager.getRecord(l2)).toMatchObject({ status: "stopped", endedBy: "stop" });
    expect(appendEntry).toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: l2, shutdown: true }));
  });

  it("a normal completion, a failed run and a turn-limit abort each pause their running child", async () => {
    for (const end of ["completed", "error", "aborted"] as const) {
      manager = new AgentManager();
      vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, opts) => {
        const session = mockSession();
        hostChild(opts, session);
        if (end === "error") throw new Error("boom");
        return { responseText: "done", session, aborted: end === "aborted", steered: false } as unknown as Awaited<ReturnType<typeof runAgent>>;
      });
      const parent = manager.spawn(mockPi, ctx, "general-purpose", "p", { description: "p" });
      hangingRun();
      const child = manager.spawn(mockPi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });

      await manager.getRecord(parent)!.promise;
      await manager.getRecord(child)!.promise?.catch(() => {});

      expect(manager.getRecord(parent)!.status).toBe(end);
      expect(manager.getRecord(child)).toMatchObject({ status: "stopped", endedBy: "pause" });
      expect(manager.getRecord(child)!.resultDelivered).toBeFalsy();
      expect(manager.getRecord(child)!.ownerAborted).toBeUndefined();
      await manager.dispose(false);
    }
  });

  it("a paused child is fully settled and torn down, and is not listed as background work", async () => {
    const { parent, child } = await parentAndChild();
    const record = manager.getRecord(child)!;

    expect(record).toMatchObject({ settled: true, status: "stopped", endedBy: "pause" });
    expect(record.session).toBeUndefined();
    expect(record.sessionSnapshot).toBeDefined();
    expect(manager.hasRunning()).toBe(false);

    // The parent is still listed as background work; the paused child is not listed under its own key, which is
    // what would park a resumed parent in `waiting` on a child it has to continue itself.
    const source = { listAgents: () => manager.listAgents() };
    const parentKey = manager.getRecord(parent)!.spawnerSessionId!;
    const childKey = record.spawnerSessionId!;
    expect(parentKey).toBeDefined();
    expect(childKey).toBeDefined();
    expect(listSubagentWork(source, { sessionId: parentKey, sessionIds: [parentKey] }).map((item) => item.id)).toEqual([parent]);
    expect(listSubagentWork(source, { sessionId: childKey, sessionIds: [childKey] })).toEqual([]);
  });
});


describe("nested pause — continuing a paused child", () => {
  it("the nested SendMessage tool continues a paused child, then steers the resumed run", async () => {
    const { child } = await parentAndChild();
    const resumed = mockSession();
    const sendCustomMessage = vi.fn(() => Promise.resolve());
    Object.assign(resumed, { sendCustomMessage });
    vi.mocked(createChildSession).mockResolvedValueOnce(resumed);
    // The resumed run stays live, so the second call is a steer of a running run.
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}) as never);
    const tools = createNestedSubagentTools({
      manager,
      root: manager,
      pi: mockPi,
      parentAgentId: manager.getRecord(child)!.parentAgentId!,
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: "all",
      configCwd: "/tmp",
    });
    const send = tools.find((tool) => tool.name === "SendMessage")!;

    const first = await send.execute("call-1", { to: child, message: "continue" });
    expect(first.content[0].text).toContain("resumed");
    expect(manager.getRecord(child)!.status).toBe("running");
    expect(manager.getRecord(child)!.endedBy).toBeUndefined();

    const ownerId = manager.getRecord(child)!.parentAgentId!.slice(0, 8);
    const second = await send.execute("call-2", { to: child, message: "more" });
    expect(second.content[0].text).toContain("Message sent");
    // The nested twin's own owner is the sender, and the message is a custom frame, never the owner's turn.
    expect(sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "pi-subagents-message",
        content: `<cross-session-message from="${ownerId}">\nmore\n</cross-session-message>`,
        display: true,
        details: { from: ownerId, batch: expect.any(String) },
      }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    expect(manager.getRecord(child)!.session!.prompt).not.toHaveBeenCalled();
  });

  it("marking a paused child's result consumed does not deliver it", async () => {
    const { child } = await parentAndChild();
    const record = manager.getRecord(child)!;
    // The marks an RPC caller sets; a paused child's result is partial, so it must stay undelivered until
    // its parent takes it (the parent's removal carries it, see `removeSubtree`).
    record.resultConsumed = true;
    expect(record.resultConsumed).toBe(true);
    expect(record.resultDelivered).toBeFalsy();
  });

  it("a paused child reads PAUSED, not STOPPED BY THE USER, at any age", async () => {
    const { child } = await parentAndChild();
    const record = manager.getRecord(child)!;
    expect(getStatusNote(record)).toContain("PAUSED");
    expect(getStatusNote(record)).not.toContain("STOPPED BY THE USER");
    expect(finishedStatus(record, theme).statusText).toBe(" paused");
    // The same string ten minutes later: no age, no elapsed suffix.
    expect(finishedStatus({ ...record, completedAt: record.completedAt! + 600_000 }, theme).statusText).toBe(" paused");
  });

  it("a reload drain leaves a running record running, and a paused child's DTO carries its flag", async () => {
    const { child } = await parentAndChild();
    hangingRun();
    const live = manager.spawn(mockPi, ctx, "general-purpose", "l", { description: "live" });

    const handover = manager.beginDrain([], undefined);

    expect(manager.getRecord(live)!.status).toBe("running");
    // The paused subtree is idle, so it moves with the hand-over, and its flag rides the DTO.
    const moved = handover.idleItems().flatMap((item) => item.dto);
    expect(moved.find((dto) => dto.id === child)?.endedBy).toBe("pause");
  });
});

  it("a pause writes its cause into the child's spawn entry and no settle entry (#298)", async () => {
    // The ledger entries are written from the completion surface, so this manager needs one.
    manager = new AgentManager(() => {});
    const appendEntry = vi.fn();
    const pi = { appendEntry } as unknown as Parameters<AgentManager["spawn"]>[0];
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(pi, ctx, "general-purpose", "p", { description: "p" });
    hangingRun(childSession.session);
    const child = manager.spawn(pi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(child)!.promise?.catch(() => {});

    expect(manager.getRecord(child)!.endedBy).toBe("pause");
    // No settle entry: the open spawn entry is what keeps the child resumable.
    expect(appendEntry).not.toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: child }));
    // Rewritten with the cause, so a crash recovery reports a pause rather than a crash victim.
    const writes = appendEntry.mock.calls.filter(([type, data]) => type === "subagent-spawned" && (data as { id: string }).id === child);
    expect(writes.map(([, data]) => (data as { endedBy?: string }).endedBy)).toEqual([undefined, "pause"]);

    // The real write order, replayed: the parent's settle is written before the child's rewrite, and the recovery
    // still names the end that paused it (#298 review F2).
    const entries = appendEntry.mock.calls.map(([customType, data]) => ({ type: "custom", customType, data }) as unknown as SessionEntry);
    const [paused] = replayLedger(entries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: Date.now(),
    });
    expect(paused).toMatchObject({ id: child, endedBy: "pause", pausedBy: { parentId: parent } });
    expect(paused?.pausedBy?.endedAt).toBe(manager.getRecord(parent)!.completedAt);
  });

describe("nested pause — eviction", () => {
  it("eviction takes the paused child only with its parent, and never before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      manager = new AgentManager();
      manager.setAccountedWriter({ appendEntry: () => {} });
      manager.setEvictAfterMinutes(1);
      const parentSession = sessionWithFile();
      const childSession = sessionWithFile();
      resolvedRun(parentSession.session);
      const parent = manager.spawn(mockPi, ctx, "general-purpose", "p", { description: "p" });
      hangingRun(childSession.session);
      const child = manager.spawn(mockPi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
      // The quiet window is a timer: drive it, then let the settle chain land.
      await vi.advanceTimersByTimeAsync(200);
      await manager.getRecord(parent)!.promise;
      await manager.getRecord(child)!.promise?.catch(() => {});
      const childFile = manager.getRecord(child)!.sessionFile!;
      expect(childFile).toBeDefined();
      expect(existsSync(childFile)).toBe(true);

      // Undelivered: the parent is still listed as background work, so nothing is evicted.
      vi.advanceTimersByTime(3 * 60_000);
      expect(manager.getRecord(parent)).toBeDefined();
      expect(manager.getRecord(child)).toBeDefined();

      // Delivered: the next sweep takes parent and paused child together, and unlinks the child's file.
      manager.getRecord(parent)!.resultDelivered = true;
      vi.advanceTimersByTime(60_000);
      expect(manager.getRecord(parent)).toBeUndefined();
      expect(manager.getRecord(child)).toBeUndefined();
      expect(existsSync(childFile)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the parent's second settle leaves an already-paused child alone, in both modes", async () => {
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    const { parent, child } = await parentAndChild(parentSession.session, childSession.session);
    const record = manager.getRecord(child)!;

    // Pause mode: resume the parent and let it finish again.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    await manager.getRecord(parent)!.promise;
    expect(record.endedBy).toBe("pause");
    expect(record.resultDelivered).toBeFalsy();
    expect(manager.getRecord(child)).toBe(record);
    // The pointer is the notification's own section, not part of the parent's result: the latest result never
    // names the paused child, and the notice names it again after every settle, so its owner is not left to
    // re-dispatch the work.
    expect(manager.getRecord(parent)!.result ?? "").not.toContain("paused with parent:");
    expect(manager.pausedChildrenNotice(parent)).toContain(`1 nested child was paused when ${parent} (p)`);
    expect(manager.pausedChildrenNotice(parent)).toContain(`${child} "child"`);

    // Stop mode: resume the parent again, then stop it explicitly. The paused child is not relabelled,
    // not marked delivered and still continuable.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockImplementation((_session, _prompt, callbacks) =>
      new Promise((_resolve, reject) => {
        callbacks?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    expect(await manager.deliver(parent, "again")).toBe("resumed");
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;
    expect(record.endedBy).toBe("pause");
    expect(record.resultDelivered).toBeFalsy();
    expect(record.ownerAborted).toBeUndefined();
    // The second settle names the still-paused child again (#235 S1).
    expect(manager.pausedChildrenNotice(parent)).toContain(`${child} "child"`);
    // The user stopped this parent explicitly, and the same message's report says so: the pointer asks first
    // instead of telling its owner to undo the stop.
    expect(manager.pausedChildrenNotice(parent)).toContain(`Resume ${parent} with SendMessage({ to: "${parent}", message: "continue" }) only if the user asks; they stopped it deliberately.`);
    expect(manager.pausedChildrenNotice(parent)).not.toContain("without asking the user");
    // A model's TaskStop (or an extension's) is deliberate too, but not the user's: the pointer neither resumes on
    // its own nor defers to a user who never acted.
    manager.getRecord(parent)!.stoppedBy = "main";
    expect(manager.pausedChildrenNotice(parent)).toContain(`Resume ${parent} with SendMessage({ to: "${parent}", message: "continue" }) only if its work is needed again; it was stopped deliberately.`);
    expect(manager.pausedChildrenNotice(parent)).not.toContain("the user");
    manager.getRecord(parent)!.stoppedBy = undefined;

    // Still continuable by its parent.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "continued" } as never);
    expect(await manager.deliver(child, "continue")).toBe("resumed");
  });

  it("clearCompleted(true) takes an unconsumed paused child with its consumed parent", async () => {
    const { parent, child } = await parentAndChild();

    // The parent's result was read, the paused child's was not. Only the parent is selected, and its removal must
    // take the child: a lone `removeRecord` would leave it behind with a dangling parent and an open spawn entry.
    manager.getRecord(parent)!.resultConsumed = true;
    expect(manager.getRecord(child)!.resultConsumed).toBeFalsy();
    manager.clearCompleted(true);
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
  });

  it("clearCompleted(true) does not select a consumed paused child, and the parent's removal takes it", async () => {
    const { parent, child } = await parentAndChild();
    const childFile = manager.getRecord(child)!.sessionFile;

    // The parent marked its paused child's partial result consumed, but it stays undelivered.
    manager.getRecord(child)!.resultConsumed = true;
    manager.clearCompleted(true);
    expect(manager.getRecord(child)).toBeDefined();
    expect(manager.getRecord(parent)).toBeDefined();

    // Once the parent is selected, the subtree goes with it.
    manager.getRecord(parent)!.resultConsumed = true;
    manager.clearCompleted(true);
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
    if (childFile) expect(existsSync(childFile)).toBe(false);
  });
});

describe("nested pause — ending a pause (#341)", () => {
  /** A `TaskStop` over this manager's records: main's, or a nested agent's own twin. */
  const taskStop = (caller: "main" | { agentId: string } = "main") =>
    createTaskStopTool({
      records: () => manager.listAgents(),
      caller: () => caller,
      adopting: () => [],
      stop: (id, by) => manager.abort(id, "stop", by),
    });

  const textOf = (result: { content: Array<{ text: string }> }) => result.content[0].text;

  it("TaskStop takes a paused child, and the parent's next settle stops naming it", async () => {
    const { parent, child } = await parentAndChild();
    const record = manager.getRecord(child)!;
    expect(manager.pausedChildrenNotice(parent)).toContain(child);

    const stopped = await taskStop().execute("tc-stop", { task_id: child.slice(0, 8) });
    expect(stopped.isError).toBeFalsy();
    expect(textOf(stopped)).toContain("its pause is cleared");
    // The pause is gone: the record is an ordinary settled stop, and the actor keeps #337's wording.
    expect(record).toMatchObject({ status: "stopped", endedBy: "stop", stoppedBy: "main", resultDelivered: true });
    expect(record.pausedBy).toBeUndefined();
    expect(getStatusNote(record)).toContain("STOPPED BY main WITH TaskStop");

    // No text names it again, and the parent's next end does not bring the pointer back.
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    expect(vi.mocked(resumeAgent).mock.calls.at(-1)![1]).not.toContain(child);
    await manager.getRecord(parent)!.promise;
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    expect(manager.getRecord(parent)!.result ?? "").not.toContain(child);
  });

  it("a paused child that can no longer be resumed is not named, and its pause ends", async () => {
    const { parent, child } = await parentAndChild();
    const record = manager.getRecord(child)!;
    // Nothing to reopen: no session file was reported and the settle captured no entries, which is exactly the
    // case `deliver` refuses. The pause is a promise nobody can act on, so it ends at the first text that asks.
    record.sessionFile = undefined;
    record.memoryEntries = undefined;

    expect(manager.pausedChildrenNotice(parent)).toBe("");
    expect(record).toMatchObject({ endedBy: "stop", resultDelivered: true });
    expect(await manager.deliver(child, "continue")).toBe(false);
    expect(manager.pausedChildrenNotice(parent)).toBe("");

    // The parent's resume note offers no continuation either.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    expect(vi.mocked(resumeAgent).mock.calls.at(-1)![1]).not.toContain(child);
  });

  it("the paused children a text names are the ones both tools resolve and take", async () => {
    const { parent, child } = await parentAndChild();
    const roster = manager.listAgents();

    // What the owner's SendMessage resolves over, and what TaskStop resolves over: the pointer names only a child
    // in both rosters, so neither tool can answer "no agent" for an id the pointer just offered.
    expect(resolveAgentRecord(roster, child.slice(0, 8))).toMatchObject({ record: { id: child } });
    expect(resolveStopTarget(child.slice(0, 8), roster, "main", () => [])).toMatchObject({ kind: "stop" });
    expect(manager.pausedChildrenNotice(parent)).toContain(child);
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockImplementation((() => new Promise(() => {})) as never);
    expect(await manager.deliver(child, "continue", { from: "main", sender: { agentId: parent } })).toBe("resumed");
  });

  it("a stop closes the paused run in the ledger, so a replay rebuilds no pause", async () => {
    manager = new AgentManager(() => {});
    const appendEntry = vi.fn();
    const pi = { appendEntry } as unknown as Parameters<AgentManager["spawn"]>[0];
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(pi, ctx, "general-purpose", "p", { description: "p" });
    hangingRun(childSession.session);
    const child = manager.spawn(pi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(child)!.promise?.catch(() => {});
    expect(manager.getRecord(child)!.endedBy).toBe("pause");

    await taskStop().execute("tc-stop", { task_id: child });

    // The settle entry the pause never wrote: it closes the open spawn entry a replay would have rebuilt as paused.
    expect(appendEntry).toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: child, status: "stopped" }));
    const entries = appendEntry.mock.calls.map(([customType, data]) => ({ type: "custom", customType, data }) as unknown as SessionEntry);
    const recovered = replayLedger(entries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: Date.now(),
    });
    expect(recovered).toEqual([]);
  });

  it("a stop after the parent's resume closes the pause in the file that holds it", async () => {
    manager = new AgentManager(() => {});
    const rootAppend = vi.fn();
    const rootPi = { appendEntry: rootAppend } as unknown as Parameters<AgentManager["spawn"]>[0];
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(rootPi, ctx, "general-purpose", "p", { description: "p" });
    hangingRun(childSession.session);
    const child = manager.spawn(rootPi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(child)!.promise?.catch(() => {});
    // The pause rewrite leaves C's run open in the root file, where this release's spawn-time writer is.
    expect(rootAppend).toHaveBeenCalledWith("subagent-spawned", expect.objectContaining({ id: child, endedBy: "pause" }));

    // The parent's resume re-points the child's writer at the reopened parent's session: the pause entry stays in
    // the root file, so the settle that ends it has to follow the entry, not the writer.
    const parentFile: Array<[string, unknown]> = [];
    const parentSessions = SessionManager.create(root, join(root, "parent-sessions"));
    parentSessions.appendCustomEntry = ((customType: string, data: unknown) => {
      parentFile.push([customType, data]);
      return "entry-" + customType;
    }) as never;
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession(parentSessions) as never);
    expect(await manager.restoreSession(parent)).toBeDefined();

    await taskStop().execute("tc-stop", { task_id: child });

    expect(rootAppend).toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: child, status: "stopped" }));
    expect(parentFile.some(([type, data]) => type === "subagents:record" && (data as { id: string }).id === child)).toBe(false);
    const entries = rootAppend.mock.calls.map(([customType, data]) => ({ type: "custom", customType, data }) as unknown as SessionEntry);
    const recovered = replayLedger(entries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: Date.now(),
    });
    expect(recovered).toEqual([]);
  });

});
