/**
 * reload-handover.test.ts — the hand-over unit: buffering until an activation
 * attaches, the version filter on the published list, the DTO shape, and what
 * the old manager moves (idle subtrees, queued specs, draining runs) when it
 * shuts down for a reload. The manager's runner is mocked; sessions are fakes.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, setQuietMs } from "../src/agent-manager.js";
import { IMPL_KEY, publishImpl } from "../src/impl-route.js";
import type { RetainedSettled } from "../src/ledger.js";
import type { NestedAgentManager } from "../src/nested-tools.js";
import {
  type AgentDto,
  type DrainingPool,
  fromDto,
  frontierOf,
  HANDOVER_KEY,
  type HandoverEvent,
  type HandoverItem,
  publishHandovers,
  ReloadHandover,
  slotHoldersOf,
  takeHandovers,
  takeNudgeEntries,
  takeRetainedOf,
  takeUnreportedOf,
  toDto,
  toSpawnData,
  writtenOf,
} from "../src/reload-handover.js";
import type { AgentRecord } from "../src/types.js";
import { addUsage, type LifetimeUsage } from "../src/usage.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(), createChildSession: vi.fn() };
});

import {
  attachSessionLifecycle,
  type ChildSessionSettings,
  createChildSession,
  resumeAgent,
  runAgent,
} from "../src/agent-runner.js";

setQuietMs(20);

type RunResult = Awaited<ReturnType<typeof runAgent>>;

const mockPi = {} as unknown as ExtensionAPI;
const mockCtx = { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as unknown as ExtensionContext;

/** A session's cumulative totals, as `getSessionStats()` reports them; tests move them to simulate spend. */
type FakeStats = { input: number; output: number; cacheWrite: number; cacheRead: number; cost: number };

const fakeSession = (stats: FakeStats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }) =>
  ({ getSessionStats: () => ({ tokens: { input: stats.input, output: stats.output, cacheRead: stats.cacheRead, cacheWrite: stats.cacheWrite, total: stats.input + stats.output + stats.cacheRead + stats.cacheWrite }, cost: stats.cost }), dispose: vi.fn(), subscribe: () => () => {}, sessionId: "child", agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }), sessionManager: { getSessionId: () => "child-session", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } }) as unknown as AgentSession;

const finishedRun = (text: string, session = fakeSession()): RunResult =>
  ({ responseText: text, session, aborted: false, steered: false }) as unknown as RunResult;

/** Runs once and hosts its child the way the runner does, so the settled record can reopen. */
const hostedRunOnce = (text: string) =>
  vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, opts) => {
    const session = fakeSession();
    opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
    opts.onSessionCreated?.(session, attachSessionLifecycle(session));
    return finishedRun(text, session);
  });

/** Reopens a settled record's child from its session file or memory, as the Agent tool does before a resume. */
const reopen = async (manager: AgentManager, id: string) => {
  vi.mocked(createChildSession).mockResolvedValueOnce(fakeSession());
  await manager.restoreSession(id);
};

const dtoOf = (id: string): AgentDto => toDto({ id, status: "completed" } as unknown as AgentRecord);

/** A run that stays in flight until the returned function is called. */
function controlledRun(text: string): () => void {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(runAgent).mockImplementationOnce(async () => {
    await gate;
    return finishedRun(text);
  });
  return finish;
}

const stubPool: DrainingPool = { runningCount: () => 0, abortAll: () => 0, dispose: () => {}, ownAgents: () => [] };

const slotFreed: HandoverEvent = { kind: "slotFreed" };

describe("ReloadHandover buffering", () => {
  it("replays events buffered before attach in order, then delivers live events", () => {
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    handover.emit(slotFreed);
    handover.emit({ kind: "usage", dto: dtoOf("u"), usage: { input: 1, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 } });
    const seen: HandoverEvent[] = [];
    handover.attach((event) => seen.push(event));
    expect(seen.map((e) => e.kind)).toEqual(["slotFreed", "usage"]);
    handover.emit(slotFreed);
    expect(seen).toHaveLength(3);
  });

  it("buffers again after detach, so an event is never lost between activations", () => {
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    const first: HandoverEvent[] = [];
    handover.attach((event) => first.push(event));
    handover.detach();
    handover.emit(slotFreed);
    expect(first).toHaveLength(0);
    const second: HandoverEvent[] = [];
    handover.attach((event) => second.push(event));
    expect(second.map((e) => e.kind)).toEqual(["slotFreed"]);
  });

  it("hands out its queued specs and nudges once", () => {
    const handover = new ReloadHandover([], [{ id: "q", type: "general-purpose", prompt: "p", options: { description: "d" } }], [{ id: "n1" }], undefined, stubPool);
    expect(handover.take().queued.map((q) => q.id)).toEqual(["q"]);
    const again = handover.take();
    expect(again.queued).toEqual([]);
    expect(handover.takeNudged()).toEqual([{ id: "n1" }]);
    expect(handover.takeNudged()).toEqual([]);
  });

  it("reads a hand-over published before the slot gate: no slotHolders, nudges as plain ids", () => {
    // The shape a release before #107 publishes: its class has no slotHolders field and hands nudges over as ids.
    const older = new ReloadHandover([], [], [], undefined, stubPool);
    Reflect.deleteProperty(older, "slotHolders");
    Object.assign(older, { takeNudged: () => ["n1", "n2"] });
    expect([...slotHoldersOf(older)]).toEqual([]);
    expect(takeNudgeEntries(older)).toEqual([{ id: "n1" }, { id: "n2" }]);
  });

  it("reads a hand-over published before takeUnreported: its delta is still in take", () => {
    const delta: LifetimeUsage = { input: 7, output: 3, cacheWrite: 0 };
    const older = new ReloadHandover([], [], [], delta, stubPool);
    Object.defineProperty(older, "takeUnreported", { value: undefined, configurable: true });
    expect(takeUnreportedOf(older)).toBeUndefined();
    expect(older.take().unreported).toEqual(delta);
  });

  it("publishes the aggregate beside the frontier and its written claim, for a successor that seeds both", () => {
    const aggregate: LifetimeUsage = { input: 7, output: 3, cacheWrite: 0 };
    const frontier = new Map([["agent", { input: 7, output: 3, cacheWrite: 0 }]]);
    const written = new Map<string, LifetimeUsage>();
    const handover = new ReloadHandover([], [], [], aggregate, stubPool, new Map(), new Set(), frontier, written);

    // An older reader does not know either member; its existing take() contract still sees the aggregate.
    expect(handover.take().unreported).toEqual(aggregate);
    expect(frontierOf(handover)).toEqual(frontier);
    expect(writtenOf(handover)).toEqual(written);
  });

  it("recognizes an older publisher by the absence of its frontier member", () => {
    const older = new ReloadHandover([], [], [], { input: 1, output: 0, cacheWrite: 0 }, stubPool);
    Reflect.deleteProperty(older, "frontier");
    Reflect.deleteProperty(older, "written");

    expect(frontierOf(older)).toBeUndefined();
    expect(writtenOf(older)).toBeUndefined();
    expect(older.take().unreported).toEqual({ input: 1, output: 0, cacheWrite: 0 });
  });

  it("takes the unreported spend through the accessor, leaving it in take for a hand-over that has no accessor", () => {
    const delta: LifetimeUsage = { input: 1, output: 0, cacheWrite: 0 };
    const current = new ReloadHandover([], [], [], delta, stubPool);
    expect(takeUnreportedOf(current)).toEqual(delta);
    expect(takeUnreportedOf(current)).toBeUndefined();
    expect(current.take().unreported).toBeUndefined();
  });

  it("hands out the unreported spend alone, leaving the queued specs for the activation that adopts it", () => {
    const spec = { id: "q", type: "general-purpose" as const, prompt: "p", options: { description: "d" } };
    const delta: LifetimeUsage = { input: 1, output: 0, cacheWrite: 0 };
    const handover = new ReloadHandover([], [spec], [], delta, stubPool);

    // Read once, before anything can stop the hand-over, and only that: a queue taken here would not survive a
    // republish to the next activation.
    expect(handover.takeUnreported()).toEqual(delta);
    expect(handover.takeUnreported()).toBeUndefined();
    expect(handover.take().queued).toEqual([spec]);
    expect(handover.takeUnreported()).toBeUndefined();
  });

  it("reads the current hand-over's slot holders and nudge targets unchanged", () => {
    const current = new ReloadHandover([], [], [{ id: "n1", target: "p1" }], undefined, stubPool, new Map(), new Set(["s1"]));
    expect([...slotHoldersOf(current)]).toEqual(["s1"]);
    expect(takeNudgeEntries(current)).toEqual([{ id: "n1", target: "p1" }]);
  });

  it("keeps the idle sessions it holds on detach, for the next activation", () => {
    const idle = fakeSession();
    const handover = new ReloadHandover([{ dto: dtoOf("i"), session: idle }], [], [], undefined, stubPool);
    handover.detach();
    expect(handover.idleItems()).toHaveLength(1);
    expect(idle.dispose).not.toHaveBeenCalled();
  });

  it("replays the usage it buffered, in order, to the consumer that stops it — once", () => {
    const first: LifetimeUsage = { input: 1, output: 2, cacheWrite: 3 };
    const second: LifetimeUsage = { input: 4, output: 5, cacheWrite: 6 };
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    handover.emit({ kind: "usage", dto: dtoOf("u1"), usage: first });
    handover.emit(slotFreed);
    handover.emit({ kind: "usage", dto: dtoOf("u2"), usage: second });

    const replayed: Array<[string, LifetimeUsage]> = [];
    const replay = (dto: AgentDto, usage: LifetimeUsage) => replayed.push([dto.id, usage]);
    handover.stop(replay);
    handover.stop(replay);

    expect(replayed).toEqual([
      ["u1", first],
      ["u2", second],
    ]);
  });

  it("replays a usage event it is given after it stopped", () => {
    const usage: LifetimeUsage = { input: 7, output: 0, cacheWrite: 0 };
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    const replayed: Array<[string, LifetimeUsage]> = [];
    handover.stop((dto, delta) => replayed.push([dto.id, delta]));

    handover.emit({ kind: "usage", dto: dtoOf("late"), usage });

    expect(replayed).toEqual([["late", usage]]);
  });

  it("drops usage as it always did when a reader that knows no sink stops it", () => {
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    const seen: HandoverEvent[] = [];
    handover.attach((event) => seen.push(event));

    handover.stop();
    handover.emit({ kind: "usage", dto: dtoOf("u"), usage: { input: 1, output: 0, cacheWrite: 0 } });

    expect(seen).toEqual([]);
  });

  it("disposes the idle and buffered sessions it holds when stopped", async () => {
    const idle = fakeSession();
    const buffered = fakeSession();
    const handover = new ReloadHandover([{ dto: dtoOf("i"), session: idle }], [], [], undefined, stubPool);
    handover.emit({ kind: "settled", items: [{ dto: dtoOf("b"), session: buffered }] });
    handover.stop();
    await vi.waitFor(() => {
      expect(idle.dispose).toHaveBeenCalledTimes(1);
      expect(buffered.dispose).toHaveBeenCalledTimes(1);
    });
    expect(handover.idleItems()).toEqual([]);
  });

  it("disposes a settled run or a kept item it is given after stop", async () => {
    const late = fakeSession();
    const kept = fakeSession();
    const handover = new ReloadHandover([], [], [], undefined, stubPool);
    handover.stop();
    handover.emit({ kind: "settled", items: [{ dto: dtoOf("l"), session: late }] });
    handover.keepItems([{ dto: dtoOf("k"), session: kept }]);
    await vi.waitFor(() => {
      expect(late.dispose).toHaveBeenCalledTimes(1);
      expect(kept.dispose).toHaveBeenCalledTimes(1);
    });
    expect(handover.idleItems()).toEqual([]);
  });
});

describe("published handovers", () => {
  it("takes any layout that carries the members it calls and keeps the others published", () => {
    const sessionId = "session-version-filter";
    const known = new ReloadHandover([], [], [], undefined, stubPool);
    const later = Object.assign(new ReloadHandover([], [], [], undefined, stubPool), { version: 2, futureField: true });
    const unreadable = { version: 3, draining: stubPool, activity: new Map() } as unknown as ReloadHandover;
    publishHandovers(sessionId, [known, later, unreadable]);

    expect(takeHandovers(sessionId)).toEqual([known, later]);
    const store = (globalThis as Record<symbol, unknown>)[HANDOVER_KEY] as Map<string, ReloadHandover[]>;
    expect(store.get(sessionId)).toEqual([unreadable]);
    expect(takeHandovers(sessionId)).toEqual([]);
    publishHandovers(sessionId, []);
  });

  it("keeps a hand-over published when its activity is missing", () => {
    const sessionId = "session-missing-activity";
    const known = new ReloadHandover([], [], [], undefined, stubPool);
    const noActivity = new ReloadHandover([], [], [], undefined, stubPool);
    Reflect.deleteProperty(noActivity, "activity");
    publishHandovers(sessionId, [known, noActivity]);

    expect(takeHandovers(sessionId)).toEqual([known]);
    const store = (globalThis as Record<symbol, unknown>)[HANDOVER_KEY] as Map<string, ReloadHandover[]>;
    expect(store.get(sessionId)).toEqual([noActivity]);
    publishHandovers(sessionId, []);
  });

  it("keeps a hand-over whose draining pool lacks ownAgents published", () => {
    const sessionId = "session-missing-own-agents";
    const known = new ReloadHandover([], [], [], undefined, stubPool);
    const noOwnAgents = new ReloadHandover([], [], [], undefined, { ...stubPool });
    Reflect.deleteProperty(noOwnAgents.draining, "ownAgents");
    publishHandovers(sessionId, [known, noOwnAgents]);

    expect(takeHandovers(sessionId)).toEqual([known]);
    const store = (globalThis as Record<symbol, unknown>)[HANDOVER_KEY] as Map<string, ReloadHandover[]>;
    expect(store.get(sessionId)).toEqual([noOwnAgents]);
    publishHandovers(sessionId, []);
  });
});

describe("DTO and spawn data", () => {
  it("carries the record as plain data and leaves the live handles behind", () => {
    const record = {
      id: "a1",
      type: "general-purpose",
      description: "d",
      status: "completed",
      result: "r",
      abortController: new AbortController(),
      promise: Promise.resolve("r"),
      outputCleanup: () => {},
      session: fakeSession(),
    } as unknown as AgentRecord;
    const dto = toDto(record);
    expect(dto).toMatchObject({ id: "a1", status: "completed", result: "r" });
    expect(dto).not.toHaveProperty("session");
    expect(dto).not.toHaveProperty("abortController");
    expect(dto).not.toHaveProperty("promise");
    expect(dto).not.toHaveProperty("outputCleanup");

    const rebuilt = fromDto(dto);
    expect(rebuilt.session).toBeUndefined();
    expect(rebuilt.abortController).not.toBe(record.abortController);
  });

  it("carries the usage baseline and the fold, and adopts `undefined` for a hand-over that has neither", () => {
    // The baseline is what makes a reload exactly-once: a publisher older than
    // this change sends none, and the successor must read that as "unknown",
    // never as a zero it can book history against.
    const record = {
      id: "a1", status: "completed",
      usageBaseline: { input: 10, output: 5, cacheWrite: 1, cacheRead: 2, cost: 0.5 },
      foldedUsage: { input: 7, output: 3, cacheWrite: 0 },
      lifetimeUsage: { input: 17, output: 8, cacheWrite: 1, cacheRead: 2, cost: 0.5 },
    } as unknown as AgentRecord;

    const rebuilt = fromDto(toDto(record));
    expect(rebuilt.usageBaseline).toEqual(record.usageBaseline);
    expect(rebuilt.foldedUsage).toEqual(record.foldedUsage);

    const legacy = fromDto({ id: "a2", status: "completed" } as unknown as AgentDto);
    expect(legacy.usageBaseline).toBeUndefined();
    expect(legacy.foldedUsage).toBeUndefined();
  });

  it("drops the callbacks and the abort signal from spawn options", () => {
    const data = toSpawnData({
      description: "d",
      signal: new AbortController().signal,
      onToolActivity: () => {},
      onTextDelta: () => {},
    });
    expect(data).toEqual({ description: "d" });
  });
});

describe("AgentManager hand-over", () => {
  const managers: AgentManager[] = [];
  const track = (manager: AgentManager) => {
    managers.push(manager);
    return manager;
  };

  beforeEach(() => {
    vi.mocked(runAgent).mockReset();
  });

  afterEach(() => {
    for (const manager of managers.splice(0)) manager.dispose();
    Reflect.deleteProperty(globalThis, IMPL_KEY);
    vi.restoreAllMocks();
  });

  it("publishes the old aggregate alongside the frontier for an older successor", () => {
    const manager = track(new AgentManager());
    const aggregate: LifetimeUsage = { input: 7, output: 3, cacheWrite: 0 };
    const frontier = new Map([["agent", { input: 7, output: 3, cacheWrite: 0 }]]);
    const written = new Map([["agent", { input: 5, output: 0, cacheWrite: 0 }]]);
    const handover = manager.beginDrain([], aggregate, new Map(), frontier, written);

    // A downgraded successor only knows take().unreported; the new frontier is additive, not a replacement.
    expect(handover.take().unreported).toEqual(aggregate);
    expect(frontierOf(handover)).toEqual(frontier);
    // The claim map rides beside it, so the successor seeds both instead of pooling the frontier difference.
    expect(writtenOf(handover)).toEqual(written);
  });

  it("hands a retained settled file to the successor, which journals before unlinking", async () => {
    const old = track(new AgentManager());
    const dir = mkdtempSync(join(tmpdir(), "pi-retained-handover-"));
    const file = join(dir, "settled-child.jsonl");
    writeFileSync(file, "child session");
    hostedRunOnce("settled parent");
    const parentId = old.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(old.getRecord(parentId)?.settled).toBe(true));

    const finishChild = controlledRun("live nested child");
    const childId = old.spawn(mockPi, mockCtx, "general-purpose", "child", { description: "child", parentAgentId: parentId });
    const parent = old.getRecord(parentId);
    if (!parent) throw new Error("parent record missing");
    parent.sessionFile = file;
    parent.usageBaseline = { input: 20, output: 5, cacheWrite: 0, cacheRead: 0, cost: 0 };
    parent.resultDelivered = true;

    const handover = old.beginDrain([], undefined);
    // The nested run keeps the subtree with the draining manager, so removing the settled parent retains its file.
    old.clearCompleted();
    expect(existsSync(file)).toBe(true);
    expect(old.getRecord(parentId)).toBeUndefined();
    expect(old.getRecord(childId)).toBeDefined();

    await old.dispose();
    const retained = takeRetainedOf(handover);
    expect(retained).toEqual<RetainedSettled[]>([{
      id: parentId,
      sessionFile: file,
      total: { input: 20, output: 5, cacheWrite: 0, cacheRead: 0, cost: 0 },
    }]);

    const order: Array<{ existed: boolean; customType: string; data: unknown }> = [];
    const successor = track(new AgentManager());
    successor.setAccountedWriter({
      appendEntry: (customType, data) => order.push({ existed: existsSync(file), customType, data }),
    });
    successor.retireRetained(retained);

    expect(order).toHaveLength(1);
    expect(order[0].existed).toBe(true);
    expect(order[0].customType).toBe("subagents:usage-accounted");
    expect((order[0].data as { agents: Record<string, { total: LifetimeUsage; booked: boolean }> }).agents[parentId])
      .toMatchObject({ total: { input: 20, output: 5 }, booked: false });
    expect(existsSync(file)).toBe(false);
    finishChild();
    rmSync(dir, { recursive: true, force: true });
  });

  it("moves an idle record and keeps the record that is still running", async () => {
    const manager = track(new AgentManager());
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("idle"));
    const idle = manager.spawn(mockPi, mockCtx, "general-purpose", "idle", { description: "idle" });
    await vi.waitFor(() => expect(manager.getRecord(idle)?.settled).toBe(true));

    const finish = controlledRun("busy");
    const running = manager.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const handover = manager.beginDrain([], undefined);

    expect(handover.idleItems().map((item) => item.dto.id)).toEqual([idle]);
    expect(manager.getRecord(idle)).toBeUndefined();
    expect(manager.getRecord(running)?.status).toBe("running");
    finish();
  });

  it("moves an idle parent together with its idle nested child", async () => {
    const manager = track(new AgentManager());
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("parent")).mockResolvedValueOnce(finishedRun("child"));
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(manager.getRecord(parent)?.settled).toBe(true));
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      parentAgentId: parent,
    });
    await vi.waitFor(() => expect(manager.getRecord(child)?.settled).toBe(true));

    const handover = manager.beginDrain([], undefined);

    expect(handover.idleItems().map((item) => item.dto.id)).toEqual([parent, child]);
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
  });

  it("keeps an idle parent with a running nested child until the child settles, then moves both", async () => {
    const manager = track(new AgentManager());
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("parent"));
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(manager.getRecord(parent)?.settled).toBe(true));
    const finish = controlledRun("child");
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      parentAgentId: parent,
    });

    const handover = manager.beginDrain([], undefined);
    const events: HandoverEvent[] = [];
    handover.attach((event) => events.push(event));

    expect(handover.idleItems()).toEqual([]);
    expect(manager.getRecord(parent)).toBeDefined();

    finish();
    await vi.waitFor(() => expect(events.some((event) => event.kind === "settled")).toBe(true));
    const settled = events.find((event) => event.kind === "settled");
    expect(settled?.kind === "settled" ? settled.items.map((item) => item.dto.id) : []).toEqual([parent, child]);
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
  });

  it("keeps an idle nested child under a running parent until the parent settles, then moves both", async () => {
    const manager = track(new AgentManager());
    const finish = controlledRun("parent");
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("child"));
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      parentAgentId: parent,
    });
    await vi.waitFor(() => expect(manager.getRecord(child)?.settled).toBe(true));

    const handover = manager.beginDrain([], undefined);
    const events: HandoverEvent[] = [];
    handover.attach((event) => events.push(event));

    expect(handover.idleItems()).toEqual([]);
    expect(manager.getRecord(child)).toBeDefined();

    finish();
    await vi.waitFor(() => expect(events.some((event) => event.kind === "settled")).toBe(true));
    const settled = events.find((event) => event.kind === "settled");
    expect(settled?.kind === "settled" ? settled.items.map((item) => item.dto.id) : []).toEqual([parent, child]);
  });

  it("keeps a record that a resume marks running before its settled flag clears", async () => {
    let resuming = false;
    let seen: { settled?: boolean; moved: string[] } | undefined;
    const manager: AgentManager = track(
      new AgentManager(undefined, undefined, (record) => {
        if (!resuming) return;
        const settled = record.settled;
        const moved = manager.beginDrain([], undefined).idleItems().map((item) => item.dto.id);
        seen = { settled, moved };
      }),
    );
    hostedRunOnce("idle");
    const idle = manager.spawn(mockPi, mockCtx, "general-purpose", "idle", { description: "idle" });
    await vi.waitFor(() => expect(manager.getRecord(idle)?.settled).toBe(true));

    await reopen(manager, idle);
    vi.mocked(resumeAgent).mockReturnValueOnce(new Promise<never>(() => {}));
    resuming = true;
    manager.resume(idle, "again");
    resuming = false;

    expect(seen).toEqual({ settled: true, moved: [] });
    expect(manager.getRecord(idle)?.status).toBe("running");
  });

  it("keeps an idle parent while its nested child is resumed, before the child's settled flag clears", async () => {
    let resuming = false;
    let moved: string[] | undefined;
    const manager: AgentManager = track(
      new AgentManager(undefined, undefined, () => {
        if (!resuming) return;
        moved = manager.beginDrain([], undefined).idleItems().map((item) => item.dto.id);
      }),
    );
    hostedRunOnce("parent");
    hostedRunOnce("child");
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(manager.getRecord(parent)?.settled).toBe(true));
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      parentAgentId: parent,
    });
    await vi.waitFor(() => expect(manager.getRecord(child)?.settled).toBe(true));

    await reopen(manager, child);
    vi.mocked(resumeAgent).mockReturnValueOnce(new Promise<never>(() => {}));
    resuming = true;
    manager.resume(child, "again");
    resuming = false;

    expect(moved).toEqual([]);
    expect(manager.getRecord(parent)).toBeDefined();
  });

  it("stops the old manager's cleanup interval once its last draining record leaves", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const manager = track(new AgentManager());
    const cleanup = intervals.mock.results[intervals.mock.calls.findIndex(([, ms]) => ms === 60_000)]?.value;
    const clear = vi.spyOn(globalThis, "clearInterval");
    const finish = controlledRun("busy");
    const running = manager.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    manager.beginDrain([], undefined);

    expect(clear).not.toHaveBeenCalledWith(cleanup);
    finish();
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith(cleanup));
    expect(manager.getRecord(running)).toBeUndefined();
  });

  it("stops the old manager's cleanup interval at the drain when it holds nothing", () => {
    const clear = vi.spyOn(globalThis, "clearInterval");
    track(new AgentManager()).beginDrain([], undefined);

    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("moves queued spawns with their id and leaves them out of the old manager", () => {
    const manager = track(new AgentManager(undefined, 1));
    const finish = controlledRun("busy");
    manager.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const queued = manager.spawn(mockPi, mockCtx, "general-purpose", "later", { description: "later", signal: new AbortController().signal });
    expect(manager.getRecord(queued)?.status).toBe("queued");

    const taken = manager.beginDrain([], undefined).take();

    expect(taken.queued.map((spec) => spec.id)).toEqual([queued]);
    expect(taken.queued[0]).toMatchObject({ type: "general-purpose", prompt: "later" });
    expect(taken.queued[0].options).not.toHaveProperty("signal");
    expect(manager.getRecord(queued)).toBeUndefined();
    finish();
  });

  it("starts a queued nested child at the drain and hands its slot over with its parent", async () => {
    const manager = track(new AgentManager(undefined, 1));
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("parent"));
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(manager.getRecord(parent)?.settled).toBe(true));
    const finishBusy = controlledRun("busy");
    const busy = manager.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const finishChild = controlledRun("child");
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "child", { description: "child", parentAgentId: parent });
    expect(manager.getRecord(child)?.status).toBe("queued");

    const handover = manager.beginDrain([], undefined);

    expect(handover.take().queued).toEqual([]);
    expect(manager.getRecord(child)?.status).toBe("running");
    expect(handover.slotHolders).toEqual(new Set([busy, child]));
    finishBusy();
    finishChild();
    await vi.waitFor(() => expect(handover.slotHolders.size).toBe(0));
  });

  it("settles a draining run into the handover, not the old onComplete", async () => {
    const onComplete = vi.fn();
    const manager = track(new AgentManager(onComplete));
    const finish = controlledRun("busy");
    const running = manager.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const handover = manager.beginDrain([], undefined);
    // The draining pool reports no count at once; the run's slot stays in the hand-over until the run settles.
    expect(handover.draining.runningCount()).toBe(0);
    expect(handover.slotHolders.has(running)).toBe(true);

    const events: HandoverEvent[] = [];
    handover.attach((event) => events.push(event));
    finish();
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(["settled", "slotFreed"]));
    const settled = events[0];
    expect(settled.kind === "settled" && settled.items.map((item) => item.dto.id)).toEqual([running]);
    expect(handover.slotHolders.has(running)).toBe(false);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("counts draining runs against the new manager's maxConcurrent", async () => {
    const old = track(new AgentManager(undefined, 1));
    const finish = controlledRun("busy");
    old.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const handover = old.beginDrain([], undefined);

    // The reload path adopts the draining runs' slots on the new root, then sets the pools (src/index.ts).
    const next = track(new AgentManager(undefined, 1));
    next.adoptSlotHolders(handover.slotHolders);
    next.setDrainingPools([handover.draining]);
    // The live root holds the slot pair: the old run's release reaches the new manager.
    publishImpl(() => ({ manager: next as unknown as NestedAgentManager, pi: mockPi }), () => undefined, {
      acquireSlot: (id, signal) => next.acquireSlot(id, signal),
      releaseSlot: (id) => next.releaseSlot(id),
    });
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("waited"));
    const waiting = next.spawn(mockPi, mockCtx, "general-purpose", "waits", { description: "waits" });
    expect(next.getRecord(waiting)?.status).toBe("queued");
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);

    finish();
    await vi.waitFor(() => expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2));
  });

  it("still counts a pre-C draining pool that reports only runningCount() against poolFull()", () => {
    const next = track(new AgentManager(undefined, 1));
    next.setDrainingPools([{ ...stubPool, runningCount: () => 1 }]);
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("waited"));
    const waiting = next.spawn(mockPi, mockCtx, "general-purpose", "waits", { description: "waits" });
    expect(next.getRecord(waiting)?.status).toBe("queued");
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();

    next.setDrainingPools([]);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
  });

  it("adopts a handed-over record as settled and notifies only when asked", async () => {
    const old = track(new AgentManager());
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("idle"));
    const idle = old.spawn(mockPi, mockCtx, "general-purpose", "idle", { description: "idle" });
    await vi.waitFor(() => expect(old.getRecord(idle)?.settled).toBe(true));
    const [item] = old.beginDrain([], undefined).idleItems();

    const onComplete = vi.fn();
    const next = track(new AgentManager(onComplete));
    const adopted = next.adopt(item, false, { appendEntry: () => undefined });
    expect(next.getRecord(idle)).toBe(adopted);
    expect(adopted.settled).toBe(true);
    // The old run tore its child down at settle, so the handed-over item carries no live session.
    expect(item.session).toBeUndefined();
    expect(adopted.session).toBeUndefined();
    expect(onComplete).not.toHaveBeenCalled();

    next.adopt({ dto: { ...item.dto, id: "other" } }, true, { appendEntry: () => undefined });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  // /agent in a child view writes the profile's scope into the record's resume request (native-view.ts
  // writeChildProfile): childSettings.scopedModels, plus invocation.profile for the label. Both ride the
  // hand-over whole, so a re-pointed settled child resumes on its new scope (#265). A ledger-recovered
  // record has neither, which is the one case that resumes on its spawn type's scope.
  it("carries a settled child's /agent re-point into its resumed scope", async () => {
    const spawned = { provider: "faux", id: "spawned" };
    const narrow = { provider: "faux", id: "narrow" };
    const old = track(new AgentManager());
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, opts) => {
      const session = fakeSession();
      opts.onChildSettings?.({ effectiveCwd: "/tmp", scopedModels: [{ model: spawned }] } as unknown as ChildSessionSettings);
      opts.onSessionCreated?.(session, attachSessionLifecycle(session));
      return finishedRun("settled", session);
    });
    const id = old.spawn(mockPi, mockCtx, "general-purpose", "child", { description: "child" });
    await vi.waitFor(() => expect(old.getRecord(id)?.settled).toBe(true));
    const record = old.getRecord(id);
    if (!record?.childSettings) throw new Error("the settled record has no child settings");
    record.childSettings.scopedModels = [{ model: narrow }] as unknown as ChildSessionSettings["scopedModels"];
    record.invocation = { ...record.invocation, profile: "narrow" };

    const [item] = old.beginDrain([], undefined).idleItems();
    const next = track(new AgentManager());
    next.adopt(item, false, { appendEntry: () => undefined });
    vi.mocked(createChildSession).mockClear().mockResolvedValueOnce(fakeSession());
    await next.restoreSession(id);

    const settings = vi.mocked(createChildSession).mock.calls.at(-1)?.[0] as ChildSessionSettings;
    expect(settings.scopedModels.map((entry) => entry.model.id)).toEqual(["narrow"]);
  });

  it("tears down a settled item that still holds a live session when adopted", async () => {
    const header = { type: "session", id: "h", version: 3, timestamp: "t", cwd: "/tmp" };
    const entry = { type: "message", id: "e" };
    const emit = vi.fn(async () => {});
    const dispose = vi.fn();
    const session = {
      isStreaming: false,
      abort: vi.fn(async () => {}),
      extensionRunner: { emit },
      dispose,
      getSessionStats: () => ({}),
      agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }), sessionManager: { getSessionId: () => "child-session", getSessionFile: () => undefined, getHeader: () => header, getEntries: () => [entry] },
    };
    const next = track(new AgentManager());
    const adopted = next.adopt({ dto: dtoOf("late"), session: session as unknown as AgentSession }, false, { appendEntry: () => undefined });
    expect(adopted.session).toBeUndefined();
    expect(adopted.sessionSnapshot).toBeDefined();
    expect(adopted.memoryEntries).toEqual([header, entry]);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
  });

  it("refuses to reopen an adopted record until its old live session is torn down", async () => {
    let finishAbort: () => void = () => {};
    const abort = vi.fn(() => new Promise<void>((resolve) => { finishAbort = resolve; }));
    const dispose = vi.fn();
    const session = {
      isStreaming: false,
      abort,
      extensionRunner: { emit: vi.fn(async () => {}) },
      dispose,
      getSessionStats: () => ({}),
      sessionManager: { getSessionFile: () => "/tmp/adopted.jsonl", getHeader: () => undefined, getEntries: () => [] },
    };
    const next = track(new AgentManager());
    const adopted = next.adopt({ dto: { ...dtoOf("late"), sessionFile: "/tmp/adopted.jsonl" }, session: session as unknown as AgentSession }, false, { appendEntry: () => undefined });
    expect(adopted.transition).toBe("teardown");
    expect(await next.restoreSession(adopted.id)).toBeUndefined();
    finishAbort();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(adopted.transition).toBeUndefined());
  });

  it("lists, finds and aborts a draining record through the new manager", async () => {
    const old = track(new AgentManager());
    const finish = controlledRun("busy");
    const busy = old.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const handover = old.beginDrain([], undefined);

    const next = track(new AgentManager());
    next.setDrainingPools([handover.draining]);
    expect(next.listAgents().map((r) => r.id)).toEqual([busy]);
    expect(next.getRecord(busy)?.status).toBe("running");

    expect(next.abort(busy)).toBe(true);
    expect(next.getRecord(busy)?.status).toBe("stopped");
    finish();
  });

  it("lists an adopted record once when its draining pool still holds it", async () => {
    const old = track(new AgentManager());
    const finish = controlledRun("busy");
    const busy = old.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const handover = old.beginDrain([], undefined);

    const next = track(new AgentManager());
    next.setDrainingPools([handover.draining]);
    const adopted = next.adopt({ dto: dtoOf(busy) }, false, { appendEntry: () => undefined });
    expect(next.listAgents()).toEqual([adopted]);
    expect(next.getRecord(busy)).toBe(adopted);
    finish();
  });

  it("lists a draining run once after a second hand-over", () => {
    const first = track(new AgentManager());
    const finish = controlledRun("busy");
    const busy = first.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });
    const firstHandover = first.beginDrain([], undefined);

    const second = track(new AgentManager());
    second.setDrainingPools([firstHandover.draining]);
    const secondHandover = second.beginDrain([], undefined);

    const third = track(new AgentManager());
    third.setDrainingPools([firstHandover.draining, secondHandover.draining]);
    expect(third.listAgents().map((r) => r.id)).toEqual([busy]);
    expect(third.getRecord(busy)?.status).toBe("running");
    finish();
  });

  it("adopts a record even when the completion surface throws", () => {
    const manager = track(
      new AgentManager(() => {
        throw new Error("surface");
      }),
    );
    expect(() => manager.adopt({ dto: dtoOf("late") }, true, { appendEntry: () => undefined })).not.toThrow();
    expect(manager.getRecord("late")?.settled).toBe(true);
  });

  it("announces a parent once across two reloads when hand-overs move it with its nested child", async () => {
    const announced = vi.fn();
    const first = track(new AgentManager(announced));
    vi.mocked(runAgent).mockResolvedValueOnce(finishedRun("parent"));
    const parent = first.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent" });
    await vi.waitFor(() => expect(first.getRecord(parent)?.settled).toBe(true));
    expect(announced).toHaveBeenCalledTimes(1);

    const finish = controlledRun("child");
    const child = first.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      parentAgentId: parent,
    });
    const firstHandover = first.beginDrain([], undefined);
    const events: HandoverEvent[] = [];
    firstHandover.attach((event) => events.push(event));
    finish();
    await vi.waitFor(() => expect(events.some((event) => event.kind === "settled")).toBe(true));
    const settled = events.find((event) => event.kind === "settled");
    const items = settled?.kind === "settled" ? settled.items : [];
    expect(items.map((item) => item.dto.id)).toEqual([parent, child]);

    const reannounced = vi.fn();
    const second = track(new AgentManager(reannounced));
    second.adopt(items[0], true);
    second.adopt(items[1], false);
    const idle = second.beginDrain([], undefined).idleItems();
    expect(idle.map((item) => item.dto.id)).toEqual([parent, child]);

    const third = track(new AgentManager(reannounced));
    third.adopt(idle[0], true);
    expect(reannounced).not.toHaveBeenCalled();
  });

  it("announces a resumed run again after a hand-over carried its earlier announcement", async () => {
    const announced = vi.fn();
    const first = track(new AgentManager(announced));
    hostedRunOnce("idle");
    const idle = first.spawn(mockPi, mockCtx, "general-purpose", "idle", { description: "idle" });
    await vi.waitFor(() => expect(first.getRecord(idle)?.settled).toBe(true));
    expect(announced).toHaveBeenCalledTimes(1);

    const [item] = first.beginDrain([], undefined).idleItems();
    const reannounced = vi.fn();
    const next = track(new AgentManager(reannounced));
    next.adopt(item, false);

    await reopen(next, idle);
    vi.mocked(resumeAgent).mockResolvedValueOnce(finishedRun("again"));
    next.resume(idle, "again");
    await vi.waitFor(() => expect(reannounced).toHaveBeenCalledTimes(1));
  });

  it("pools a draining run's spend exactly once across the hand-over: read, replay, settle, bind", async () => {
    // The whole reload chain in one test, because no single link makes it
    // exactly-once: the old activation's reads (each one advancing its baseline),
    // the `usage` events its draining run emits, the settle read's baseline
    // travelling in the settled DTO, and the successor's later bind seeing a zero
    // delta. Drop any one and the pool total stops matching the file.
    const oldPool: LifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };
    const newPool: LifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };
    const first = track(new AgentManager(undefined, undefined, undefined, undefined, (_r, u) => addUsage(oldPool, u)));
    const stats: FakeStats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
    let hook!: () => void;
    let finish!: () => void;
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, opts) => {
      const session = fakeSession(stats);
      opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
      opts.onSessionCreated?.(session, attachSessionLifecycle(session));
      hook = () => opts.onUsage?.();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return finishedRun("drained", session);
    });
    const id = first.spawn(mockPi, mockCtx, "general-purpose", "busy", { description: "busy" });

    // (1) A read before the reload: its delta is the old activation's, and the record's baseline moves past it.
    Object.assign(stats, { input: 100, output: 50 });
    hook();
    expect(oldPool).toMatchObject({ input: 100, output: 50 });

    const handover = first.beginDrain([], { ...oldPool });
    const second = track(new AgentManager(undefined, undefined, undefined, undefined, (_r, u) => addUsage(newPool, u)));
    const settled: HandoverItem[] = [];
    handover.attach((event) => {
      if (event.kind === "usage") second.replayUsage(fromDto(event.dto), event.usage);
      else if (event.kind === "settled") settled.push(...event.items);
    });
    const carried = takeUnreportedOf(handover);
    if (carried) addUsage(newPool, carried);

    // (2) The draining run reads again and its delta replays to the adopter.
    Object.assign(stats, { input: 200, output: 100 });
    hook();
    // The carried 100/50 plus this replay's 100/50.
    expect(newPool).toMatchObject({ input: 200, output: 100 });

    // (3) Its tail lands in the settle read, and that baseline is what the settled DTO carries.
    Object.assign(stats, { input: 300, output: 150 });
    finish();
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    const [item] = settled;
    expect(item.dto.usageBaseline).toMatchObject({ input: 300, output: 150 });

    // (4) Adoption binds nothing; the successor's own bind is what must see zero.
    second.adopt(item, false);
    vi.mocked(createChildSession).mockResolvedValueOnce(fakeSession(stats));
    await second.restoreSession(id);

    // The file holds 300/150, the pool holds exactly that, and the record's own lifetime is it too.
    const pooled = { input: newPool.input, output: newPool.output };
    expect(pooled).toEqual({ input: 300, output: 150 });
    expect(second.getRecord(id)!.lifetimeUsage).toMatchObject({ input: 300, output: 150 });
  });
});
