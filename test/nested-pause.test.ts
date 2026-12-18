import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type ExtensionContext, type SessionEntry, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentRecord } from "../src/agent-id.js";
import { AgentManager, setQuietMs } from "../src/agent-manager.js";
import { createTaskStopTool, resolveStopTarget } from "../src/agent-stop.js";
import { listSubagentWork } from "../src/background-work.js";
import { openChildSession, replayLedger, settledRecord, settledRuns } from "../src/ledger.js";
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

/** A session file's entries, as the next process reads them. */
const fileEntries = (file: string): SessionEntry[] => openChildSession(file)?.getEntries() ?? [];

/** The file's ledger entries of one kind for one id. */
const entriesFor = (entries: readonly SessionEntry[], id: string, customType: string) =>
  entries.filter((entry) => entry.type === "custom" && entry.customType === customType && (entry.data as { id?: string }).id === id);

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
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    hangingRun(parentSession.session);
    const l1 = manager.spawn(pi, ctx, "general-purpose", "p", { description: "l1" });
    hangingRun(childSession.session);
    const l2 = manager.spawn(pi, ctx, "general-purpose", "c", { description: "l2", parentAgentId: l1, depth: 2 });

    expect(manager.abortAll()).toBe(2);
    await manager.getRecord(l2)!.promise?.catch(() => {});

    expect(manager.getRecord(l2)).toMatchObject({ status: "stopped", endedBy: "stop" });
    // The child's settle is its parent's ledger, not the root's (#333).
    expect(appendEntry).not.toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: l2 }));
    expect(entriesFor(fileEntries(parentSession.file), l2, "subagents:record")).toMatchObject([
      { data: expect.objectContaining({ status: "stopped", shutdown: true }) },
    ]);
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
    const { parent, child } = await parentAndChild();
    // The nested tool runs inside a live parent, and only a running parent may continue its child (decision 3).
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}) as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    const resumed = mockSession();
    const sendCustomMessage = vi.fn(() => Promise.resolve());
    Object.assign(resumed, { sendCustomMessage });
    vi.mocked(createChildSession).mockResolvedValueOnce(resumed);
    // The resumed run stays live, so the second call is a steer of a running run.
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
        content: `<cross-session-message from-id="${ownerId}">\nmore\n</cross-session-message>`,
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

  it("a pause writes its cause and moment into the child's spawn entry, in the parent's file (#298, #333)", async () => {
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
    // The child's ledger is its parent's session file: no entry for it reaches the root's pi.
    expect(appendEntry.mock.calls.filter(([, data]) => (data as { id?: string }).id === child)).toEqual([]);
    const parentEntries = fileEntries(parentSession.file);
    // No settle entry: the open spawn entry is what keeps the child resumable.
    expect(entriesFor(parentEntries, child, "subagents:record")).toEqual([]);
    // Rewritten with the cause and the moment, so a crash recovery reports a pause rather than a crash victim.
    const writes = entriesFor(parentEntries, child, "subagent-spawned");
    expect(writes.map((entry) => (entry.data as { endedBy?: string }).endedBy)).toEqual([undefined, "pause"]);
    const pausedAt = manager.getRecord(child)!.completedAt;
    expect((writes.at(-1)!.data as { pausedAt?: number }).pausedAt).toBe(pausedAt);

    // Replayed as the next process reads it: paused, and dated at that pause rather than at the replay (#333).
    const now = pausedAt! + 60_000;
    const [paused] = replayLedger(parentEntries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now,
    });
    expect(paused).toMatchObject({ id: child, endedBy: "pause" });
    expect(paused?.completedAt).toBe(pausedAt);
    expect(paused?.completedAt).not.toBe(now);
  });

describe("nested pause — eviction", () => {
  it("the eviction takes a paused subtree and unlinks its files; a quit keeps the next one", async () => {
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
      expect(manager.getRecord(child)!.endedBy).toBe("pause");
      expect(existsSync(parentSession.file)).toBe(true);
      expect(existsSync(childFile)).toBe(true);

      // Undelivered: the parent is still listed as background work, so nothing is evicted.
      vi.advanceTimersByTime(3 * 60_000);
      expect(manager.getRecord(parent)).toBeDefined();
      expect(manager.getRecord(child)).toBeDefined();

      // Delivered and past the cutoff: the sweep takes the pause, its parent and both files. Nothing is kept forever —
      // a pause nobody continued is evicted like any record, and the erasure takes the whole subtree.
      manager.getRecord(parent)!.resultDelivered = true;
      vi.advanceTimersByTime(60_000);
      expect(manager.getRecord(parent)).toBeUndefined();
      expect(manager.getRecord(child)).toBeUndefined();
      expect(existsSync(parentSession.file)).toBe(false);
      expect(existsSync(childFile)).toBe(false);

      // A quit is the exception: it keeps a paused subtree's files, so the next process can rebuild the pause.
      vi.useRealTimers();
      const keptParent = sessionWithFile();
      const keptChild = sessionWithFile();
      resolvedRun(keptParent.session);
      const kept = manager.spawn(mockPi, ctx, "general-purpose", "kp", { description: "kp" });
      hangingRun(keptChild.session);
      const keptPaused = manager.spawn(mockPi, ctx, "general-purpose", "kc", { description: "kc", parentAgentId: kept, depth: 2 });
      await manager.getRecord(kept)!.promise;
      await manager.getRecord(keptPaused)!.promise?.catch(() => {});
      expect(manager.getRecord(keptPaused)!.endedBy).toBe("pause");

      await manager.dispose(false);
      expect(existsSync(keptParent.file)).toBe(true);
      expect(existsSync(keptChild.file)).toBe(true);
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

    // Still continuable by its parent, and by nothing else: the UI's own resume (no sender) is refused while the
    // parent has ended (decision 3), so the parent runs again — the only resume a nested record takes — and its
    // delivery is the one that continues the child.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockImplementation((_session, _prompt, callbacks) =>
      new Promise((_resolve, reject) => {
        callbacks?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "continued" } as never);
    expect(await manager.deliver(child, "continue", { sender: { agentId: parent } })).toBe("resumed");
  });

  it("clearCompleted takes a paused child's subtree and both files: an evicted pause is simply gone", async () => {
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    const { parent, child } = await parentAndChild(parentSession.session, childSession.session);

    // The parent's result was read and the paused child's was not. The parent is what the session switch selects, and
    // the erasure takes its subtree whole: once its parent goes, the pause has nothing left to be continued by.
    manager.getRecord(parent)!.resultConsumed = true;
    expect(manager.getRecord(child)!.resultConsumed).toBeFalsy();
    manager.clearCompleted(true);
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
    expect(existsSync(parentSession.file)).toBe(false);
    expect(existsSync(childSession.file)).toBe(false);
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

  it("a paused child that can no longer be resumed is named once in the parent's resume note, as one nothing can continue", async () => {
    const { parent, child } = await parentAndChild();
    const record = manager.getRecord(child)!;
    // Nothing to reopen: no session file was reported and the settle captured no entries, which is exactly the
    // case `deliver` refuses.
    record.sessionFile = undefined;
    record.memoryEntries = undefined;

    // The reads filter and write nothing: the pointer drops the child, and asking did not end the pause.
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    expect(record).toMatchObject({ endedBy: "pause" });
    expect(await manager.deliver(child, "continue")).toBe(false);
    expect(manager.pausedChildrenNotice(parent)).toBe("");

    // The parent's resume note names it as one nothing can continue, with no resume call for it (#361). The parent's
    // own end is the one write point: the pause ends there, so the next resume does not name it again (#341).
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    const note = vi.mocked(resumeAgent).mock.calls.at(-1)![1];
    expect(note).toContain(`${child} "${record.description}"`);
    expect(note).toContain("missing or unreadable");
    expect(note).not.toContain(`SendMessage({ to: "${child}"`);
    await manager.getRecord(parent)!.promise;
    expect(record).toMatchObject({ endedBy: "stop", resultDelivered: true });
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    expect(vi.mocked(resumeAgent).mock.calls.at(-1)![1]).not.toContain(child);
    await manager.getRecord(parent)!.promise;
  });

  it("a paused child whose transcript vanished is named with its path in the parent's resume note, not in the pointer", async () => {
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    const { parent, child } = await parentAndChild(parentSession.session, childSession.session);
    const record = manager.getRecord(child)!;
    expect(record.endedBy).toBe("pause");
    expect(manager.pausedChildrenNotice(parent)).toContain(child);

    // The transcript is gone. A resume reads the file through `openChildSession`, which refuses a missing or empty
    // one, so this pause is one nobody can act on — and a set `sessionFile` was all this check used to require.
    rmSync(record.sessionFile!, { force: true });
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    expect(record.endedBy).toBe("pause");

    // The resume note names the file a resume would have opened, so a deleted transcript reads as the error it is
    // (#361). The parent's next end is the write point: the pause ends there.
    const file = record.sessionFile!;
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    const note = vi.mocked(resumeAgent).mock.calls.at(-1)![1];
    expect(note).toContain(`${child} "${record.description}" at ${file}`);
    expect(note).not.toContain(`SendMessage({ to: "${child}"`);
    await manager.getRecord(parent)!.promise;
    expect(record).toMatchObject({ endedBy: "stop", resultDelivered: true });
    expect(manager.pausedChildrenNotice(parent)).toBe("");
    expect(manager.getRecord(parent)!.result ?? "").not.toContain(child);
  });

  it("the resume that names a gone pause closes it in the ledger, so a crash before the parent's end does not bring it back", async () => {
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    const { parent, child } = await parentAndChild(parentSession.session, childSession.session);
    const record = manager.getRecord(child)!;
    rmSync(record.sessionFile!, { force: true });

    // The parent's resumed run never ends here: a crash or a quit would cut it short, and no end would write anything.
    // A resume reopens the parent's own file, so its live session writes there.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession(SessionManager.open(parentSession.file)));
    vi.mocked(resumeAgent).mockImplementation((() => new Promise(() => {})) as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    expect(vi.mocked(resumeAgent).mock.calls.at(-1)![1]).toContain("missing or unreadable");

    // The delivery ended the pause and wrote its settle into the parent's file: the next start rebuilds nothing, so
    // the note is not drawn again.
    expect(record).toMatchObject({ status: "stopped", endedBy: "stop", resultDelivered: true });
    const entries = fileEntries(parentSession.file);
    expect(entriesFor(entries, child, "subagents:record")).toMatchObject([{ data: expect.objectContaining({ status: "stopped" }) }]);
    const recovered = replayLedger(entries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: Date.now(),
    });
    expect(recovered.map((run) => run.id)).not.toContain(child);
  });

  it("the paused children a text names are the ones both tools resolve and take", async () => {
    const { parent, child } = await parentAndChild();
    const roster = manager.listAgents();

    // What the owner's SendMessage resolves over, and what TaskStop resolves over: the pointer names only a child
    // in both rosters, so neither tool can answer "no agent" for an id the pointer just offered.
    expect(resolveAgentRecord(roster, child.slice(0, 8))).toMatchObject({ record: { id: child } });
    expect(resolveStopTarget(child.slice(0, 8), roster, "main", () => [])).toMatchObject({ kind: "stop" });
    expect(manager.pausedChildrenNotice(parent)).toContain(child);
    // Only a running parent may continue its child (decision 3), so the pointer's own instruction comes first: the
    // parent is resumed, and its delivery is the one that takes the child.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockImplementation((() => new Promise(() => {})) as never);
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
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
    // It joins the child's own ledger — its parent's session file (#333) — and never main's.
    expect(appendEntry).not.toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id: child }));
    const entries = fileEntries(parentSession.file);
    expect(entriesFor(entries, child, "subagents:record")).toMatchObject([{ data: expect.objectContaining({ status: "stopped" }) }]);
    const recovered = replayLedger(entries, {
      host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: Date.now(),
    });
    expect(recovered).toEqual([]);
  });

  it("a pause recovered at restart is cleared in the parent's file, and a second restart rebuilds no pause", async () => {
    // The ledger entries are written from the completion surface, so this manager needs one.
    manager = new AgentManager(() => {});
    // Main's own ledger writes into a real file, as the extension's does: the restart reads the settled parent from it.
    const mainSessions = SessionManager.create(root, join(root, "sessions"));
    mainSessions.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const mainPi = { appendEntry: (customType: string, data: object) => mainSessions.appendCustomEntry(customType, data) } as unknown as Parameters<AgentManager["spawn"]>[0];
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(mainPi, ctx, "general-purpose", "p", { description: "p" });
    hangingRun(childSession.session);
    const child = manager.spawn(mainPi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(child)!.promise?.catch(() => {});
    expect(manager.getRecord(child)!.endedBy).toBe("pause");
    const pausedAt = manager.getRecord(child)!.completedAt!;
    const parentEndedAt = manager.getRecord(parent)!.completedAt!;
    // The pause entry lands in the parent's session file, and nothing closes it yet (#333).
    expect(entriesFor(fileEntries(parentSession.file), child, "subagents:record")).toEqual([]);

    // A clean quit keeps both files; the restart rebuilds the pause from the parent's file, which is the only one
    // that names the child.
    await manager.dispose(false);
    expect(existsSync(parentSession.file)).toBe(true);
    const restarted = new AgentManager(() => {});
    try {
      const options = {
        host: { bootId: undefined, startTime: () => undefined, pidAlive: () => false },
        isLiveHere: () => false,
        lastActivity: () => undefined,
        now: pausedAt + 3_600_000,
      };
      restarted.adoptInterrupted([settledRecord(settledRuns(mainSessions.getEntries()).get(parent)!)], mainPi);
      const found = replayLedger(fileEntries(parentSession.file), {
        ...options,
        parentEnd: { parentId: parent, endedAt: parentEndedAt, description: "p" },
      }).filter((record) => record.endedBy === "pause");
      expect(found).toMatchObject([{ id: child, endedBy: "pause", completedAt: pausedAt }]);
      restarted.adoptInterrupted(found);
      expect(restarted.pausedChildrenNotice(parent)).toContain(child);

      // The stop ends the recovered pause: the settle entry has to land in the file that holds the open pause entry,
      // so the next start closes the run instead of rebuilding the pause.
      const stopped = await createTaskStopTool({
        records: () => restarted.listAgents(),
        caller: () => "main",
        adopting: () => [],
        stop: (id, by) => restarted.abort(id, "stop", by),
      }).execute("tc-stop", { task_id: child });
      expect(stopped.isError).toBeFalsy();
      expect(textOf(stopped)).toContain("its pause is cleared");
      expect(restarted.getRecord(child)).toMatchObject({ endedBy: "stop", stoppedBy: "main", resultDelivered: true });
      expect(entriesFor(fileEntries(parentSession.file), child, "subagents:record")).toMatchObject([
        { data: expect.objectContaining({ status: "stopped", completedAt: pausedAt }) },
      ]);

      // The second restart rebuilds no pause from the file, and the settled run is a closed one now.
      const second = fileEntries(parentSession.file);
      expect(settledRuns(second).get(child)?.status).toBe("stopped");
      expect(replayLedger(second, options).filter((record) => record.endedBy === "pause")).toEqual([]);
    } finally {
      await restarted.dispose(false);
    }
  });

});
