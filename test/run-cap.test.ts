import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BackgroundWorkItem, registerBackgroundWorkProvider } from "@cad0p/pi-background-work";
import { type AgentSession, type AgentSessionEvent, type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, type CapEvent, NUDGE_HOLD_MS, setQuietMs } from "../src/agent-manager.js";
import { attachSessionLifecycle, type ChildSessionSettings, createChildSession, resumeAgent, runAgent } from "../src/agent-runner.js";
import { formatTaskNotification } from "../src/index.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import type { HandoverEvent } from "../src/reload-handover.js";
import type { AgentRecord } from "../src/types.js";
import { answerChildDialog, createChildUIProxy, onChildDialogFlag } from "../src/ui/child-ui.js";

vi.mock("../src/agent-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent-runner.js")>();
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(actual.resumeAgent), createChildSession: vi.fn() };
});

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
  realOrSelf: vi.fn((path: string) => path),
}));

// Settles wait a quiet window; a few ms keeps the suite fast (production keeps 1000 ms).
setQuietMs(20);

const CAP_MS = 120_000;
/** A 2-minute cap steers at half of it and interrupts at three quarters. */
const STEER_AT_MS = 60_000;
const INTERRUPT_AT_MS = 90_000;
/** The interval's re-check for an event it could not act on (a parked dialog, a wake in flight). */
const RECHECK_MS = 30_000;
/** How long a cap send may stay unannounced before it counts as failed (the manager's CAP_SEND_DEADLINE_MS). */
const SEND_DEADLINE_MS = 30_000;
const pi = { appendEntry: vi.fn(), sendMessage: vi.fn() } as unknown as ExtensionAPI;
const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as unknown as ExtensionContext;
const dirs: string[] = [];

/** A project dir with `.pi/background-work.json` (no file when maxBackgroundWait is undefined). */
const policyDir = (maxBackgroundWait?: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), "run-cap-"));
  dirs.push(dir);
  if (maxBackgroundWait !== undefined) {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "background-work.json"), JSON.stringify({ maxBackgroundWait }));
  }
  return dir;
};

/** A child session the runner wires up. A prompt starts a run that stays streaming until `end`, the way pi does. */
const fakeChild = () => {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: object) => {
    for (const listen of listeners) listen(event as AgentSessionEvent);
  };
  const messages: unknown[] = [];
  /** pi's steering queue: a send to a streaming session lands here, and the run's next poll announces it. */
  const queue: { customType: string; content: string; details?: unknown }[] = [];
  let finishPrompt: (() => void) | undefined;
  const setStreaming = (on: boolean) => {
    child.isStreaming = on;
    child.agent.state.isStreaming = on;
  };
  const begin = () => {
    setStreaming(true);
    emit({ type: "agent_start" });
  };
  const end = (text: string) => {
    setStreaming(false);
    child.agent.state.pendingToolCalls.clear();
    if (text) {
      const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
      messages.push(message);
      emit({ type: "message_end", message });
    }
    emit({ type: "agent_end" });
    emit({ type: "agent_settled" });
    finishPrompt?.();
    finishPrompt = undefined;
  };
  /** The final turn fails and pi resolves it: no text, stopReason "error" (#144), so the run settles with a failure. */
  const fail = (errorMessage: string) => {
    setStreaming(false);
    const message = { role: "assistant", content: [], stopReason: "error", errorMessage };
    messages.push(message);
    emit({ type: "message_end", message });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled" });
    finishPrompt?.();
    finishPrompt = undefined;
  };
  /** A custom message's message_start, as the run's steering poll emits it. */
  const announce = (message: { customType: string; content: string; details?: unknown }) => {
    emit({ type: "message_start", message: { role: "custom", customType: message.customType, content: message.content, details: message.details } });
  };
  /** The run's next poll reads the oldest queued message; with nothing queued, the wake last sent. */
  const deliver = () => {
    const last = queue.shift() ?? child.sendCustomMessage.mock.lastCall?.[0];
    if (!last) throw new Error("no wake was sent");
    announce(last);
  };
  /** The run ends on a microtask, as an abort ends it. The check runs again then, so two aborts in one tick end it once. */
  const stopRun = () => {
    if (child.isStreaming) queueMicrotask(() => { if (child.isStreaming) end(""); });
  };
  /** A tool call inside the run: pi fills the set before it emits the start. */
  const toolStart = (id = "tool-1") => {
    child.agent.state.pendingToolCalls.add(id);
    emit({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: {} });
  };
  const toolEnd = (id = "tool-1") => {
    child.agent.state.pendingToolCalls.delete(id);
    emit({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: {}, isError: false });
  };
  let nextAbort: "pending" | "reject" | undefined;
  let releaseAbortFn: (() => void) | undefined;
  const child = {
    sessionId: "child-session-id",
    isStreaming: false,
    messages,
    agent: { state: { isStreaming: false, pendingToolCalls: new Set<string>() }, hasQueuedMessages: () => queue.length > 0 },
    clearQueue: () => ({ steering: [], followUp: [] }),
    subscribe: (listen: (event: AgentSessionEvent) => void) => {
      listeners.add(listen);
      return () => listeners.delete(listen);
    },
    prompt: vi.fn(() => {
      begin();
      return new Promise<void>((resolve) => {
        finishPrompt = resolve;
      });
    }),
    abort: vi.fn((): Promise<void> => {
      const mode = nextAbort;
      nextAbort = undefined;
      if (mode === "reject") return Promise.reject(new Error("abort failed"));
      if (mode === "pending") {
        return new Promise<void>((resolve) => {
          releaseAbortFn = () => {
            stopRun();
            resolve();
          };
        });
      }
      stopRun();
      return Promise.resolve();
    }),
    steer: vi.fn(),
    sendCustomMessage: vi.fn((message: { customType: string; content: string; details?: unknown }, options?: { triggerTurn?: boolean }) => {
      // pi queues a send to a streaming session and announces it at the run's next steering poll.
      if (child.isStreaming) {
        queue.push(message);
        return Promise.resolve();
      }
      if (!options?.triggerTurn) return Promise.resolve();
      if (child.idleSend === "start-run") {
        // `_startRun` marks the session streaming before `_prepareRun`; the announcement waits for its return.
        begin();
        queue.push(message);
        return Promise.resolve();
      }
      // A send to an idle session starts a run, and that run's first steering poll announces what was queued for it.
      for (const queued of queue.splice(0)) announce(queued);
      return Promise.resolve();
    }),
    dispose: vi.fn(),
    extensionRunner: { emit: () => Promise.resolve() },
    sessionManager: { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] },
    begin,
    end,
    fail,
    deliver,
    toolStart,
    toolEnd,
    /**
     * `start-run`: the session marks itself streaming in the same tick as the send and announces the message only once
     * `_prepareRun` returns, the way pi's `_startRun` does. Unset: the send is taken and never runs (the deferral window,
     * undrained), the one shape the deadline bounds.
     */
    idleSend: undefined as "start-run" | undefined,
    /** The next abort stays pending until `releaseAbort`, or rejects. */
    holdNextAbort: (mode: "pending" | "reject") => {
      nextAbort = mode;
    },
    releaseAbort: () => {
      const release = releaseAbortFn;
      releaseAbortFn = undefined;
      release?.();
    },
  };
  return child;
};

type FakeChild = ReturnType<typeof fakeChild>;

/** Hosts each spawned child the way the runner does: settings, session with its lifecycle, then the prompt. */
const runFakes = (pick: (prompt: string) => FakeChild) =>
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts) => {
    const session = pick(prompt) as unknown as AgentSession;
    opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
    const lifecycle = attachSessionLifecycle(session);
    opts.onSessionCreated?.(session, lifecycle);
    const result = await lifecycle.prompt(prompt, { signal: opts.signal, observer: opts.observer, budget: opts.turnBudget });
    return { ...result, responseText: result.text, session } as unknown as Awaited<ReturnType<typeof runAgent>>;
  });

const runChild = (fake: FakeChild) => runFakes(() => fake);

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets a settle finish its chain: the observer's decide, afterRun, then the completion callback. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
/** The finish check's two quiet observations and the settle tail they start. */
const quietSettle = async () => {
  await settle();
  vi.advanceTimersByTime(50);
  await settle();
};

let manager: AgentManager;
let completions: AgentRecord[];
let pending: BackgroundWorkItem[];
let unregister: () => void;
let capDir: string;

const spawnChild = (cwd: string, options: { name?: string; prompt?: string } = {}): AgentRecord => {
  const id = manager.spawn(pi, ctx, "general-purpose", options.prompt ?? "do the work", { description: "work", cwd, name: options.name });
  return manager.getRecord(id) as AgentRecord;
};

/** The last custom message the manager sent the child: the cap's steer, or its notice. */
const lastWake = (child: FakeChild) => child.sendCustomMessage.mock.lastCall?.[0];
const wakeCount = (child: FakeChild) => child.sendCustomMessage.mock.calls.length;

/** One record's open run lifecycle, as the cap's own bookkeeping sees it. */
const lifeOf = (id: string) =>
  (
    manager as unknown as {
      lives: Map<string, {
        reportAt?: number;
        capSteerAt?: number;
        capNoticeOwed?: boolean;
        capNoticeAttempts?: number;
        capSlotChecks?: number;
        capNote?: string;
      }>;
    }
  ).lives.get(id);

/** The nested tools one agent gets, built the way a child session builds them. */
const childTools = (parentAgentId: string, depth: number, maxSubagentDepth = 3) =>
  createNestedSubagentTools({ manager, root: manager, pi, parentAgentId, depth, maxSubagentDepth, allowedSubagents: "all", configCwd: "/tmp" });
const childSendMessage = (parentAgentId: string, depth: number) => childTools(parentAgentId, depth).find((tool) => tool.name === "SendMessage")!;

beforeAll(() => {
  capDir = policyDir(2);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.mocked(pi.sendMessage).mockClear();
  vi.mocked(pi.appendEntry).mockClear();
  pending = [];
  unregister = registerBackgroundWorkProvider({ name: "run-cap-test", listActiveWork: () => pending });
  completions = [];
  manager = new AgentManager((record) => completions.push(record));
});

afterEach(async () => {
  await manager.dispose(false);
  unregister();
  vi.useRealTimers();
  vi.restoreAllMocks();
});


describe("run cap", () => {
  const bgItem: BackgroundWorkItem = { id: "bg-1", sessionId: "child-session-id" };

  describe("the steer", () => {
    it("idle: the steer is sent at the steer offset, and the run keeps its status", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("first");
      await settle();
      expect(record.waiting).toBeDefined();
      vi.advanceTimersByTime(STEER_AT_MS - 1);
      expect(wakeCount(child)).toBe(0);
      vi.advanceTimersByTime(1);
      expect(wakeCount(child)).toBe(1);
      expect(lastWake(child)?.content).toContain("Time cap: send your report to @parent now with SendMessage.");
      expect(lastWake(child)?.content).toContain("what you are doing next. Your run continues.");
      expect(lastWake(child)?.content).not.toContain("interrupted");
      expect(child.abort).not.toHaveBeenCalled();
      expect(record).toMatchObject({ status: "running" });
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(completions).toHaveLength(0);
      // The child reports, and its run goes on to its own end: no cap-caused note either way.
      child.deliver();
      pending = [];
      child.begin();
      child.end("report");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "report" });
      expect(record.timeLimit).toBeUndefined();
    });

    it("streaming with no tool: the steer is sent at the offset, with no hold", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      expect(lastWake(child)?.content).toContain("Time cap:");
      expect(child.abort).not.toHaveBeenCalled();
      expect(record.status).toBe("running");
      expect(record.timeLimit).toBeUndefined();
    });

    it("inside a tool: the steer does not interrupt it, and it is read at the next poll", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      expect(child.abort).not.toHaveBeenCalled();
      expect(child.agent.state.pendingToolCalls.size).toBe(1);
      expect(record.status).toBe("running");
      expect(record.limitReason).toBeUndefined();
      // The tool ends, the loop polls, and the message is read: the run keeps going.
      child.toolEnd();
      child.deliver();
      expect(wakeCount(child)).toBe(1);
      expect(child.abort).not.toHaveBeenCalled();
      expect(record.status).toBe("running");
    });
  });

  describe("the interrupt", () => {
    it("no report since the steer: the tool in flight is interrupted, and the notice follows the abort", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command you had running");
      expect(lastWake(child)?.content).toContain("Do not restart the command");
      expect(child.abort.mock.invocationCallOrder[0]).toBeLessThan(child.sendCustomMessage.mock.invocationCallOrder[1]);
      // Still running: the interval writes no status, no label and no settle.
      expect(record).toMatchObject({ status: "running" });
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(completions).toHaveLength(0);
      // The notice lands, the run continues, and its own end settles it.
      child.deliver();
      pending = [];
      child.begin();
      child.end("report");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "report" });
      expect(record.timeLimit).toBeUndefined();
    });

    it("a tool that starts after the steer is interrupted too", async () => {
      const child = fakeChild();
      runChild(child);
      spawnChild(capDir);
      await settle();
      // Streaming with no tool at the steer: nothing is cut, and no interrupt is armed by hand.
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(child.abort).not.toHaveBeenCalled();
      child.toolStart();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
    });

    it("a report since the steer cancels the interrupt", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      manager.noteOwnerReport(record.id);
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).not.toHaveBeenCalled();
      expect(wakeCount(child)).toBe(1);
      expect(record.status).toBe("running");
    });

    it("idle at the interrupt offset: the notice alone wakes the child, and nothing settles", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("first");
      await settle();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).not.toHaveBeenCalled();
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      expect(record).toMatchObject({ status: "running" });
      expect(completions).toHaveLength(0);
    });

    it("a notice whose send throws leaves the record running across the quiet ticks, and the retried notice starts a run", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("first");
      await settle();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      // The notice's send fails once: the report the cap asked for is still owed.
      child.sendCustomMessage.mockImplementationOnce(() => Promise.reject(new Error("send failed")));
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("wake"));
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      // Two quiet windows would have finished an idle record; the owed notice keeps it open.
      await quietSettle();
      expect(record.status).toBe("running");
      expect(record.status).not.toBe("aborted");
      expect(completions).toHaveLength(0);
      expect(record.timeLimit).toBeUndefined();
      // The 30 s re-check sends it again, and the child's next turn opens on it.
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(3);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      child.deliver();
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(false);
      pending = [];
      child.begin();
      child.end("report");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "report" });
    });

    it("a notice whose send always throws gives up after its budget, and the record settles on its own end", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      child.deliver();
      // The session no longer takes the notice at all: every send throws.
      child.sendCustomMessage.mockImplementation(() => Promise.reject(new Error("send failed")));
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(wakeCount(child)).toBe(2);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      // Attempts two and three, a re-check apart. While the notice is owed the run's end is not written.
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(3);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      await quietSettle();
      expect(record.status).toBe("running");
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(4);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(false);
      // Budget spent: the record settles through the normal path, on the end its own run had, and its owner is told.
      // The cap writes nothing of its own over it: no time limit, no cap label.
      await quietSettle();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("wake"));
      expect(record.status).toBe("completed");
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(completions).toHaveLength(1);
      expect(record.result).toContain("The time cap cut this run and its report notice could not be delivered after 3 attempts.");
      const notification = formatTaskNotification(record, { failurePreviewMaxChars: 65536 });
      expect(notification.split("\n")[0]).toContain("completed");
      expect(notification).toContain("its report notice could not be delivered after 3 attempts");
      expect(notification).not.toContain("time limit");
      // And it stops there: no further notice is attempted.
      vi.advanceTimersByTime(4 * RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(4);
      expect(completions).toHaveLength(1);
    });

    it("an interrupt that finds a held batch's waking slot re-checks later and leaves that slot alone", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      // The run ends with background work still listed, so the record parks with an idle session.
      child.end("first");
      vi.advanceTimersByTime(50);
      await settle();
      expect(record.waiting).toBeDefined();
      vi.advanceTimersByTime(STEER_AT_MS - 50);
      expect(wakeCount(child)).toBe(1);
      expect(lastWake(child)?.content).toContain("Time cap:");
      child.deliver();
      // Input handed to the idle record opens its own wake: a held batch owns the waking slot, and the child never
      // acknowledges it, so the slot and the texts it names are still that send's when the interrupt stage runs.
      record.held = [{ text: "please also check the logs" }];
      vi.advanceTimersByTime(25);
      await settle();
      expect(wakeCount(child)).toBe(2);
      const waking = (manager as unknown as { waking: Map<string, string | undefined> }).waking;
      expect(waking.get(record.id)).toBe("please also check the logs");
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      // The slot is not the interval's to take: nothing is sent over the batch, and its texts stay named.
      expect(wakeCount(child)).toBe(2);
      expect(waking.get(record.id)).toBe("please also check the logs");
      expect(lifeOf(record.id)?.capNoticeOwed).toBeUndefined();
      // The batch lands; the re-check finds the slot free and the notice goes out after all.
      child.deliver();
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(3);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
    });

    it("a waking slot that never clears gives up after its budget, while the batch keeps its texts", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("first");
      vi.advanceTimersByTime(50);
      await settle();
      expect(record.waiting).toBeDefined();
      vi.advanceTimersByTime(STEER_AT_MS - 50);
      expect(wakeCount(child)).toBe(1);
      child.deliver();
      record.held = [{ text: "please also check the logs" }];
      vi.advanceTimersByTime(25);
      await settle();
      expect(wakeCount(child)).toBe(2);
      const waking = (manager as unknown as { waking: Map<string, string | undefined> }).waking;
      expect(waking.get(record.id)).toBe("please also check the logs");
      // The slot never clears: the stage re-checks it, and after its budget it gives up rather than waiting forever.
      vi.advanceTimersByTime(3 * RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(child.abort).not.toHaveBeenCalled();
      expect(waking.get(record.id)).toBe("please also check the logs");
      expect(lifeOf(record.id)?.capNote).toContain("The time cap could not interrupt this run");
      // Giving up closes the interval, whose next boundary is one cap after the missed one: the next steer lands one
      // full lead from here, where a re-check of the stage would have sent the notice it just gave up on.
      child.deliver();
      expect(waking.has(record.id)).toBe(false);
      vi.advanceTimersByTime(RECHECK_MS);
      expect(wakeCount(child)).toBe(3);
      expect(lastWake(child)?.content).toContain("Time cap:");
      expect(lastWake(child)?.content).not.toContain("interrupted");
      // The record settles on its own end once the batch has landed, and its result names the cause.
      pending = [];
      child.deliver();
      await quietSettle();
      expect(record.status).toBe("completed");
      expect(record.result?.startsWith("first")).toBe(true);
      expect(record.result).toContain("a message another send held was never read after 3 re-checks");
      expect(completions).toHaveLength(1);
    });

    it("a send that starts no run spends its deadline and closes", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      // The notice goes to an idle session and starts no run: accepted, nothing announced, the session idle. It models
      // a send the session takes and never runs (the deferral window, undrained): the one shape the deadline bounds.
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(wakeCount(child)).toBe(2);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      // Its deadline counts it as failed: attempts two and three follow, a deadline and a re-check each.
      vi.advanceTimersByTime(SEND_DEADLINE_MS + RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(3);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      vi.advanceTimersByTime(SEND_DEADLINE_MS + RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(4);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      vi.advanceTimersByTime(SEND_DEADLINE_MS);
      await settle();
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(false);
      // Budget spent: the record settles on its own end and its owner is told why the cap gave up.
      await quietSettle();
      expect(record.status).toBe("completed");
      expect(completions).toHaveLength(1);
      expect(record.result).toContain("The time cap cut this run and its report notice could not be delivered after 3 attempts.");
      // And it stops there: no further notice is attempted.
      vi.advanceTimersByTime(4 * RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(4);
      expect(completions).toHaveLength(1);
    });

    it("a notice queued behind a streaming run is never spent as unread", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      child.deliver();
      // The tool ends but the run keeps streaming: the ordinary between-steps state, where `abort()` returns once the
      // run is idle, so this session has no tool in flight and nothing is cut. The notice is queued behind the current
      // step and announced at that run's next poll. The abort-error arm reaches the notice from a run with a tool still
      // in flight, and is untimed for the same reason: a streaming session is reading its queue, not gone.
      child.toolEnd();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).not.toHaveBeenCalled();
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      // No deadline of its own: however long that step takes, the notice is not sent again and never given up on.
      vi.advanceTimersByTime(4 * SEND_DEADLINE_MS + 4 * RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      expect(lifeOf(record.id)?.capNote).toBeUndefined();
      expect(completions).toHaveLength(0);
      // The run's next poll reads the queued notice, and the run keeps its own end.
      child.deliver();
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(false);
      child.end("report");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "report" });
      expect(record.limitReason).toBeUndefined();
      expect(completions).toHaveLength(1);
    });

    it("a notice queued behind a run that ends without another poll is announced by the drain, and the record settles", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      child.deliver();
      // Between steps when the interrupt stage runs, so the notice it sends is queued behind the run.
      child.toolEnd();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      const life = lifeOf(record.id);
      expect(life?.capNoticeOwed).toBe(true);
      // The run then ends on its own end -- an error or abort stop, or a turn_end `end` decision -- with no further
      // steering poll, so the notice stays in the queue with the session idle. The drain's wake starts a run whose
      // first poll announces it.
      child.end("");
      await quietSettle();
      expect(life?.capNoticeOwed).toBe(false);
      expect(life?.capNote).toBeUndefined();
      // The record settles on its own end, its owner is told, and its slot is back in the pool.
      expect(record.status).toBe("completed");
      expect(record.limitReason).toBeUndefined();
      expect(record.result ?? "").not.toContain("could not be delivered");
      expect(record.result ?? "").not.toContain("Input not delivered");
      expect(completions).toHaveLength(1);
      expect(formatTaskNotification(record, { failurePreviewMaxChars: 65536 }).split("\n")[0]).toContain("completed");
      expect(manager.runningCount()).toBe(0);
    });

    it("a deadline that fires while the notice's own run is still preparing is not a failed send", async () => {
      const child = fakeChild();
      // pi starts a run on a send to an idle session in the same tick, and announces the notice only once
      // `_prepareRun` (compaction, `before_agent_start`) returns.
      child.idleSend = "start-run";
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(wakeCount(child)).toBe(2);
      expect(child.isStreaming).toBe(true);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      // The deadline finds the session streaming the notice's run: the send was taken, so no attempt is spent, no
      // re-check is armed, and the interval does not give up on a notice the child is about to read.
      vi.advanceTimersByTime(SEND_DEADLINE_MS + RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(true);
      expect(lifeOf(record.id)?.capNoticeAttempts).toBe(1);
      expect(lifeOf(record.id)?.capNote).toBeUndefined();
      // The run announces it, and the record settles on its own end.
      child.deliver();
      expect(lifeOf(record.id)?.capNoticeOwed).toBe(false);
      child.end("report");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "report" });
      expect(record.result ?? "").not.toContain("could not be delivered");
      expect(completions).toHaveLength(1);
    });

    it("a deadline that fires and a send that rejects later spend one attempt between them", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      // The notice goes to an idle session that starts no run, so it carries a deadline; its send rejects only after
      // that deadline has fired, the same attempt's other failure signal.
      let rejectSend = () => {};
      child.sendCustomMessage.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = () => reject(new Error("send failed"));
          }),
      );
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(child.abort).toHaveBeenCalledTimes(1);
      expect(wakeCount(child)).toBe(2);
      expect(lifeOf(record.id)?.capNoticeAttempts).toBe(1);
      // The deadline spends attempt one and arms the interval's one re-check.
      vi.advanceTimersByTime(SEND_DEADLINE_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      // The rejection lands late in the same attempt: it spends nothing more and arms no second re-check.
      rejectSend();
      await settle();
      vi.advanceTimersByTime(RECHECK_MS - 1);
      await settle();
      expect(wakeCount(child)).toBe(2);
      vi.advanceTimersByTime(1);
      await settle();
      expect(wakeCount(child)).toBe(3);
      expect(lifeOf(record.id)?.capNoticeAttempts).toBe(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("send failed"));
    });
  });

  describe("the interval", () => {
    it("the interval closes at its boundary and the next steer comes one cap after the anchor", async () => {
      // Background work keeps the record's run open, so the interval — not the run's own end — is what is observed.
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      child.deliver();
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      child.deliver();
      // The boundary was the cap (120 s); the next steer lands one cap later, at 180 s.
      vi.advanceTimersByTime(CAP_MS - INTERRUPT_AT_MS + STEER_AT_MS - 1);
      expect(wakeCount(child)).toBe(2);
      vi.advanceTimersByTime(1);
      expect(wakeCount(child)).toBe(3);
      expect(lastWake(child)?.content).toContain("Time cap:");
    });

    it("a steer skipped while a dialog is parked is sent once it clears, and the boundary is re-anchored", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      const unsubscribe = onChildDialogFlag(record.id, vi.mocked(runAgent).mock.lastCall![3].onChildDialog!);
      void createChildUIProxy(record.id, { answerable: true }).confirm("Pick one", "the cap waits");
      await settle();
      expect(record.dialog).toMatchObject({ title: "Pick one" });
      // The steer offset passes, and so do four re-checks: a parked child is never steered.
      vi.advanceTimersByTime(STEER_AT_MS + 4 * RECHECK_MS);
      expect(wakeCount(child)).toBe(0);
      expect(record.status).toBe("running");
      // The human answers; the next re-check sends the steer the interval held back.
      answerChildDialog(record.id, true);
      await settle();
      expect(record.dialog).toBeUndefined();
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(1);
      expect(lastWake(child)?.content).toContain("Time cap:");
      unsubscribe();
    });

    it("a park longer than the cap re-anchors the next interval: its steer comes one full lead after the close", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      const unsubscribe = onChildDialogFlag(record.id, vi.mocked(runAgent).mock.lastCall![3].onChildDialog!);
      void createChildUIProxy(record.id, { answerable: true }).confirm("Pick one", "the cap waits");
      await settle();
      expect(record.dialog).toMatchObject({ title: "Pick one" });
      // Parked for two caps: every steer the interval tries is skipped and re-checked, so its boundary is long past.
      vi.advanceTimersByTime(STEER_AT_MS + 6 * RECHECK_MS);
      expect(wakeCount(child)).toBe(0);
      answerChildDialog(record.id, true);
      await settle();
      // The held-back steer goes out one re-check later, and the interrupt stage a gap after it.
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(1);
      expect(lastWake(child)?.content).toContain("Time cap:");
      child.deliver();
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
      child.deliver();
      // The interval closes past its missed boundary: the next one runs a full cap from here, never a steer at once.
      vi.advanceTimersByTime(STEER_AT_MS - 1);
      expect(wakeCount(child)).toBe(2);
      vi.advanceTimersByTime(1);
      expect(wakeCount(child)).toBe(3);
      expect(lastWake(child)?.content).toContain("Time cap:");
      unsubscribe();
    });
  });

  describe("the guards", () => {
    it("a cap event during a user-stopped run's unwind sends nothing, and the stop stands", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      manager.abort(record.id);
      expect(record.status).toBe("stopped");
      vi.advanceTimersByTime(CAP_MS);
      await settle();
      expect(child.sendCustomMessage).not.toHaveBeenCalled();
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(completions).toHaveLength(1);
      const notification = formatTaskNotification(record, { failurePreviewMaxChars: 65536 });
      expect(notification).toContain("STOPPED BY THE USER");
      expect(notification).not.toContain("time limit");
    });

    it("the steer is retried, not dropped, while an unobserved wake is in flight", async () => {
      pending = [bgItem];
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      // The run ends with background work still listed, so the record parks as waiting with an idle session.
      child.end("first");
      vi.advanceTimersByTime(50);
      await settle();
      expect(record.waiting).toBeDefined();
      // Input handed to the idle record opens a wake; the child never acknowledges it, so it stays in flight.
      record.held = [{ text: "please also check the logs" }];
      vi.advanceTimersByTime(25);
      await settle();
      expect(wakeCount(child)).toBe(1);
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(wakeCount(child)).toBe(1);
      // The wake is observed, and the interval's own re-check sends the steer it held back.
      child.deliver();
      vi.advanceTimersByTime(RECHECK_MS);
      await settle();
      expect(wakeCount(child)).toBe(2);
      expect(lastWake(child)?.content).toContain("Time cap:");
      expect(record.result).toBeUndefined();
    });

    it("a leftover cap timer cannot steer or interrupt the resumed run, and there is no label", async () => {
      const staleSteer: Array<() => void> = [];
      const staleInterrupt: Array<() => void> = [];
      const realSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === STEER_AT_MS) staleSteer.push(() => callback(...(args as [])));
        if (ms === INTERRUPT_AT_MS - STEER_AT_MS) staleInterrupt.push(() => callback(...(args as [])));
        return realSetTimeout(callback, ms, ...args);
      }) as typeof setTimeout);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("first");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed" });
      expect(staleSteer).toHaveLength(1);
      const resumed = fakeChild();
      vi.mocked(createChildSession).mockResolvedValueOnce(resumed as unknown as AgentSession);
      await manager.restoreSession(record.id);
      manager.resume(record.id, "more");
      expect(record.status).toBe("running");
      // Both timers belong to the lifecycle that is over: neither steers the new run nor writes a label on it.
      staleSteer[0]?.();
      for (const fire of staleInterrupt) fire();
      await settle();
      expect(resumed.sendCustomMessage).not.toHaveBeenCalled();
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(record.status).toBe("running");
      spy.mockRestore();
    });

    it("a stop accepted before the run was ever observed leaves the record unsettled, and its slot held", async () => {
      const child = fakeChild();
      let releaseSession = () => {};
      const created = new Promise<void>((resolve) => {
        releaseSession = resolve;
      });
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
        opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
        await created;
        const session = child as unknown as AgentSession;
        opts.onSessionCreated?.(session, attachSessionLifecycle(session));
        return { text: "", aborted: true, steered: false } as unknown as Awaited<ReturnType<typeof runAgent>>;
      });
      const record = spawnChild(capDir);
      await settle();
      manager.abort(record.id);
      expect(record.status).toBe("stopped");
      // Accepted exposure: no cap backstop settles a stopped run whose runner never reports, and it keeps its slot.
      vi.advanceTimersByTime(CAP_MS * 2);
      await quietSettle();
      expect(completions).toHaveLength(0);
      expect(manager.runningCount()).toBe(1);
      expect(record.limitReason).toBeUndefined();
      releaseSession();
      await settle();
      expect(completions).toHaveLength(1);
      expect(child.dispose).toHaveBeenCalled();
    });

    it("a stop before the session exists settles once the runner reports, and the late session is torn down", async () => {
      const child = fakeChild();
      let releaseSession = () => {};
      const created = new Promise<void>((resolve) => {
        releaseSession = resolve;
      });
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
        opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
        await created;
        const session = child as unknown as AgentSession;
        opts.onSessionCreated?.(session, attachSessionLifecycle(session));
        return { text: "", aborted: true, steered: false } as unknown as Awaited<ReturnType<typeof runAgent>>;
      });
      const record = spawnChild(capDir);
      await settle();
      manager.abort(record.id);
      releaseSession();
      await settle();
      expect(completions).toHaveLength(1);
      expect(record).toMatchObject({ status: "stopped" });
      expect(record.limitReason).toBeUndefined();
      expect(child.dispose).toHaveBeenCalled();
      expect(record.session).toBeUndefined();
    });
  });

  describe("nothing the cap does ends a run", () => {
    it("no cap event writes timeLimit, limitReason or a settle", async () => {
      const capEvents: CapEvent[] = [];
      manager.onCapEvent = (event) => capEvents.push(event);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      expect(capEvents.map((event) => event.kind)).toEqual(["headsUp"]);
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(capEvents.map((event) => event.kind)).toEqual(["headsUp", "interrupt"]);
      expect(capEvents.map((event) => event.kind)).not.toContain("settle");
      expect(record.status).toBe("running");
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      expect(completions).toHaveLength(0);
    });

    it("a settle after a missed report writes the run's own outcome, with no time-limit note", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      child.deliver();
      child.begin();
      child.end("all done");
      await quietSettle();
      expect(record).toMatchObject({ status: "completed", result: "all done" });
      expect(record.limitReason).toBeUndefined();
      expect(record.timeLimit).toBeUndefined();
      const notification = formatTaskNotification(record, { failurePreviewMaxChars: 65536 });
      expect(notification.split("\n")[0]).toContain("Agent completed: work**");
      expect(notification).not.toContain("time limit");
    });

    it("an in-memory record an older release ended still reads the old time-limit wording", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      child.end("done");
      await quietSettle();
      record.limitReason = "time";
      record.timeLimit = "wrapped";
      expect(formatTaskNotification(record, { failurePreviewMaxChars: 65536 })).toContain("wrapped up for the 2 min time limit; resume with SendMessage to continue");
      record.timeLimit = "stopped";
      expect(formatTaskNotification(record, { failurePreviewMaxChars: 65536 })).toContain("stopped at the 2 min time limit; resume with SendMessage to continue");
    });

    it("the debug channel reports the steer, the interrupt and the settle, and no cap event ends the run", async () => {
      const capEvents: CapEvent[] = [];
      manager.onCapEvent = (event) => capEvents.push(event);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      const startedAt = record.startedAt;
      child.toolStart();
      vi.advanceTimersByTime(STEER_AT_MS);
      vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
      await settle();
      expect(capEvents[0]).toMatchObject({ kind: "headsUp", id: record.id, capMinutes: 2, startedAt, at: startedAt + STEER_AT_MS });
      expect(capEvents[1]).toMatchObject({ kind: "interrupt", id: record.id, pendingTools: 1, abortMs: expect.any(Number) });
      child.deliver();
      child.begin();
      child.end("report");
      await quietSettle();
      expect(capEvents.map((event) => event.kind)).toEqual(["headsUp", "interrupt", "settle"]);
      expect(capEvents[2]).toMatchObject({ kind: "settle", id: record.id, status: "completed" });
      expect(capEvents[2]?.kind === "settle" ? capEvents[2].limitReason : "unset").toBeUndefined();
      expect(capEvents[2]?.kind === "settle" ? capEvents[2].timeLimit : "unset").toBeUndefined();
    });

    it("a report the cap asked for shows on the debug channel", async () => {
      const capEvents: CapEvent[] = [];
      manager.onCapEvent = (event) => capEvents.push(event);
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      vi.advanceTimersByTime(STEER_AT_MS);
      manager.noteOwnerReport(record.id);
      expect(capEvents.at(-1)).toMatchObject({ kind: "report", id: record.id, capMinutes: 2 });
    });

    it("a run at its turn limit after a cap steer reads the turn limit, not the cap", async () => {
      const child = fakeChild();
      runChild(child);
      const record = spawnChild(capDir);
      await settle();
      vi.advanceTimersByTime(STEER_AT_MS);
      child.deliver();
      // The turn budget's soft limit is what ends this run.
      record.turnBudget!.softLimitReached = true;
      child.end("wrapped");
      await quietSettle();
      expect(record.status).toBe("steered");
      expect(record.limitReason).toBeUndefined();
      const notification = formatTaskNotification(record, { failurePreviewMaxChars: 65536 });
      expect(notification.split("\n")[0]).toContain("wrapped up (turn limit)");
      expect(notification).not.toContain("time limit");
    });
  });
});

describe("run cap — lifecycle", () => {
  const bgItem: BackgroundWorkItem = { id: "bg-1", sessionId: "child-session-id" };

  it("resume after a cap-steered run that settled by its own end gets a fresh interval", async () => {
    pending = [bgItem];
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    child.end("first");
    await settle();
    vi.advanceTimersByTime(STEER_AT_MS);
    child.deliver();
    pending = [];
    child.begin();
    child.end("report");
    await quietSettle();
    expect(record).toMatchObject({ status: "completed" });
    const resumed = fakeChild();
    vi.mocked(createChildSession).mockResolvedValueOnce(resumed as unknown as AgentSession);
    await manager.restoreSession(record.id);
    manager.resume(record.id, "more");
    expect(record).toMatchObject({ status: "running", limitReason: undefined, timeLimit: undefined, turnBudget: { turns: 0, softLimitReached: false } });
    pending = [bgItem];
    resumed.end("second");
    await settle();
    expect(record.status).toBe("running");
    // A fresh interval: its steer comes at half of a fresh cap.
    vi.advanceTimersByTime(STEER_AT_MS);
    expect(resumed.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(lastWake(resumed)?.content).toContain("Time cap:");
    resumed.deliver();
    pending = [];
    resumed.begin();
    resumed.end("report");
    await quietSettle();
    expect(record).toMatchObject({ status: "completed", result: "report" });
    expect(completions).toHaveLength(2);
  });

  it("a refused resume keeps the settle it was refused over", async () => {
    await manager.dispose(false);
    const onStart = vi.fn();
    manager = new AgentManager((record) => completions.push(record), undefined, onStart);
    pending = [bgItem];
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    child.end("first");
    await settle();
    vi.advanceTimersByTime(STEER_AT_MS);
    child.deliver();
    pending = [];
    child.begin();
    child.end("report");
    await quietSettle();
    expect(record).toMatchObject({ status: "completed" });
    vi.mocked(createChildSession).mockResolvedValueOnce(fakeChild() as unknown as AgentSession);
    await manager.restoreSession(record.id);
    onStart.mockImplementationOnce(() => {
      throw new Error("stale extension context");
    });
    expect(manager.resume(record.id, "more")).toBeUndefined();
    await settle();
    expect(record).toMatchObject({ status: "completed", result: "report" });
    expect(record.limitReason).toBeUndefined();
    expect(record.timeLimit).toBeUndefined();
  });

  it("a run that settles by its own end while its pool drains is announced once, by the adopter, with no time limit", async () => {
    pending = [bgItem];
    const child = fakeChild();
    runChild(child);
    spawnChild(capDir);
    await settle();
    child.end("first");
    await settle();
    const handover = manager.beginDrain([], undefined);
    const events: HandoverEvent[] = [];
    handover.attach((event) => events.push(event));
    // The run's own end: no cap fires, and the draining activation does not announce it.
    pending = [];
    await quietSettle();
    expect(completions).toHaveLength(0);
    const settled = events.flatMap((event) => (event.kind === "settled" ? event.items : []));
    expect(settled).toHaveLength(1);
    const adopted: AgentRecord[] = [];
    const next = new AgentManager((record) => adopted.push(record));
    const record = next.adopt(settled[0], true);
    await settle();
    expect(adopted.map((done) => done.id)).toEqual([record.id]);
    expect(record).toMatchObject({ status: "completed", capMinutes: 2 });
    expect(record.limitReason).toBeUndefined();
    await next.dispose(false);
  });

  it("a run that finishes before its cap clears the interval's timers at the settle", async () => {
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    const capTimers = (manager as unknown as { capTimers: Map<string, unknown> }).capTimers;
    expect(capTimers.has(record.id)).toBe(true);
    child.end("done");
    await quietSettle();
    expect(record.status).toBe("completed");
    expect(capTimers.has(record.id)).toBe(false);
  });

  it("dispose clears the cap timers, so a disposed waiting run is never capped", async () => {
    pending = [bgItem];
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    child.end("first");
    await settle();
    await manager.dispose(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(CAP_MS * 2);
    await settle();
    expect(record.limitReason).toBeUndefined();
    expect(child.sendCustomMessage).not.toHaveBeenCalled();
    expect(completions).toHaveLength(0);
  });

  it("an invalid maxBackgroundWait warns once and steers two minutes before a 30-minute cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const badDir = policyDir("soon");
    pending = [bgItem];
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(badDir);
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
    child.end("first");
    await settle();
    vi.advanceTimersByTime(28 * 60_000 - 1);
    expect(child.sendCustomMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(wakeCount(child)).toBe(1);
    expect(lastWake(child)?.content).toContain("Time cap:");
    expect(record.capMinutes).toBe(30);
    // The warning is shown once per process, not once per run.
    runChild(fakeChild());
    spawnChild(badDir);
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a fractional maxBackgroundWait steers at half the cap and interrupts at three quarters", async () => {
    const dir = policyDir(2.5);
    const child = fakeChild();
    runChild(child);
    spawnChild(dir);
    await settle();
    child.toolStart();
    vi.advanceTimersByTime(75_000 - 1);
    expect(child.sendCustomMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(wakeCount(child)).toBe(1);
    expect(lastWake(child)?.content).toContain("Time cap:");
    // 3 * 150 s / 4 = 112.5 s: the gap below three minutes is a quarter of the cap.
    vi.advanceTimersByTime(37_500 - 1);
    await settle();
    expect(child.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await settle();
    expect(child.abort).toHaveBeenCalledTimes(1);
    expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
  });

  it("a record waiting at the gate keeps its FIFO entry when the interval fires, and is admitted when a slot frees", async () => {
    await manager.dispose(false);
    manager = new AgentManager((record) => completions.push(record), 1);
    const childA = fakeChild();
    const childB = fakeChild();
    runFakes((prompt) => (prompt === "b work" ? childB : childA));
    const runA = spawnChild(capDir);
    await settle();
    // runA gives up its slot, as a run does between provider requests; then B takes the only slot.
    manager.releaseSlot(runA.id);
    const runB = spawnChild(capDir, { prompt: "b work" });
    await settle();
    const gateA = manager.acquireSlot(runA.id, new AbortController().signal);
    expect(runA.gated).toBe(true);
    expect(manager.runningCount()).toBe(1);
    // The interval fires while A waits at the gate: nothing is dropped, and no status is written.
    vi.advanceTimersByTime(STEER_AT_MS);
    expect(lastWake(childA)?.content).toContain("Time cap:");
    vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
    await settle();
    expect(runA.gated).toBe(true);
    expect(runA).toMatchObject({ status: "running" });
    expect(runA.limitReason).toBeUndefined();
    expect(completions).toHaveLength(0);
    // B frees the slot: A's entry is still in the FIFO and is admitted.
    manager.releaseSlot(runB.id);
    await expect(gateA).resolves.toBe("granted");
    expect(runA.gated).toBe(false);
    expect(manager.runningCount()).toBe(1);
  });

  it("aborting a record resolves its parked dialog as cancelled", async () => {
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    const unsubscribe = onChildDialogFlag(record.id, vi.mocked(runAgent).mock.lastCall![3].onChildDialog!);
    let answered: boolean | undefined;
    void createChildUIProxy(record.id, { answerable: true }).confirm("Pick one", "nobody will answer").then((value) => {
      answered = value;
    });
    await settle();
    expect(record.dialog).toMatchObject({ title: "Pick one" });
    expect(manager.abort(record.id)).toBe(true);
    await settle();
    expect(answered).toBe(false);
    expect(record.dialog).toBeUndefined();
    unsubscribe();
  });

  it("retiring a record resolves its parked dialog as cancelled", async () => {
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    const unsubscribe = onChildDialogFlag(record.id, vi.mocked(runAgent).mock.lastCall![3].onChildDialog!);
    let answered: boolean | undefined;
    void createChildUIProxy(record.id, { answerable: true }).confirm("Pick one", "the record is going").then((value) => {
      answered = value;
    });
    await settle();
    expect(record.dialog).toMatchObject({ title: "Pick one" });
    // Every exit that retires the session runs through retireSession: dispose here, eviction and
    // clearCompleted through removeRecord. None of them may leave the child's await hanging.
    await manager.dispose(false);
    expect(answered).toBe(false);
    expect(record.dialog).toBeUndefined();
    unsubscribe();
  });
});

/** A running parent and one running nested child, dispatched by prompt. */
const parentWithNestedChild = async (parentName?: string) => {
  const parentFake = fakeChild();
  const childFake = fakeChild();
  runFakes((prompt) => (prompt === "child work" ? childFake : parentFake));
  const parent = spawnChild(capDir, { name: parentName });
  const childId = manager.spawn(pi, ctx, "general-purpose", "child work", { description: "child", parentAgentId: parent.id, depth: 2 });
  await settle();
  const child = manager.getRecord(childId) as AgentRecord;
  expect(child.status).toBe("running");
  return { parent, child, parentFake, childFake };
};

describe("the report the cap waits for", () => {
  it("a report to @parent through the nested SendMessage counts for the sender", async () => {
    const { parent, child } = await parentWithNestedChild();
    const answer = await childSendMessage(child.id, 2).execute("call-1", { to: "@parent", message: "the report" });
    expect(answer.isError).toBeFalsy();
    expect(lifeOf(child.id)?.reportAt).toEqual(expect.any(Number));
    // Only the sender's own interval is satisfied: the parent's cap waits for its own report.
    expect(lifeOf(parent.id)?.reportAt).toBeUndefined();
    // A nested child's owner is a record, so "@parent" never reaches main.
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("a report to main counts for a top-level child, and main is not a nested child's owner", async () => {
    const child = fakeChild();
    runChild(child);
    const top = spawnChild(capDir);
    await settle();
    await childSendMessage(top.id, 1).execute("call-1", { to: "main", message: "the report" });
    expect(lifeOf(top.id)?.reportAt).toEqual(expect.any(Number));
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    // The same message from a nested child is not the report its owner asked for.
    const { child: nested } = await parentWithNestedChild();
    await childSendMessage(nested.id, 2).execute("call-2", { to: "main", message: "the report" });
    expect(lifeOf(nested.id)?.reportAt).toBeUndefined();
  });

  it("a report to the owner's name counts", async () => {
    const { child } = await parentWithNestedChild("lead");
    await childSendMessage(child.id, 2).execute("call-1", { to: "lead", message: "the report" });
    expect(lifeOf(child.id)?.reportAt).toEqual(expect.any(Number));
  });

  it("a wildcard that reaches the owner counts, and no wildcard reaches main", async () => {
    const child = fakeChild();
    runChild(child);
    const top = spawnChild(capDir);
    await settle();
    // A top-level child's owner is main, which is not a record: a wildcard has nothing to reach.
    const answer = await childSendMessage(top.id, 1).execute("call-1", { to: "*", message: "the report" });
    expect(answer.isError).toBe(true);
    expect(lifeOf(top.id)?.reportAt).toBeUndefined();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    // A nested child's owner is a running record, so the same wildcard counts.
    const { child: nested } = await parentWithNestedChild();
    await childSendMessage(nested.id, 2).execute("call-2", { to: "*", message: "the report" });
    expect(lifeOf(nested.id)?.reportAt).toEqual(expect.any(Number));
  });

  it("a sibling, a refusal, a self-send and an unreachable target do not count", async () => {
    const { parent, child } = await parentWithNestedChild();
    const siblingId = manager.spawn(pi, ctx, "general-purpose", "sibling work", { description: "sibling", parentAgentId: parent.id, depth: 2 });
    await settle();
    const tool = childSendMessage(child.id, 2);
    await tool.execute("call-1", { to: siblingId, message: "hello sibling" });
    expect(lifeOf(child.id)?.reportAt).toBeUndefined();
    const refused = await tool.execute("call-2", { to: "no-such-agent", message: "hello" });
    expect(refused.isError).toBe(true);
    expect(lifeOf(child.id)?.reportAt).toBeUndefined();
    const self = await tool.execute("call-3", { to: child.id, message: "hello me" });
    expect(self.isError).toBe(true);
    expect(lifeOf(child.id)?.reportAt).toBeUndefined();
  });

  it("a report before the steer does not satisfy the interval", async () => {
    const child = fakeChild();
    runChild(child);
    const record = spawnChild(capDir);
    await settle();
    manager.noteOwnerReport(record.id);
    const before = lifeOf(record.id)?.reportAt;
    expect(before).toEqual(expect.any(Number));
    child.toolStart();
    vi.advanceTimersByTime(STEER_AT_MS);
    expect(lifeOf(record.id)?.capSteerAt).toBeGreaterThan(before as number);
    // The report predates the deadline: the interval still interrupts the tool.
    vi.advanceTimersByTime(INTERRUPT_AT_MS - STEER_AT_MS);
    await settle();
    expect(child.abort).toHaveBeenCalledTimes(1);
    expect(lastWake(child)?.content).toContain("The time cap interrupted the command");
  });

  it("a grandchild's report satisfies the grandchild's interval only", async () => {
    const { parent, child } = await parentWithNestedChild();
    const grandchildId = manager.spawn(pi, ctx, "general-purpose", "grandchild work", { description: "grandchild", parentAgentId: child.id, depth: 3 });
    await settle();
    await childSendMessage(grandchildId, 3).execute("call-1", { to: child.id, message: "the report" });
    expect(lifeOf(grandchildId)?.reportAt).toEqual(expect.any(Number));
    expect(lifeOf(child.id)?.reportAt).toBeUndefined();
    expect(lifeOf(parent.id)?.reportAt).toBeUndefined();
  });
});

describe("nested pause", () => {
  it("the issue's sequence: the parent's resume opens with the paused note, and the continued child's result reaches it", async () => {
    const parentFake = fakeChild();
    const childFake = fakeChild();
    const dir = mkdtempSync(join(tmpdir(), "run-cap-session-"));
    dirs.push(dir);
    const withFile = (fake: FakeChild) => {
      const sessions = SessionManager.create(dir, join(dir, "sessions"));
      sessions.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
      fake.sessionManager = { ...fake.sessionManager, getSessionFile: () => sessions.getSessionFile()! };
    };
    withFile(parentFake);
    withFile(childFake);
    runFakes((prompt) => (prompt === "child work" ? childFake : parentFake));
    const parent = spawnChild(capDir);
    const child = manager.spawn(pi, ctx, "general-purpose", "child work", { description: "child", parentAgentId: parent.id, depth: 2 });
    await settle();
    // The parent ends by its own settle while its child still runs: the cap plays no part.
    parentFake.end("done");
    await quietSettle();
    expect(manager.getRecord(child)).toMatchObject({ status: "stopped", endedBy: "pause" });
    expect(parent.limitReason).toBeUndefined();
    // The completion notification carries the pointer in its own section, in the crash notice's voice.
    expect(manager.pausedChildrenNotice(parent.id)).toContain(`1 nested child was paused when ${parent.id} (work) ended: ${child} "child"`);
    expect(parent.result ?? "").not.toContain("paused with parent:");

    // The orchestrator's SendMessage resumes the parent; its prompt opens with the paused note.
    const prompts: string[] = [];
    vi.mocked(createChildSession).mockResolvedValueOnce(parentFake as unknown as AgentSession);
    vi.mocked(resumeAgent).mockImplementationOnce(async (_session, prompt) => {
      prompts.push(prompt);
      parentFake.begin();
      return new Promise(() => {}) as never;
    });
    expect(await manager.deliver(parent.id, "continue")).toBe("resumed");
    expect(prompts[0]).toContain("Your nested child was paused when your run ended:");
    expect(prompts[0]).toContain(`SendMessage({ to: "${child}", message: "continue" })`);
    expect(prompts[0]).toContain("without asking the user");
    expect(prompts[0]).toContain(child);
    expect(prompts[0]).toContain('"child"');

    // The parent continues it with its nested SendMessage tool: the child resumes and finishes.
    vi.mocked(createChildSession).mockResolvedValueOnce(childFake as unknown as AgentSession);
    vi.mocked(resumeAgent).mockImplementationOnce(async () => ({ text: "DONE" }) as never);
    const send = childSendMessage(parent.id, 1);
    const answer = await send.execute("call-1", { to: child, message: "do the short second step now and report" });
    expect(answer.content[0].text).toContain("resumed");
    vi.advanceTimersByTime(500);
    await settle();
    expect(manager.getRecord(child)).toMatchObject({ status: "completed", result: "DONE" });
    expect(manager.getRecord(child)!.endedBy).toBeUndefined();

    // The completion surface hands the child's text to its parent: one subagent-notification, and the result is delivered.
    manager.deliverNested(manager.getRecord(child)!, "DONE");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    await settle();
    const wake = parentFake.sendCustomMessage.mock.calls.at(-1)?.[0];
    expect(wake?.customType).toBe("subagent-notification");
    expect(wake?.content).toContain("DONE");
    parentFake.deliver();
    await settle();
    expect(manager.getRecord(child)!.resultDelivered).toBe(true);
  });

  it("a paused child's result is never handed to its parent", async () => {
    const { child, parentFake } = await parentWithNestedChild();
    parentFake.end("done");
    await quietSettle();
    expect(manager.getRecord(child.id)).toMatchObject({ status: "stopped", endedBy: "pause" });
    const deliver = vi.spyOn(manager, "deliver");

    manager.deliverNested(manager.getRecord(child.id)!, "partial");
    await settle();

    expect(deliver).not.toHaveBeenCalled();
    expect(manager.getRecord(child.id)!.resultDelivered).toBeFalsy();
  });
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
