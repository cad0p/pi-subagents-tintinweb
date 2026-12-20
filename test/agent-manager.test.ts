import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerBackgroundWorkProvider } from "@cad0p/pi-background-work";
import { type AgentSession, type ExtensionAPI, type ExtensionContext, getAgentDir, ProjectTrustStore, type SessionEntry, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, NUDGE_HOLD_MS, setQuietMs } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import { listSubagentWork } from "../src/background-work.js";
import { toDto } from "../src/reload-handover.js";
import type { AgentConfig, AgentRecord } from "../src/types.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(), createChildSession: vi.fn(actual.createChildSession) };
});

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  // The manager gates worktree creation on the project switch; the mock must
  // expose it or every worktree spawn throws a TypeError instead.
  isWorktreeIsolationEnabled: vi.fn(() => true),
  // spawn() compares a requested cwd with the caller's through it (#360).
  realOrSelf: vi.fn((path: string) => path),
  // A resume of a worktree record recreates the copy it settled from; the #360 test needs the success path.
  recreateWorktree: vi.fn(() => undefined),
}));

import {
  attachSessionLifecycle,
  type ChildSessionSettings,
  createChildSession,
  type RunOptions,
  resumeAgent,
  runAgent,
  setDefaultMaxTurns,
} from "../src/agent-runner.js";
import { getSessionContextPercent } from "../src/usage.js";
import { isWorktreeIsolationEnabled, pruneWorktrees, realOrSelf } from "../src/worktree.js";

// Settles wait a quiet window; a few ms keeps the suite fast (production keeps 1000 ms).
setQuietMs(20);

const mockPi = {} as any;
/** A live parent context: the manager snapshots these values in spawn(), so every spawn path needs them. */
const mockCtx = {
  cwd: "/tmp",
  sessionManager: {
    getSessionId: () => "parent-session",
    getSessionFile: () => undefined,
    getSessionDir: () => "/sessions",
    getBranch: () => [],
  },
  getSystemPrompt: () => "parent prompt",
  isProjectTrusted: () => true,
  modelRegistry: { find: () => undefined, getAvailable: () => [] },
  ui: { theme: undefined },
} as any;

/** A session's cumulative totals, as the manager reads them. Move the fields to simulate spend. */
type MockStats = { input: number; output: number; cacheWrite: number; cacheRead: number; cost: number };

/** Fake child session. `sessionManager.getSessionFile` is what the manager
 *  captures as the record's session file (undefined: nothing to retain), and
 *  `stats` is what `getSessionStats()` reports: a fresh session starts at zero,
 *  and a test moves it to simulate what pi appended. */
const mockSession = (initial: Partial<MockStats> = {}) => {
  const stats: MockStats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, ...initial };
  return ({
  stats,
  getSessionStats: () => ({
    tokens: { input: stats.input, output: stats.output, cacheRead: stats.cacheRead, cacheWrite: stats.cacheWrite, total: stats.input + stats.output + stats.cacheRead + stats.cacheWrite },
    cost: stats.cost,
  }),
  dispose: vi.fn(),
  subscribe: () => () => {},
  sessionId: "child-session-id",
  isStreaming: false,
  agent: { state: { isStreaming: false }, hasQueuedMessages: () => false, peekQueuedMessages: vi.fn((): unknown[] => []) }, clearQueue: () => ({ steering: [], followUp: [] }),
  sendCustomMessage: () => Promise.resolve(),
  sessionManager: { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] },
} as any);
};

/**
 * A fake child session whose entries back its stats: each `spend` appends an assistant message and
 * moves the totals pi would report, so a live read derives the #247 breakdown from real input.
 */
const entryBackedSession = () => {
  const entries: SessionEntry[] = [];
  const stats: MockStats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
  return {
    ...mockSession(),
    getSessionStats: () => ({
      tokens: { input: stats.input, output: stats.output, cacheRead: stats.cacheRead, cacheWrite: stats.cacheWrite, total: stats.input + stats.output + stats.cacheRead + stats.cacheWrite },
      cost: stats.cost,
    }),
    sessionManager: { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => entries },
    spend(provider: string, model: string, usage: LifetimeUsage) {
      stats.input += usage.input;
      stats.output += usage.output;
      stats.cacheWrite += usage.cacheWrite;
      stats.cacheRead += usage.cacheRead ?? 0;
      stats.cost += usage.cost ?? 0;
      entries.push({
        type: "message", id: `m-${entries.length}`, parentId: null, timestamp: new Date().toISOString(),
        message: {
          role: "assistant", content: [], provider, model,
          usage: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite, totalTokens: usage.input + usage.output + (usage.cacheRead ?? 0) + usage.cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost ?? 0 } },
        },
      } as unknown as SessionEntry);
    },
  };
};

/** Host a child the way the runner does: settings first, then the session with its lifecycle. */
const hostChild = (opts: RunOptions, session: any) => {
  opts.onChildSettings?.({ effectiveCwd: "/tmp" } as ChildSessionSettings);
  opts.onSessionCreated?.(session, attachSessionLifecycle(session));
};

/** A usage delta's full shape, for comparing a record's lifetime. */
const lifetime = (input: number, output: number, cacheWrite: number, cacheRead = 0, cost = 0) => ({
  input, output, cacheWrite, cacheRead, cost,
});

/** Reopen a settled record's child from its session file, as the Agent tool does before a resume. */
const reopen = async (manager: AgentManager, id: string, child: any = mockSession()) => {
  vi.mocked(createChildSession).mockResolvedValueOnce(child);
  await manager.restoreSession(id);
};

const resolvedRun = (session?: any) =>
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
    const child = session ?? mockSession();
    hostChild(opts, child);
    return { responseText: "done", session: child, aborted: false, steered: false } as any;
  });

describe("AgentManager — tool-use counting", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("counts real tool events, not the spawn-time diagnostics that ride the same channel", async () => {
    manager = new AgentManager(() => {});
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      const child = mockSession();
      hostChild(opts, child);
      opts.onToolActivity?.({ type: "start", toolName: "read" });
      opts.onToolActivity?.({ type: "end", toolName: "read" });
      // Diagnostics from all three channels — a dropped scoped_models entry, an
      // extension mismatch, a refused tool. None of them is a tool use.
      opts.onToolActivity?.({ type: "end", toolName: 'scoped-models-error:scoped_models: no models match pattern "x"' });
      opts.onToolActivity?.({ type: "end", toolName: "extension-error:unknown extension" });
      opts.onToolActivity?.({ type: "end", toolName: 'tools-error:tool "nope" requested by agent "general-purpose" is not a known built-in' });
      return { responseText: "done", session: child, aborted: false, steered: false } as any;
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.toolUses).toBe(1);
  });
});

describe("AgentManager — Bug 1 race condition (resultConsumed vs onComplete)", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("reproduces bug: onComplete fires with resultConsumed=false when set after await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;

    // Simulate the buggy get_subagent_result: await THEN mark consumed
    await record.promise;
    record.resultConsumed = true; // too late — onComplete already fired

    // onComplete saw resultConsumed as falsy (undefined) — would queue a notification (the bug)
    expect(seenConsumed).toBeFalsy();
  });

  it("fix: onComplete sees resultConsumed=true when pre-marked before await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;

    // The fix: pre-mark BEFORE awaiting
    record.resultConsumed = true;
    await record.promise;

    expect(seenConsumed).toBe(true);
  });

  it("normal case: onComplete fires with resultConsumed falsy when no explicit polling", async () => {
    let completedRecord: AgentRecord | undefined;
    manager = new AgentManager((r) => {
      completedRecord = r;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    expect(completedRecord).toBeDefined();
    expect(completedRecord!.resultConsumed).toBeFalsy();
  });
});

describe("AgentManager — completion callbacks", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not let onComplete errors turn a completed agent into a failed run", async () => {
    manager = new AgentManager(() => {
      throw new Error("stale extension context");
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await expect(manager.getRecord(id)!.promise).resolves.toBe("done");

    expect(manager.getRecord(id)!.status).toBe("completed");
  });
});

describe("AgentManager — fork gate (#304, #366)", () => {
  let manager: AgentManager;
  afterEach(() => {
    manager?.dispose();
  });

  it("throws the refusal before any record exists, and leaves the roster unchanged", () => {
    manager = new AgentManager();
    const before = manager.listAgents().length;

    expect(() =>
      manager.spawn(mockPi, mockCtx, "fork", "go", {
        description: "fork in a worktree",
        isolation: "worktree",
        depth: 1,
        maxSubagentDepth: 2,
      }),
    ).toThrow(/^Cannot start a fork: the fork would run in a worktree/);
    // No id, no name reservation, no queue entry: the roster is exactly as it was.
    expect(manager.listAgents()).toHaveLength(before);
  });

  // The gate keys off the TYPE (#366), so every spelling of it is the fork.
  it("refuses a fork at the depth cap, in any spelling of the type", () => {
    manager = new AgentManager();
    for (const type of ["fork", "Fork", "FORK"]) {
      expect(() =>
        manager.spawn(mockPi, mockCtx, type, "go", { description: "leaf", depth: 2, maxSubagentDepth: 2 }),
      ).toThrow(/^Cannot start a fork: the fork would be at the nesting depth cap \(depth 2 of 2\)/);
    }
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("admits a fork whose spawn shape is the caller's, and starts it as a fork", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "fork", "go", {
      description: "same shape",
      depth: 1,
      maxSubagentDepth: 2,
      agentConfig: {
        name: "fork",
        description: "a fork of you",
        extensions: true,
        skills: true,
        systemPrompt: "",
        promptMode: "append",
      } as never,
    });
    expect(id).toBeTruthy();
    expect(manager.listAgents().map((record) => record.id)).toContain(id);

    // The flag the runner forks on comes from the type, never from the caller.
    await new Promise((resolve) => setImmediate(resolve));
    expect(vi.mocked(runAgent).mock.calls.at(-1)?.[3]).toMatchObject({ inheritContext: true });
  });
});

describe("AgentManager — record.sessionId set at session creation", () => {
  let manager: AgentManager;
  afterEach(() => {
    manager?.dispose();
    setDefaultMaxTurns(undefined);
  });

  it("sets record.sessionId from the child session as soon as it's created", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      const session = mockSession();
      await Promise.resolve();
      opts.onSessionCreated?.(session);
      return { responseText: "done", session, aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;
    await record.promise;

    // session.sessionId is surfaced onto the record at onSessionCreated, so a roster
    // read and a transcript lookup agree on which session a record owns.
    expect(record.sessionId).toBe("child-session-id");
  });

  it("initializes record.turnCount = 1 at construction to match the activity tracker", async () => {
    manager = new AgentManager();
    // Keep the agent running so the record stays alive for synchronous inspection.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;

    // turnCount is initialized to 1 at record construction (not deferred to
    // onSessionCreated) so the window where status === "running" but turnCount
    // is undefined (rendering 'turn 0/N') is closed. Asserted synchronously,
    // before onSessionCreated fires.
    expect(record.turnCount).toBe(1);

    manager.abort(id);
  });

  it("normalizes effectiveMaxTurns at record construction so max_turns: 0 maps to unlimited", () => {
    // Every spawn path (Agent tool, scheduler, cross-extension RPC) funnels
    // through manager.spawn. Normalizing here — rather than trusting callers —
    // makes the field's 'effective, normalized max turns' contract hold
    // universally. A `max_turns: 0` (unlimited) caller value maps to
    // `undefined` instead of leaking through as `turn N/0` in the running header.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      maxTurns: 0,
    });
    const record = manager.getRecord(id)!;

    expect(record.effectiveMaxTurns).toBeUndefined();

    manager.abort(id);
  });

  it("resolves the full fallback chain for effectiveMaxTurns when maxTurns is omitted", () => {
    // Scheduler and cross-extension RPC spawns can omit `max_turns` while an
    // agent-config or settings default is set. The construction site must
    // resolve the full chain (caller → agent-config → settings default) so
    // `effectiveMaxTurns` matches the value `runAgent` actually enforces —
    // otherwise the running header renders `turn N` (unlimited style) for a run
    // that is actually bounded.
    setDefaultMaxTurns(10);
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      // maxTurns intentionally omitted — the settings default should apply.
    });
    const record = manager.getRecord(id)!;

    expect(record.effectiveMaxTurns).toBe(10);

    manager.abort(id);
  });

  it("resolves the agent-config leg of the effectiveMaxTurns fallback chain", () => {
    // The fallback chain is: caller value -> agent-config maxTurns -> settings
    // default. The caller leg (maxTurns: 0 -> undefined) and the settings-default
    // leg are pinned above. This test pins the middle leg: a custom agent with
    // a config-level maxTurns must win over the settings default when the caller
    // omits maxTurns. Without this leg, a regression dropping
    // getAgentConfig(type)?.maxTurns from the chain would pass the suite.
    const customAgent: AgentConfig = {
      name: "config-max-turns-7",
      description: "custom agent with config maxTurns",
      builtinToolNames: ["read"],
      extensions: false,
      skills: false,
      maxTurns: 7,
      systemPrompt: "",
      promptMode: "replace",
    };
    registerAgents(new Map([[customAgent.name, customAgent]]));
    setDefaultMaxTurns(10);
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "config-max-turns-7", "test", {
      description: "test",
      // maxTurns intentionally omitted — the agent-config value (7) should win
      // over the settings default (10).
    });
    const record = manager.getRecord(id)!;

    expect(record.effectiveMaxTurns).toBe(7);

    manager.abort(id);
    // Reset the registry to defaults so the custom agent doesn't leak into
    // subsequent tests in this file (vitest isolates modules per file, but the
    // registry is module-level state within the file).
    registerAgents(new Map());
  });
});

describe("AgentManager — cleanup timer", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not keep the process alive on its own", () => {
    manager = new AgentManager();

    expect((manager as any).cleanupInterval.hasRef()).toBe(false);
  });
});

describe("AgentManager — restoreSession", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("disposes a reopened session whose record was evicted during the reopen", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    const record = manager.getRecord(id)!;
    await record.promise;
    // A settled record that lost its live session, as a failed reload leaves it. An in-memory child keeps the
    // reopen off the file, which eviction deletes while the reopen is in flight.
    record.session = undefined;
    record.sessionFile = undefined;
    record.memoryEntries = [];
    record.childSettings = { effectiveCwd: tmpdir() } as NonNullable<AgentRecord["childSettings"]>;

    let finishReopen!: (session: AgentSession) => void;
    vi.mocked(createChildSession).mockReturnValueOnce(new Promise<AgentSession>((resolve) => {
      finishReopen = resolve;
    }));
    const restored = manager.restoreSession(id);
    // Eviction lands while the reopen is still in flight.
    manager.clearCompleted();
    const reopened = mockSession();
    finishReopen(reopened);

    await expect(restored).resolves.toBeUndefined();
    expect(reopened.dispose).toHaveBeenCalledOnce();
  });
});

describe("AgentManager — Bug 3 clearCompleted", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("clearCompleted removes completed records", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    expect(manager.listAgents()).toHaveLength(1);
    manager.clearCompleted();
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("tells the extension before removing a settled record, so a pending remainder is booked", async () => {
    // Removal is the last moment a batched remainder can be booked: it takes the record's session file
    // with it (#335). The callback must run for every record clearCompleted removes.
    manager = new AgentManager();
    resolvedRun();
    const removed: string[] = [];
    manager.onRemove = (record) => removed.push(record.id);

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    manager.clearCompleted();

    expect(removed).toEqual([id]);
  });

  it("clearCompleted does not remove running or queued agents", async () => {
    // Concurrency=1 keeps the second spawn queued behind the first.
    manager = new AgentManager(undefined, 1);

    // Mock runAgent to never resolve (keeps agent "running")
    vi.mocked(runAgent).mockImplementation(
      () => new Promise(() => {}), // hangs forever
    );

    const id1 = manager.spawn(mockPi, mockCtx, "general-purpose", "test1", {
      description: "running agent",
    });
    // Second agent should be queued (limit=1)
    const id2 = manager.spawn(mockPi, mockCtx, "general-purpose", "test2", {
      description: "queued agent",
    });

    expect(manager.getRecord(id1)!.status).toBe("running");
    expect(manager.getRecord(id2)!.status).toBe("queued");

    manager.clearCompleted();

    // Both should still be present
    expect(manager.getRecord(id1)).toBeDefined();
    expect(manager.getRecord(id2)).toBeDefined();

    // Abort to allow cleanup
    manager.abort(id1);
    manager.abort(id2);
  });

  it("settle disposes the child session once; clearCompleted adds no second dispose", async () => {
    manager = new AgentManager();
    const disposeSpy = vi.fn();
    resolvedRun({ ...mockSession(), dispose: disposeSpy });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;
    expect(disposeSpy).toHaveBeenCalledOnce();

    manager.clearCompleted();

    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("clearCompleted removes error and stopped records", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("error");

    manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();
  });

  it("clearCompleted(true) preserves completed records with resultConsumed=false", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("completed");
    expect(manager.getRecord(id)!.resultConsumed).toBeFalsy();

    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeDefined();
  });

  it("clearCompleted(true) removes completed records with resultConsumed=true", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.resultConsumed = true;

    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeUndefined();
  });

  it("clearCompleted(true) still removes running=false queued=false records when resultConsumed=false for error status", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("error");
    expect(manager.getRecord(id)!.resultConsumed).toBeFalsy();

    // Error records with unread results are also preserved — the LLM should
    // be able to read the error message via get_subagent_result before the
    // record is evicted.
    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeDefined();
  });
});

// Eager init removes the optional/required asymmetry that previously required
// `??=` defaults at the callback sites and `?? 0` / `?? 1` at the read sites.
describe("AgentManager — lifetime usage + compaction count are eagerly initialized", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
    manager = new AgentManager();
    // Don't resolve the run — we just want to inspect the record at spawn time.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    const record = manager.getRecord(id)!;

    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(record.compactionCount).toBe(0);

    manager.abort(id);
  });

  it("spawn: the run's session totals land in record.lifetimeUsage, not a sum of payloads", async () => {
    manager = new AgentManager();

    // Each signal makes the manager read the session, so a total that grew by
    // 100/50/10 and then by another 80/40/20 must read 180/90/30 — not the sum
    // of two payloads, and not doubly counted for the read that saw no growth.
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      const child = mockSession();
      hostChild(opts, child);
      Object.assign(child.stats, { input: 100, output: 50, cacheWrite: 10 });
      opts.onUsage?.();
      opts.onUsage?.(); // unchanged totals: the baseline swallows it
      Object.assign(child.stats, { input: 180, output: 90, cacheWrite: 30 });
      opts.onUsage?.();
      return { responseText: "done", session: child, aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual(lifetime(180, 90, 30));
    expect(manager.getRecord(id)!.usageBaseline).toEqual(lifetime(180, 90, 30));
  });

  it("onCompaction from runAgent increments record.compactionCount", async () => {
    manager = new AgentManager();
    const compactSeen: any[] = [];

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      // Compaction fires while the agent is still running — the record passed to
      // onCompact should reflect the just-incremented count.
      opts.onCompaction?.({ reason: "threshold", tokensBefore: 12345 });
      opts.onCompaction?.({ reason: "manual", tokensBefore: 22222 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    manager = new AgentManager(undefined, undefined, undefined, (record, info) => {
      compactSeen.push({ count: record.compactionCount, reason: info.reason });
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    expect(compactSeen).toEqual([
      { count: 1, reason: "threshold" },
      { count: 2, reason: "manual" },
    ]);
    expect(manager.getRecord(id)!.compactionCount).toBe(2);
  });

  it("resume() also accumulates usage and increments compactions on the same record", async () => {
    manager = new AgentManager();

    // First, spawn with a session that resume can latch onto
    const spawnSession = mockSession();
    resolvedRun(spawnSession);

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    // Pre-resume: the mock session reported no spend, so the accumulate stayed at zero.
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual(lifetime(0, 0, 0));
    expect(manager.getRecord(id)!.compactionCount).toBe(0);

    // Now resume. The reopen binds the same session, whose totals now carry the resumed turns.
    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    const resumeSession = mockSession({ input: 70, output: 30, cacheWrite: 5 });
    vi.mocked(resumeMock).mockImplementation(async (_bound: any, _prompt: string, opts: any) => {
      opts.onUsage?.();
      opts.onCompaction?.({ reason: "overflow", tokensBefore: 999 });
      return { text: "second" };
    });

    await reopen(manager, id, resumeSession);
    const rec = manager.resume(id, "more");
    await rec!.promise;

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual(lifetime(70, 30, 5));
    expect(manager.getRecord(id)!.compactionCount).toBe(1);
  });

  it("reports only growth: a read of unchanged totals pushes nothing, one growth pushes one delta", async () => {
    // Catches the two ways a read-based reporter over-reports: no baseline update
    // (the same delta repeats on every read) and a missing empty-delta return.
    const pushed: LifetimeUsage[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (_record, usage, source) => { if (source === "growth") pushed.push(usage); });
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      const child = mockSession();
      hostChild(opts, child); // the seed: baseline = zeros, nothing pushed
      Object.assign(child.stats, { input: 100, output: 50, cacheWrite: 10 });
      opts.onUsage?.();
      opts.onUsage?.(); // unchanged totals
      Object.assign(child.stats, { input: 180, output: 90, cacheWrite: 30 });
      opts.onUsage?.();
      return { responseText: "done", session: child, aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    expect(pushed).toHaveLength(2);
    expect(pushed[0]).toMatchObject({ input: 100, output: 50, cacheWrite: 10 });
    expect(pushed[1]).toMatchObject({ input: 80, output: 40, cacheWrite: 20 });
  });

  it("a reopened record whose baseline is behind its file pushes the gap at bind, and nothing after", async () => {
    // The renew case: the file grew while no activation was reading it (a run
    // draining across a reload, a settled record reopened for its next run).
    const pushed: LifetimeUsage[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (_record, usage, source) => { if (source === "growth") pushed.push(usage); });
    resolvedRun(mockSession());

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(pushed).toHaveLength(0);
    expect(record.usageBaseline).toEqual(lifetime(0, 0, 0));

    await reopen(manager, id, mockSession({ input: 40, output: 10, cacheWrite: 5 }));

    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ input: 40, output: 10, cacheWrite: 5 });

    // The run that follows reads the same totals again: no second report.
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed" } as never);
    const resumed = manager.resume(id, "more");
    await resumed!.promise;
    expect(pushed).toHaveLength(1);
    expect(record.lifetimeUsage).toEqual(lifetime(40, 10, 5));
  });

  it("a record with no baseline seeds from its file on bind and pushes nothing retroactively", async () => {
    // Ledger recovery, or a hand-over from a release that carried no baseline:
    // the file's totals were reported by the run that produced them, so booking
    // them again would bill the parent twice for work it already paid for.
    const pushed: LifetimeUsage[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (_record, usage, source) => { if (source === "growth") pushed.push(usage); });
    resolvedRun(mockSession());
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    const record = manager.getRecord(id)!;
    await record.promise;
    // The state a ledger rebuild produces: zeros, no baseline, the session file kept.
    record.usageBaseline = undefined;
    record.foldedUsage = undefined;
    record.lifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };

    expect(record.usageBaseline).toBeUndefined();
    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });

    await reopen(manager, id, mockSession({ input: 70, output: 30, cacheWrite: 5 }));

    expect(pushed).toEqual([]);
    expect(record.lifetimeUsage).toEqual(lifetime(70, 30, 5));
    expect(record.usageBaseline).toEqual(lifetime(70, 30, 5));
  });

  /** Spawn a run that hosts `session` and stays live, so its record keeps a readable session. */
  function liveRun(session: any, extra: { parentAgentId?: string; depth?: number } = {}) {
    let hooks: (() => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      hooks = opts.onUsage;
      return new Promise(() => {}) as never;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d", ...extra });
    return { id, hook: () => hooks?.() };
  }

  it("nested: a grandchild's delta folds into every ancestor once, while the pool sees it once", async () => {
    // Catches the four ways a roll-up goes wrong: no fold (ancestors read short),
    // the pool derived from records (the double-booked spend is reported twice),
    // a shared baseline object (the fold inflates it, so the ancestor's own next
    // delta clamps to 0), and a session total that wrongly includes descendants.
    const pushed: { id: string; usage: LifetimeUsage }[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (record, usage, source) => { if (source === "growth") pushed.push({ id: record.id, usage }); });

    const topSession = mockSession();
    const childSession = mockSession();
    const grandSession = mockSession();
    const top = liveRun(topSession);
    const child = liveRun(childSession, { parentAgentId: top.id, depth: 2 });
    const grand = liveRun(grandSession, { parentAgentId: child.id, depth: 3 });

    Object.assign(grandSession.stats, { input: 100, output: 50 });
    grand.hook();

    // The pool sees the grandchild's growth once, under the grandchild.
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ id: grand.id, usage: { input: 100, output: 50 } });
    // Both ancestors' rows show it; the child's own session is untouched.
    expect(manager.getRecord(child.id)!.lifetimeUsage).toMatchObject({ input: 100, output: 50 });
    expect(manager.getRecord(top.id)!.lifetimeUsage).toMatchObject({ input: 100, output: 50 });
    expect(childSession.stats.input).toBe(0);

    // The ancestor's own session then grows: its next read pushes exactly that growth.
    Object.assign(childSession.stats, { input: 40, output: 10, cacheWrite: 5 });
    child.hook();

    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toMatchObject({ id: child.id, usage: { input: 40, output: 10, cacheWrite: 5 } });
    expect(manager.getRecord(child.id)!.lifetimeUsage).toMatchObject({ input: 140, output: 60, cacheWrite: 5 });
    expect(manager.getRecord(top.id)!.lifetimeUsage).toMatchObject({ input: 140, output: 60, cacheWrite: 5 });
  });

  it("a fold that lands before the ancestor ever binds is added on top of its own file, not lost", async () => {
    // A ledger-rebuilt ancestor can receive a descendant's fold before it binds
    // its own session. Seeding its file's totals then has to keep the fold: the
    // file knows nothing about a descendant, which lives in another session file.
    const pushed: { id: string; usage: LifetimeUsage }[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (record, usage, source) => { if (source === "growth") pushed.push({ id: record.id, usage }); });
    resolvedRun(mockSession());
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "ancestor", { description: "ancestor" });
    const record = manager.getRecord(id)!;
    await record.promise;
    // Rebuilt from the ledger: zeros, no baseline, the session file kept.
    record.usageBaseline = undefined;
    record.foldedUsage = undefined;
    record.lifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };

    // A descendant's spend arrives first.
    const childSession = mockSession();
    const child = liveRun(childSession, { parentAgentId: id, depth: 2 });
    Object.assign(childSession.stats, { input: 10, output: 5 });
    child.hook();
    expect(record.lifetimeUsage).toMatchObject({ input: 10, output: 5 });

    // Then the ancestor binds its own file, which holds its own 70/30/5.
    await reopen(manager, id, mockSession({ input: 70, output: 30, cacheWrite: 5 }));

    expect(record.lifetimeUsage).toEqual(lifetime(80, 35, 5));
    // One delta for one spend: the grandchild's, counted once.
    expect(pushed.map((p) => p.id)).toEqual([child.id]);
  });

  it("rolls a nested child's accounts up key by key, never into the ancestor's own account", async () => {
    // The nested merge (#247): the top record's breakdown is its own account plus each
    // descendant's, not their sum folded into the model it happens to name. A merge into the
    // ancestor's own key would leave one key holding all three.
    manager = new AgentManager(undefined, undefined, undefined, undefined, () => {});
    const topSession = entryBackedSession();
    const childSession = entryBackedSession();
    const grandSession = entryBackedSession();
    const top = liveRun(topSession);
    const child = liveRun(childSession, { parentAgentId: top.id, depth: 2 });
    const grand = liveRun(grandSession, { parentAgentId: child.id, depth: 3 });

    topSession.spend("p", "own", { input: 100, output: 0, cacheWrite: 0 });
    top.hook();
    childSession.spend("p", "child", { input: 10, output: 0, cacheWrite: 0 });
    child.hook();
    grandSession.spend("q", "grand", { input: 5, output: 0, cacheWrite: 0 });
    grand.hook();

    const topUsage = manager.getRecord(top.id)!.lifetimeUsage;
    expect(Object.keys(topUsage.byModel ?? {})).toEqual(["p/own", "p/child", "q/grand"]);
    expect(topUsage.byModel).toMatchObject({ "p/own": { input: 100 }, "p/child": { input: 10 }, "q/grand": { input: 5 } });
    // The breakdown sums to the lifetime it splits, tokens exactly.
    const shares = Object.values(topUsage.byModel ?? {});
    expect(shares.reduce((sum, share) => sum + share.input + share.output + share.cacheWrite, 0)).toBe(115);
    // The child's baseline is its own session file, which knows nothing about its grandchild.
    expect(manager.getRecord(child.id)!.usageBaseline?.byModel).toEqual({ "p/child": { input: 10, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 } });
  });

  it("folds a recovered total's accounts into its ancestors", async () => {
    // A ledger rebuild hands the manager a file total, not a live read (#215): the ancestor's
    // breakdown must grow by that total's accounts, or recovery loses the attribution.
    manager = new AgentManager(undefined, undefined, undefined, undefined, () => {});
    const topSession = entryBackedSession();
    const childSession = entryBackedSession();
    const top = liveRun(topSession);
    const child = liveRun(childSession, { parentAgentId: top.id, depth: 2 });
    const record = manager.getRecord(child.id)!;
    // What a ledger rebuild leaves: no baseline, no lifetime, the file kept.
    record.usageBaseline = undefined;
    record.foldedUsage = undefined;
    record.lifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };

    const recovered: LifetimeUsage = {
      input: 40, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0,
      byModel: { "p/child": { input: 40, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 } },
    };
    manager.applyRecoveredUsage(child.id, recovered);

    expect(record.lifetimeUsage.byModel).toEqual(recovered.byModel);
    expect(manager.getRecord(top.id)!.lifetimeUsage.byModel).toEqual(recovered.byModel);
  });
});

// Regression: `isolation: "worktree"` MUST fail loud when the cwd can't host
// a worktree. The previous behavior silently fell back to the main tree and
// injected a warning into the LLM's prompt — invisible to the caller.
describe("AgentManager — isolation: worktree fails loud, no silent fallback", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn() throws when createWorktree returns undefined; no orphan record left behind", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockReturnValueOnce(undefined);
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    })).toThrow(/isolation: "worktree"/);

    // Cleaned up — no orphan in listAgents()
    expect(manager.listAgents()).toEqual([]);
    // runAgent never invoked — strict, no silent fallback
    expect(runAgent).not.toHaveBeenCalled();
  });
});

// The project switch has to bite below the tool boundary: cross-extension RPC
// forwards its options straight to spawn(), so a schema that omits the
// isolation parameter can't stop a caller that never saw the schema (#184).
describe("AgentManager — worktreeIsolation: false refuses worktrees", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
    vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(true);
  });

  it("creates no worktree for an RPC-shaped spawn when the project disabled it", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockClear();
    vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(false);

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    });

    // Downgraded, not rejected — the user opted out, so the call still runs.
    expect(createWorktree).not.toHaveBeenCalled();
    expect(manager.getRecord(id)!.worktree).toBeUndefined();
  });

  it("does not mask a genuine worktree failure while enabled", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockReturnValueOnce(undefined);
    vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(true);

    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    })).toThrow(/isolation: "worktree"/);
  });
});

describe("AgentManager — SpawnOptions.cwd passthrough (#96)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("passes cwd to runAgent as the working dir and config root, and the caller's cwd as the type root", async () => {
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/", // absolute and always exists
    });
    await manager.getRecord(id)!.promise;

    // An immediate spawn still runs on the caller's live ctx, exactly as before; only a QUEUED spawn carries
    // the snapshot instead (#287).
    expect(runAgent).toHaveBeenCalledWith(
      mockCtx, "general-purpose", "test",
      expect.objectContaining({ cwd: "/", cwdRoot: "/", typeRoot: "/tmp" }),
    );
    expect(vi.mocked(runAgent).mock.lastCall![3].configCwd).toBeUndefined();
  });

  it("without cwd, configCwd stays unset — existing behavior untouched", async () => {
    // mockClear + lastCall: toHaveBeenCalledWith would scan the file's whole
    // accumulated call history, where earlier no-cwd spawns already match.
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBeUndefined();
    expect(opts.configCwd).toBeUndefined();
  });

  it("cwd: null (RPC 'unset') behaves exactly like omitting cwd", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: null as any,
    });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBeUndefined();
    expect(opts.configCwd).toBeUndefined();
  });

  it("cwd + isolation: worktree is refused before a record or a worktree exists", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockClear();
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/",
      isolation: "worktree",
    })).toThrow('`cwd` cannot be combined with isolation "worktree".');
    expect(manager.listAgents()).toEqual([]);
    expect(createWorktree).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("plain worktree (no cwd) runs at the copy's root", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockReturnValueOnce({
      path: "/wt/copy", branch: "pi-agent-x", baseSha: "abc", commonDir: "/repo/.git",
    });
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBe("/wt/copy");
    expect(opts.configCwd).toBeUndefined();
    expect(opts.worktree).toEqual({ path: "/wt/copy", parentCwd: "/tmp" });
  });

  it("a relative cwd resolves from the caller's directory", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "..", // from mockCtx.cwd "/tmp"
    });
    await manager.getRecord(id)!.promise;
    expect(vi.mocked(runAgent).mock.lastCall![3].cwd).toBe("/");
  });

  it("a relative cwd that does not exist throws with the resolved path; no orphan record", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "relative/path",
    })).toThrow('`cwd` does not exist: "/tmp/relative/path"');
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("nonexistent cwd throws immediately; no orphan record", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/nonexistent-pi-subagents-test-dir",
    })).toThrow(/does not exist/);
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("cwd pointing at a regular file throws a curated 'not a directory' error", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: fileURLToPath(import.meta.url), // this test file: absolute, exists, not a directory
    })).toThrow(/not a directory/);
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("non-string cwd (RPC junk) throws the curated error, not a TypeError from path internals", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: 123 as any,
    })).toThrow(/must be a path/);
    expect(manager.listAgents()).toEqual([]);
  });
});


// #360 — the Agent tool's `cwd` is resolved and checked once, in spawn(), before the queue branch and the fork
// gate: a relative path resolves from the spawning session's directory, and the combinations that have no meaning
// are refused with one text each, leaving no record behind. The resolved absolute path is what the queue, the
// ledger and the run carry.
describe("AgentManager — Agent tool cwd (#360)", () => {
  let manager: AgentManager;
  let scratch: string;
  let target: string;
  let caller: string;
  let callerCtx: ExtensionContext;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "pi-subagents-cwd-"));
    target = join(scratch, "target");
    caller = join(scratch, "caller");
    mkdirSync(target);
    mkdirSync(caller);
    callerCtx = { ...mockCtx, cwd: caller } as ExtensionContext;
  });

  afterEach(() => {
    manager?.dispose();
    rmSync(scratch, { recursive: true, force: true });
    // The suite's worktree mock compares paths as text; the alias test borrows the real realpath compare.
    vi.mocked(realOrSelf).mockImplementation((path: string) => path);
  });

  /** pi's trust store, as the spawn's gate reads it. */
  const trust = () => new ProjectTrustStore(getAgentDir());
  /** A trust-requiring resource under `.pi`: what makes an unsaved target need a decision at all. */
  const withResources = () => {
    mkdirSync(join(target, ".pi"));
    writeFileSync(join(target, ".pi", "settings.json"), "{}\n");
  };

  it("resolves a relative path from the caller's directory, and runs the target as a pi started there", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: "../target" });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBe(target);
    // The trust-checked target itself, which the run reports as trusted and a resume re-checks.
    expect(opts.cwdRoot).toBe(target);
    expect(manager.getRecord(id)!.cwdRoot).toBe(target);
    // The target's config, as a pi started there: no inherited config root.
    expect(opts.configCwd).toBeUndefined();
    // The agent file is the spawning session's, so its relative paths resolve there.
    expect(opts.typeRoot).toBe(caller);
  });

  it("refuses the caller's own directory, leaving no record", () => {
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: caller }))
      .toThrow("`cwd` is this session's own directory; omit it.");
    expect(manager.listAgents()).toEqual([]);
  });

  // The compare is on realpath, not on the text the caller sent: a user's alias of their own project is that
  // project (and macOS hands out /tmp and /private/tmp for one directory).
  it("refuses a symlinked alias of the caller's own directory", async () => {
    const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
    vi.mocked(realOrSelf).mockImplementation(actual.realOrSelf);
    const alias = join(scratch, "alias");
    symlinkSync(caller, alias);

    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: alias }))
      .toThrow("`cwd` is this session's own directory; omit it.");
    expect(manager.listAgents()).toEqual([]);
  });

  it("refuses a missing path and a file, with the absolute path in the message", () => {
    const file = join(scratch, "notes.txt");
    writeFileSync(file, "x");
    manager = new AgentManager();
    const spawnIn = (cwd: string) => () =>
      manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd });

    expect(spawnIn("nope")).toThrow(`\`cwd\` does not exist: "${join(caller, "nope")}"`);
    expect(spawnIn(file)).toThrow(`\`cwd\` is not a directory: "${file}"`);
    expect(manager.listAgents()).toEqual([]);
  });

  it("refuses cwd with isolation worktree from the call", () => {
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, callerCtx, "general-purpose", "test", {
      description: "test",
      cwd: target,
      isolation: "worktree",
    })).toThrow('`cwd` cannot be combined with isolation "worktree".');
    expect(manager.listAgents()).toEqual([]);
  });

  // A spawn from the tool carries the agent file's `isolation:` in the call's value (the file's wins,
  // invocation-config.ts) and the file's own alongside it: when the file is where the worktree came from, the text
  // names it, which is the only way the caller finds it.
  it("refuses cwd with an agent that sets isolation: worktree in its file, naming the agent", () => {
    manager = new AgentManager();
    const agentConfig = {
      name: "general-purpose",
      description: "d",
      extensions: false,
      skills: false,
      systemPrompt: "",
      promptMode: "replace",
      isolation: "worktree",
    } as AgentConfig;

    expect(() => manager.spawn(mockPi, callerCtx, "general-purpose", "test", {
      description: "test",
      cwd: target,
      isolation: "worktree",
      agentConfig,
    })).toThrow('`cwd` cannot be combined with isolation "worktree": agent "general-purpose" sets isolation: worktree in its file.');
    expect(manager.listAgents()).toEqual([]);
  });

  it("refuses cwd with a fork, before the fork gate and its name reservation", () => {
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, callerCtx, "fork", "go", {
      description: "a fork elsewhere",
      cwd: target,
      depth: 1,
      maxSubagentDepth: 2,
    })).toThrow("`cwd` cannot be combined with a fork.");
    expect(manager.listAgents()).toEqual([]);
  });

  // The resolved path replaces the caller's before the queue branch, so a start minutes later runs where it was
  // accepted — not where a re-resolution against a since-changed caller would point.
  it("starts a queued spawn on the resolved absolute path it was accepted with", async () => {
    const started: RunOptions[] = [];
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        started.push(opts);
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    manager = new AgentManager(undefined, 1);

    const blocker = manager.spawn(mockPi, mockCtx, "general-purpose", "blocker", { description: "blocker" });
    const queued = manager.spawn(mockPi, callerCtx, "general-purpose", "queued", { description: "queued", cwd: "../target" });
    expect(manager.getRecord(queued)!.status).toBe("queued");

    manager.abort(blocker);
    await vi.waitFor(() => expect(manager.getRecord(queued)!.status).toBe("running"));

    expect(started[1].cwd).toBe(target);
    expect(started[1].cwdRoot).toBe(target);
    expect(manager.getRecord(queued)!.cwdRoot).toBe(target);
    manager.abort(queued);
  });

  it("refuses a target the trust store does not trust, leaving no record", () => {
    trust().set(target, false);
    manager = new AgentManager();
    let refusal = "";
    try {
      manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: target });
    } catch (err) {
      refusal = (err as Error).message;
    }
    expect(refusal).toContain(`cwd "${target}" is not a trusted project, so no agent can run there.`);
    expect(refusal).toContain("/trust in a pi session there, or /trust here for a parent folder that contains it.");
    expect(manager.listAgents()).toEqual([]);
  });

  // The store is read fresh on every spawn, so the grant a user makes in another pi applies to the retry, in the
  // same manager, with no restart.
  it("accepts the target once a grant is written, without a new manager", () => {
    withResources();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: target }))
      .toThrow(/is not a trusted project/);

    trust().set(target, true);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: target });
    expect(manager.getRecord(id)!.cwdRoot).toBe(target);
    manager.abort(id);
  });

  // The reopen re-checks, so a revocation reaches a settled cwd record too (#360, D11).
  it("refuses a resume of a cwd run whose target lost trust", async () => {
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", cwd: target });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.cwdRoot).toBe(target);

    trust().set(target, false);
    vi.mocked(resumeAgent).mockClear();

    expect(await manager.deliver(id, "more")).toBe(false);
    expect(manager.refusalOf(id)).toContain(`cwd "${target}" is not a trusted project`);
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  // A worktree copy is the project the session already trusted, and its run never carries `cwdRoot`: the reopen of
  // a worktree record is not trust-checked, however the copy's own directory would read.
  it("does not trust-check the resume of a worktree run", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    const copy = join(scratch, "copy");
    vi.mocked(createWorktree).mockReturnValueOnce({
      path: copy, branch: "pi-agent-wt", baseSha: "abc", commonDir: join(scratch, "repo", ".git"),
    });
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, callerCtx, "general-purpose", "test", { description: "test", isolation: "worktree" });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.cwdRoot).toBeUndefined();

    trust().set(copy, false);
    trust().set(caller, false);
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "again")).toBe("resumed");
    expect(resumeAgent).toHaveBeenCalled();
  });
});

// #287 — the manager queues a spawn as { pi, ctx, ... } while the pool is full and starts it when a slot
// frees. That start could be minutes later, after the parent's run ended and its session was retired: pi's
// ctx getters throw by then, so the accepted spawn died at 0.0 s. A spawn the manager accepted must start,
// so every parent value the start needs is taken in spawn(), while the call is live.
describe("AgentManager — a queued spawn starts on the values taken at spawn (#287)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  /** A live parent context whose getters all throw pi's stale-ctx message once `invalidate()` runs. */
  const parentCtx = (cwd: string, theme?: Theme) => {
    let stale = false;
    const live = <T>(value: T): T => {
      if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
      return value;
    };
    const ctx = {
      get cwd() { return live(cwd); },
      get sessionManager() {
        return live({
          getSessionId: () => "parent-session",
          getSessionFile: () => undefined,
          getSessionDir: () => "/sessions",
          getBranch: vi.fn(() => []),
        });
      },
      getSystemPrompt: () => live("parent prompt"),
      isProjectTrusted: () => live(true),
      get modelRegistry() { return live({ find: vi.fn(), getAvailable: vi.fn(() => []) }); },
      get ui() { return live({ theme }); },
    };
    return { ctx: ctx as unknown as ExtensionContext, invalidate: () => { stale = true; } };
  };

  it("starts both queued spawns after their parents' ctxs went stale, at the snapshotted cwd", async () => {
    const theme = { fg: () => "" } as unknown as Theme;
    const started: { prompt: string; ctx: unknown; opts: RunOptions }[] = [];
    // Holds the only slot until the test aborts it, like a live child.
    vi.mocked(runAgent).mockImplementation((ctx: any, _type, prompt, opts) =>
      new Promise((_resolve, reject) => {
        started.push({ prompt, ctx, opts });
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    manager = new AgentManager(undefined, 1);

    const blocker = manager.spawn(mockPi, parentCtx("/blocker").ctx, "general-purpose", "blocker", { description: "blocker" });
    expect(manager.getRecord(blocker)!.status).toBe("running");

    const first = parentCtx("/queued-one", theme);
    const second = parentCtx("/queued-two");
    const queuedOne = manager.spawn(mockPi, first.ctx, "general-purpose", "one", { description: "one" });
    const queuedTwo = manager.spawn(mockPi, second.ctx, "general-purpose", "two", { description: "two" });
    expect(manager.getRecord(queuedOne)!.status).toBe("queued");
    expect(manager.getRecord(queuedTwo)!.status).toBe("queued");

    // The parents' runs end while their spawns wait: pi invalidates each ctx, and every getter throws.
    first.invalidate();
    second.invalidate();
    expect(() => first.ctx.cwd).toThrow(/stale after session replacement/);

    manager.abort(blocker);
    await vi.waitFor(() => expect(manager.getRecord(queuedOne)!.status).toBe("running"));
    expect(manager.getRecord(queuedOne)!.error).toBeUndefined();
    expect(manager.getRecord(queuedOne)!.cwd).toBe("/queued-one");

    manager.abort(queuedOne);
    await vi.waitFor(() => expect(manager.getRecord(queuedTwo)!.status).toBe("running"));
    expect(manager.getRecord(queuedTwo)!.error).toBeUndefined();

    const done = started.filter((run) => run.prompt !== "blocker");
    const [one, two] = done;
    expect(done).toHaveLength(2);
    expect(one.prompt).toBe("one");
    // No ctx reaches the run: the start reads the snapshot, never the parent's session.
    expect(one.ctx).toBeUndefined();
    expect(one.opts.cwd).toBeUndefined();
    expect(one.opts.parent?.cwd).toBe("/queued-one");
    // The parent's theme still reaches the child's UI proxy.
    expect(one.opts.uiTheme).toBe(theme);
    expect(two.opts.parent?.cwd).toBe("/queued-two");
  });

  it("keeps the parent's cwd as the type root for a queued spawn pointed elsewhere", async () => {
    const started: RunOptions[] = [];
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        started.push(opts);
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    manager = new AgentManager(undefined, 1);

    const blocker = manager.spawn(mockPi, parentCtx("/blocker").ctx, "general-purpose", "blocker", { description: "blocker" });
    const parent = parentCtx("/parent-project");
    const queued = manager.spawn(mockPi, parent.ctx, "general-purpose", "redirected", {
      description: "redirected",
      cwd: "/", // absolute and always exists
    });
    parent.invalidate();

    manager.abort(blocker);
    await vi.waitFor(() => expect(manager.getRecord(queued)!.status).toBe("running"));

    expect(started[1].cwd).toBe("/");
    // The agent runs in "/" with that directory's config; its own type still resolves in the parent's
    // project, taken before the ctx went stale.
    expect(started[1].configCwd).toBeUndefined();
    expect(started[1].typeRoot).toBe("/parent-project");
  });
});

describe("AgentManager — abort() state machine", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("returns false for an unknown id (no record, no side-effects)", () => {
    manager = new AgentManager();
    expect(manager.abort("does-not-exist")).toBe(false);
  });

  it("removes a queued agent from the queue and marks it stopped", () => {
    // Concurrency=1: the second background spawn queues behind the first
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    manager.spawn(mockPi, mockCtx, "X", "blocker", { description: "block" });
    const queuedId = manager.spawn(mockPi, mockCtx, "Y", "queued", {
      description: "q",
    });
    const queuedRecord = manager.getRecord(queuedId)!;
    expect(queuedRecord.status).toBe("queued");

    expect(manager.abort(queuedId)).toBe(true);
    expect(queuedRecord.status).toBe("stopped");
    expect(queuedRecord.completedAt).toBeGreaterThan(0);
    // Aborting again is a no-op — status is no longer "queued" or "running"
    expect(manager.abort(queuedId)).toBe(false);
  });

  it("aborts a running agent by firing its AbortController and setting status='stopped'", () => {
    manager = new AgentManager();
    let receivedSignal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      receivedSignal = (opts as { signal?: AbortSignal })?.signal;
      return new Promise(() => {});
    });

    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "r",
    });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");
    expect(receivedSignal?.aborted).toBe(false);

    expect(manager.abort(id)).toBe(true);
    expect(record.status).toBe("stopped");
    expect(record.completedAt).toBeGreaterThan(0);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("returns false (and does not change status) for an already-completed agent", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
    });
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.status).toBe("completed");

    expect(manager.abort(id)).toBe(false);
    expect(manager.getRecord(id)?.status).toBe("completed");
  });

  it("a user abort survives the agent settling — stays 'stopped', never 'completed'", async () => {
    // Guards the `if (record.status !== "stopped")` check in the completion
    // handler: after a user abort, runAgent's promise still settles (here with
    // aborted:false, as a non-cooperative mock would), and must NOT flip the
    // user-stopped status back to "completed" — otherwise the parent agent
    // would read the partial output as a finished result.
    manager = new AgentManager();
    let resolveRun!: (v: unknown) => void;
    vi.mocked(runAgent).mockImplementation(() => new Promise((res) => { resolveRun = res as (v: unknown) => void; }));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");

    expect(manager.abort(id)).toBe(true);
    expect(record.status).toBe("stopped");

    // The agent loop ends and the promise settles "normally".
    resolveRun({ responseText: "partial output", session: mockSession(), aborted: false, steered: false });
    await record.promise;

    expect(record.status).toBe("stopped");        // not overwritten to "completed"
    expect(record.result).toBe("partial output"); // partial result still captured
  });
});

type Internals = {
  agents: Map<string, AgentRecord>;
  lives: Map<string, { lastRun?: unknown; tick?: unknown }>;
  waking: Map<string, string | undefined>;
  nestedInFlight: Set<AgentRecord>;
  decide(record: AgentRecord, life: unknown): void;
};
const internals = (m: AgentManager) => m as unknown as Internals;

/**
 * A session the test drives. `emit` walks the live listener array as pi's `_emit` does, so an unsubscribe during an emit
 * skips the listener after it. Its run settles only when the test settles it.
 */
const liveSession = () => {
  const listeners: ((event: unknown) => void)[] = [];
  return {
    ...mockSession(),
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    listenerCount: () => listeners.length,
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
    prompt: vi.fn(() => Promise.resolve()),
    steer: vi.fn(() => Promise.resolve()),
    sendCustomMessage: vi.fn(() => Promise.resolve()),
    agent: { state: { isStreaming: false }, hasQueuedMessages: () => false, peekQueuedMessages: vi.fn((): unknown[] => []), steer: vi.fn() },
  };
};

/** Raises the `message_start` the session emits for the custom message the fork sent, the last one when `index` is omitted. */
const observeLastCustom = (session: ReturnType<typeof liveSession>, index = -1) => {
  const [message] = session.sendCustomMessage.mock.calls.at(index) as unknown as [{ customType: string; content: string; details: unknown }];
  session.emit({ type: "message_start", message: { role: "custom", ...message } });
};

/** Spawns a child that hosts `session` and never settles on its own. */
const spawnHosted = (m: AgentManager, session: unknown) => {
  vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
    hostChild(opts, session);
    return new Promise(() => {});
  });
  return m.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
};

/** Marks the run settled and runs one decide step, as the runner's observer would. */
const settleRun = (m: AgentManager, id: string) => {
  const life = internals(m).lives.get(id);
  if (!life) throw new Error(`no open lifecycle for ${id}`);
  life.lastRun = { text: "done", aborted: false, steered: false };
  internals(m).decide(m.getRecord(id) as AgentRecord, life);
};

describe("AgentManager — deliver()", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  /** A nested child the parent's end paused: the resume's paused-children note points at it by id. */
  const addPausedChild = (parentId: string): AgentRecord => {
    const child = {
      id: "paused-1",
      type: "X",
      description: "lens",
      status: "stopped",
      endedBy: "pause",
      parentAgentId: parentId,
      // A pause is only a pause while its child can still be resumed: the resume reopens these entries. A path that
      // no file backs is not a transcript `openChildSession` would open, so the pause would not be named at all.
      memoryEntries: [],
      toolUses: 0,
      startedAt: 1,
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      compactionCount: 0,
    } as AgentRecord;
    internals(manager).agents.set(child.id, child);
    return child;
  };

  it("returns false for an unknown id", async () => {
    manager = new AgentManager();
    expect(await manager.deliver("nope", "hi")).toBe(false);
  });

  it("delivers an agent's message as a framed custom steer, without awaiting it", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));

    expect(await manager.deliver(id, "go left", { from: "main" })).toBe("delivered");
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      {
        customType: "pi-subagents-message",
        content: '<cross-session-message from="main">\ngo left\n</cross-session-message>',
        display: true,
        details: { from: "main", batch: expect.any(String) },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  it("frames a named agent's short id as from-id when it steers the run (#356)", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));

    expect(await manager.deliver(id, "note", { from: "worker", fromId: "4d602738" })).toBe("delivered");
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '<cross-session-message from="worker" from-id="4d602738">\nnote\n</cross-session-message>' }),
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  it("keeps a named agent's short id on input the ending window holds, and frames it at the flush (#356)", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    const record = manager.getRecord(id) as AgentRecord;
    record.ending = true;

    expect(await manager.deliver(id, "note", { from: "worker", fromId: "4d602738" })).toBe("held");
    expect(record.held).toEqual([{ text: "note", from: "worker", fromId: "4d602738" }]);
    record.ending = false;
    settleRun(manager, id);
    await vi.waitFor(() => expect(session.sendCustomMessage).toHaveBeenCalledTimes(1));
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '<cross-session-message from="worker" from-id="4d602738">\nnote\n</cross-session-message>' }),
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  it("keeps the owner's own text a plain prompt, with no custom message", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));

    expect(await manager.deliver(id, "go left")).toBe("delivered");
    expect(session.prompt).toHaveBeenCalledWith("go left", expect.objectContaining({ streamingBehavior: "steer" }));
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("queues onto pendingSteers when the session isn't ready yet", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
    const record = manager.getRecord(id)!;
    record.session = undefined; // not ready

    expect(await manager.deliver(id, "first")).toBe("queued");
    expect(await manager.deliver(id, "second")).toBe("queued");
    expect(record.pendingSteers).toEqual([{ text: "first" }, { text: "second" }]);
  });

  it("keeps a record busy until pi reports a steer's disposition, even when the prompt resolves first", async () => {
    manager = new AgentManager();
    const session = liveSession();
    let report: (() => void) | undefined;
    session.prompt = vi.fn((_text: string, opts: { preflightResult?: () => void }) => {
      report = opts.preflightResult;
      return Promise.resolve();
    });
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    expect(await manager.deliver(id, "go")).toBe("delivered");
    expect(manager.getRecord(id)?.preflight).toBe(1);
    settleRun(manager, id);
    await new Promise((done) => setTimeout(done, 60));
    expect(internals(manager).lives.has(id)).toBe(true);
    report?.();
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.preflight).toBe(0);
  });

  it("keeps a record busy until the custom steer's message_start is observed", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.sendCustomMessage = vi.fn(() => new Promise<void>(() => {}));
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    expect(await manager.deliver(id, "go", { from: "main" })).toBe("delivered");
    const record = manager.getRecord(id)!;
    expect(record.preflight).toBe(1);
    settleRun(manager, id);
    await new Promise((done) => setTimeout(done, 60));
    expect(internals(manager).lives.has(id)).toBe(true);
    observeLastCustom(session);
    await record.promise;
    expect(record.preflight).toBe(0);
  });

  it("releases a custom steer's preflight at the send's own resolution on a streaming session", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.isStreaming = true;
    session.agent.state.isStreaming = true;
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    expect(await manager.deliver(id, "go", { from: "main" })).toBe("delivered");
    await vi.waitFor(() => expect(manager.getRecord(id)?.preflight).toBe(0));
    // The send's resolution is the release; no message_start was emitted.
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
  });

  it("stops counting a steer whose preflight never reports, after a bound, and lets the record settle", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.prompt = vi.fn(() => Promise.resolve());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const id = spawnHosted(manager, session);
      await vi.advanceTimersByTimeAsync(10);
      expect(manager.getRecord(id)?.session).toBe(session);
      expect(await manager.deliver(id, "go")).toBe("delivered");
      const record = manager.getRecord(id)!;
      expect(record.preflight).toBe(1);
      settleRun(manager, id);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(record.preflight).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(record.preflight).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not report preflight"));
      await vi.advanceTimersByTimeAsync(5_000);
      await record.promise;
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("parks a steer pi rejects as already processing in held", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.prompt = vi.fn(() => Promise.reject(new Error("Agent is already processing")));
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    expect(await manager.deliver(id, "again")).toBe("delivered");
    await vi.waitFor(() => expect(manager.getRecord(id)?.held).toEqual([{ text: "again", from: undefined }]));
    expect(manager.getRecord(id)?.preflight).toBe(0);
  });

  it("parks a rejected custom steer in held with its sender", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.sendCustomMessage = vi.fn(() => Promise.reject(new Error("Agent is already processing")));
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    expect(await manager.deliver(id, "again", { from: "main" })).toBe("delivered");
    await vi.waitFor(() => expect(manager.getRecord(id)?.held).toEqual([{ text: "again", from: "main" }]));
    expect(manager.getRecord(id)?.preflight).toBe(0);
  });

  it("refuses a finished agent it cannot reopen from a session file", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.childSettings = undefined; // nothing to reopen from
    expect(await manager.deliver(id, "too late")).toBe(false);
  });

  it("resumes a finished agent from its session file with a fresh max_turns budget", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", maxTurns: 2 });
    const record = manager.getRecord(id)!;
    await record.promise;
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again done" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "more")).toBe("resumed");
    await manager.getRecord(id)?.promise;
    expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "more", expect.objectContaining({ maxTurns: 2 }));
    expect(record.result).toBe("again done");
  });

  it("refuses a settled record's resume to a sender that does not own it, naming the owner", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    vi.mocked(resumeAgent).mockClear();

    expect(await manager.deliver(id, "more", { sender: { agentId: "parent-1" } })).toBe(false);
    const refusal = manager.refusalOf(id) ?? "";
    expect(refusal).toContain('only its owner, main');
    expect(refusal).toContain('Send your instruction to "main" instead.');
    expect(resumeAgent).not.toHaveBeenCalled();

    // The human at a UI surface passes no sender and may always resume.
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(id, "more", { sender: undefined })).toBe("resumed");
    await manager.getRecord(id)?.promise;
  });

  it("refuses main the resume of a nested settled child, and lets its owner take it", async () => {
    manager = new AgentManager();
    // The parent's run stays in flight: only a running parent may continue its child (decision 3).
    vi.mocked(runAgent).mockImplementationOnce(() => new Promise(() => {}) as never);
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    resolvedRun();
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parent });
    const child = manager.getRecord(childId)!;
    await child.promise;
    vi.mocked(resumeAgent).mockClear();

    expect(await manager.deliver(childId, "more", { sender: "main" })).toBe(false);
    expect(manager.refusalOf(childId)).toContain("only its owner, " + parent.slice(0, 8));

    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(childId, "more", { sender: { agentId: parent } })).toBe("resumed");
    await manager.getRecord(childId)?.promise;
  });

  it("refuses the UI's resume of a nested child whose parent has finished, naming the parent", async () => {
    manager = new AgentManager();
    // The parent's run ends while the child's is still in flight, which is what pauses the child.
    resolvedRun();
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    // The child's run hosts its session before it waits, so its record stays reopenable: the refusal under test
    // is then what stops the resume, not a reopen that had nothing to open.
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      hostChild(opts, mockSession());
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never;
    });
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parent });
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(childId)!.promise?.catch(() => {});
    vi.mocked(resumeAgent).mockClear();

    // The parent's settle paused the child. The UI passes no sender, so it is the one resume `canResume` lets
    // through without an owner, and decision 3 is what stops it: a child never runs while its parent is finished.
    expect(manager.getRecord(childId)).toMatchObject({ status: "stopped", endedBy: "pause" });
    // `false` alone would also be a reopen that failed, so the refusal has to come before the reopen for the
    // boolean to mean anything: this record is reopenable (its run hosted a session), and the reopen is never
    // attempted at all.
    vi.mocked(createChildSession).mockClear();
    expect(await manager.deliver(childId, "more")).toBe(false);
    expect(createChildSession).not.toHaveBeenCalled();
    const refusal = manager.refusalOf(childId) ?? "";
    expect(refusal).toContain(`Agent "X" (id ${childId}) is nested under "${parent.slice(0, 8)}"`);
    expect(refusal).toContain("only its parent can continue it, and that parent has finished");
    expect(refusal).toContain(`Send your instruction to "${parent.slice(0, 8)}" instead`);
    expect(resumeAgent).not.toHaveBeenCalled();

    // The parent's own resume is the way back in, and its note names the child it paused.
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(parent, "continue")).toBe("resumed");
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt).toContain(`Your nested child was paused when your run ended: ${childId} "child"`);
    await manager.getRecord(parent)?.promise;
  });

  it("re-checks the parent after the reopen: one that ends while the child reopens does not start it", async () => {
    manager = new AgentManager();
    // The parent's run stays in flight, so the child's settle leaves it resumable...
    vi.mocked(runAgent).mockImplementationOnce((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    resolvedRun();
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parent });
    await manager.getRecord(childId)!.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });

    // ... and the reopen the UI's resume opened is still in flight when the parent ends.
    let releaseReopen!: () => void;
    const reopening = new Promise<void>((resolve) => {
      releaseReopen = resolve;
    });
    vi.mocked(createChildSession).mockClear().mockImplementationOnce(async () => {
      await reopening;
      return mockSession();
    });
    const delivery = manager.deliver(childId, "more");
    await vi.waitFor(() => expect(createChildSession).toHaveBeenCalledTimes(1));
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;
    releaseReopen();

    // The invariant is judged on the records the resume starts under, not on the ones the entry check saw.
    expect(await delivery).toBe(false);
    expect(manager.refusalOf(childId)).toContain(`is nested under "${parent.slice(0, 8)}"`);
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(manager.getRecord(childId)?.status).not.toBe("running");
  });

  it("refuses the parent's own resume once that parent ended during the reopen, and drops the session it bound", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementationOnce((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    resolvedRun();
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parent });
    await manager.getRecord(childId)!.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });

    // The parent's own delivery to its settled child: allowed while the parent runs, and its reopen is still in
    // flight when the parent's run stops (Esc, TaskStop or the cap).
    let releaseReopen!: () => void;
    const reopening = new Promise<void>((resolve) => {
      releaseReopen = resolve;
    });
    let reopened!: ReturnType<typeof mockSession>;
    vi.mocked(createChildSession).mockClear().mockImplementationOnce(async () => {
      await reopening;
      reopened = mockSession();
      return reopened;
    });
    const delivery = manager.deliver(childId, "more", { sender: { agentId: parent } });
    await vi.waitFor(() => expect(createChildSession).toHaveBeenCalledTimes(1));
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;
    releaseReopen();

    expect(await delivery).toBe(false);
    // The sender is the parent, so the refusal does not send it to itself.
    expect(manager.refusalOf(childId)).toContain(`is nested under "${parent.slice(0, 8)}", which ended before this resume could start it; nothing was delivered`);
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(manager.getRecord(childId)?.status).not.toBe("running");
    // A resume that never started leaves no session bound to the record.
    expect(manager.getRecord(childId)?.session).toBeUndefined();
    expect(reopened.dispose).toHaveBeenCalled();
  });

  it("refuses input that lands during the late refusal's teardown instead of parking it", async () => {
    manager = new AgentManager();
    // The parent's run stays in flight, so the child settles resumable under a parent that can still take it.
    vi.mocked(runAgent).mockImplementationOnce((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    resolvedRun();
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parent });
    await manager.getRecord(childId)!.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });

    // The parent ends while the reopen is in flight, and that refusal's teardown is still awaited when the next
    // delivery for the child arrives: the record's `transition` is set, so `deliver` parks it as "held".
    let releaseReopen!: () => void;
    const reopening = new Promise<void>((resolve) => {
      releaseReopen = resolve;
    });
    let releaseTeardown!: () => void;
    const teardown = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    const reopened = { ...mockSession(), dispose: vi.fn(() => teardown) };
    vi.mocked(createChildSession).mockClear().mockImplementationOnce(async () => {
      await reopening;
      return reopened;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const delivery = manager.deliver(childId, "more");
    await vi.waitFor(() => expect(createChildSession).toHaveBeenCalledTimes(1));
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;
    releaseReopen();

    // The refusal is now in its teardown await: `dispose` is called and `transition` holds the record.
    try {
      await vi.waitFor(() => expect(reopened.dispose).toHaveBeenCalled());
      expect(manager.getRecord(childId)?.transition).toBe("teardown");
      expect(await manager.deliver(childId, "second")).toBe("held");
      expect(manager.getRecord(childId)?.pendingInput).toHaveLength(1);
    } finally {
      releaseTeardown();
    }

    expect(await delivery).toBe(false);
    // Nothing is left for an unrelated settle to deliver later: the parked delivery is handed back to `deliver`,
    // refused under the same rule, and reported where the original "held" answer cannot reach its sender.
    expect(manager.getRecord(childId)?.pendingInput).toBeUndefined();
    expect(resumeAgent).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(warn.mock.calls.flat().join("\n")).toContain(`dropped 1 of 1 input(s) parked for ${childId}`),
    );
    expect(manager.getRecord(childId)?.status).not.toBe("running");
    warn.mockRestore();
  });

  it("does not gate a running target on who the sender is", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));

    expect(await manager.deliver(id, "go", { sender: { agentId: "another-agent" } })).toBe("delivered");
    expect(session.prompt).toHaveBeenCalledWith("go", expect.objectContaining({ streamingBehavior: "steer" }));
  });

  it("reports a wildcard target that settled first instead of reopening it", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;
    vi.mocked(resumeAgent).mockClear();

    expect(await manager.deliver(id, "anyone", { allowResume: false, sender: "main" })).toBe(false);
    expect(manager.refusalOf(id)).toBe("it finished before the message arrived.");
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  it("stamps the tool a run is executing, and clears it on the matching end or at a resume", async () => {
    manager = new AgentManager();
    let opts!: RunOptions;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, runOptions) => {
      opts = runOptions;
      hostChild(runOptions, liveSession());
      return new Promise(() => {});
    });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;

    opts.onToolActivity?.({ type: "start", toolName: "grep" });
    expect(record.currentTool).toBe("grep");
    // A non-matching end is another tool's: the newest one is still running.
    opts.onToolActivity?.({ type: "end", toolName: "read" });
    expect(record.currentTool).toBe("grep");
    opts.onToolActivity?.({ type: "end", toolName: "grep" });
    expect(record.currentTool).toBeUndefined();
    // A spawn-time diagnostic rides the same channel and is not a tool.
    opts.onToolActivity?.({ type: "start", toolName: "scoped-models-error:x" });
    expect(record.currentTool).toBeUndefined();

    // Settle the run, then resume it: the wrapper of that run is the other place a tool is stamped.
    settleRun(manager, id);
    await record.promise;
    record.currentTool = "bash";
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(id, "more")).toBe("resumed");
    expect(record.currentTool).toBeUndefined();
    const resumeOptions = vi.mocked(resumeAgent).mock.calls[0][2] as { onToolActivity?: (activity: { type: "start" | "end"; toolName: string }) => void };
    resumeOptions.onToolActivity?.({ type: "start", toolName: "edit" });
    expect(record.currentTool).toBe("edit");
    resumeOptions.onToolActivity?.({ type: "end", toolName: "edit" });
    expect(record.currentTool).toBeUndefined();
    await record.promise;
  });

  it("asks for a turn on every message a subagent sends, so a second one still wakes an idle main", async () => {
    manager = new AgentManager();
    const sendMessage = vi.fn();
    const pi = { sendMessage } as unknown as ExtensionAPI;

    expect(manager.sendToMain(pi, "audit", "first")).toBe("Message handed to the main session.");
    // Same sender, latest: no window may leave this one appended to an idle main without a turn.
    expect(manager.sendToMain(pi, "audit", "second")).toBe("Message handed to the main session.");
    expect(manager.sendToMain(pi, "recon", "third")).toBe("Message handed to the main session.");

    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      customType: "pi-subagents-message",
      content: '<cross-session-message from="audit">\nfirst\n</cross-session-message>',
      display: true,
      details: { from: "audit" },
    });
    expect(sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(sendMessage.mock.calls[1][1]).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(sendMessage.mock.calls[2][1]).toEqual({ triggerTurn: true, deliverAs: "steer" });
  });

  it("writes a named agent's short id into the frame it hands to main (#356)", () => {
    manager = new AgentManager();
    const sendMessage = vi.fn();
    manager.sendToMain({ sendMessage } as unknown as ExtensionAPI, "worker", "done", "4d602738");
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      content: '<cross-session-message from="worker" from-id="4d602738">\ndone\n</cross-session-message>',
      details: { from: "worker" },
    });
  });

  it("a resumed agent reads the frame first, then the paused note, then the interruption notice", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    addPausedChild(id);
    record.status = "interrupted";
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "more", { from: "main" })).toBe("resumedAfterCrash");
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt.startsWith('<cross-session-message from="main">\nmore\n</cross-session-message>')).toBe(true);
    const pausedAt = prompt.indexOf("Your nested child was paused when your run ended");
    const noticeAt = prompt.indexOf("You were interrupted by a crash.");
    expect(pausedAt).toBeGreaterThan(0);
    expect(noticeAt).toBeGreaterThan(pausedAt);
    expect(prompt.endsWith("check state before continuing.")).toBe(true);
  });

  it("a resumed agent's frame carries a named sender's short id (#356)", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "more", { from: "worker", fromId: "4d602738" })).toBe("resumed");
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt.startsWith('<cross-session-message from="worker" from-id="4d602738">\nmore\n</cross-session-message>')).toBe(true);
  });

  it("an owner's resume keeps the paused note first and the text inside the interruption note", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    addPausedChild(id);
    record.status = "interrupted";
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "more")).toBe("resumedAfterCrash");
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt.startsWith("Your nested child was paused when your run ended")).toBe(true);
    expect(prompt.indexOf("You were interrupted by a crash.")).toBeGreaterThan(0);
    expect(prompt.endsWith("\n\nmore")).toBe(true);
    expect(prompt).not.toContain("cross-session-message");
  });

  it("delivers input parked during a teardown one item at a time, each with its sender", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "after teardown" });
    const child = { ...mockSession(), prompt: vi.fn(() => Promise.resolve()) };
    vi.mocked(createChildSession).mockResolvedValueOnce(child);
    record.transition = "teardown";

    expect(await manager.deliver(id, "first", { from: "worker", fromId: "4d602738" })).toBe("held");
    expect(await manager.deliver(id, "second")).toBe("held");
    expect(record.pendingInput).toEqual([{ text: "first", from: "worker", fromId: "4d602738" }, { text: "second" }]);
    expect(resumeAgent).not.toHaveBeenCalled();

    (manager as unknown as { endTransition(r: AgentRecord): void }).endTransition(record);
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(resumeAgent).mock.calls[0][1]).toMatch(
      /^<cross-session-message from="worker" from-id="4d602738">\nfirst\n<\/cross-session-message>$/,
    );
    // The owner's item never lands in a user turn wrapped in the agent's frame.
    await vi.waitFor(() => expect(child.prompt).toHaveBeenCalledWith("second", expect.objectContaining({ streamingBehavior: "steer" })));
  });

  it("refuses input for a child its owner aborted", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.ownerAborted = true;
    vi.mocked(resumeAgent).mockClear();
    expect(await manager.deliver(id, "late")).toBe(false);
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  it("refuses input for a nested child still running when its parent settles; a finished child stays resumable", async () => {
    manager = new AgentManager();
    // The parent's own run stays in flight: the UI may resume a child under a running parent, and the stop below is
    // the parent's.
    vi.mocked(runAgent).mockImplementationOnce(() => new Promise(() => {}) as never);
    const parent = manager.spawn(mockPi, mockCtx, "X", "p", { description: "parent" });
    resolvedRun();
    const finished = manager.spawn(mockPi, mockCtx, "general-purpose", "f", {
      description: "finished",
      parentAgentId: parent,
      depth: 2,
    });
    await manager.getRecord(finished)!.promise;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    const running = manager.spawn(mockPi, mockCtx, "general-purpose", "r", {
      description: "running",
      parentAgentId: parent,
      depth: 2,
    });

    (manager as unknown as { endOwnedChildren(parent: AgentRecord, mode: "stop" | "pause"): void }).endOwnedChildren(manager.getRecord(parent)!, "stop");
    await manager.getRecord(running)!.promise?.catch(() => {});

    expect(manager.getRecord(running)!.ownerAborted).toBe(true);
    expect(await manager.deliver(running, "late")).toBe(false);
    expect(manager.getRecord(finished)!.ownerAborted).toBeUndefined();
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    expect(await manager.deliver(finished, "again")).toBe("resumed");
  });

  it("a child stopped with its owner carries the owner's stopper, not THE USER", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );
    const running = manager.spawn(mockPi, mockCtx, "general-purpose", "r", {
      description: "running",
      parentAgentId: "parent-x",
      depth: 2,
    });

    (manager as unknown as { endOwnedChildren(parent: AgentRecord, mode: "stop" | "pause"): void }).endOwnedChildren({ id: "parent-x", stoppedBy: "main" } as AgentRecord, "stop");
    await manager.getRecord(running)!.promise?.catch(() => {});

    expect(manager.getRecord(running)!.stoppedBy).toBe("main");
  });

  it("refuses a finished agent that is still settling", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.settled = false;
    expect(await manager.deliver(id, "too early")).toBe(false);
  });

  it("logs a rejected steer prompt and does not retry it", async () => {
    manager = new AgentManager();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let captured: ((s: AgentSession) => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      captured = opts?.onSessionCreated;
      return new Promise(() => {});
    });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
    const prompt = vi.fn(() => Promise.reject(new Error("boom")));
    captured?.({ prompt, dispose: vi.fn(), subscribe: () => () => {}, sessionManager: { getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as unknown as AgentSession);

    expect(await manager.deliver(id, "go")).toBe("delivered");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("boom")));
    expect(prompt).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("holds input for an adopting record and delivers it when the adoption window closes", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)?.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "adopted" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    manager.beginAdoption(id);
    expect(manager.isAdopting(id)).toBe(true);
    expect(await manager.deliver(id, "during")).toBe("held");
    expect(resumeAgent).not.toHaveBeenCalled();

    manager.endAdoption(id);
    expect(manager.isAdopting(id)).toBe(false);
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "during", expect.anything()));
  });

  it("keeps a named agent's short id on input parked for an adoption, and frames it when the window closes (#356)", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)?.promise;
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "adopted" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    manager.beginAdoption(id);
    expect(await manager.deliver(id, "during", { from: "worker", fromId: "4d602738" })).toBe("held");
    manager.endAdoption(id);
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledWith(
      expect.anything(),
      '<cross-session-message from="worker" from-id="4d602738">\nduring\n</cross-session-message>',
      expect.anything(),
    ));
  });

  it("flushes input parked during a refused resume's teardown once that teardown ends", async () => {
    const onStart = vi.fn();
    manager = new AgentManager(undefined, undefined, onStart);
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(createChildSession).mockResolvedValueOnce({ ...mockSession(), extensionRunner: { emit: () => hold } });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "after refusal" });
    onStart.mockImplementationOnce(() => {
      throw new Error("stale extension context");
    });

    const refused = manager.deliver(id, "first");
    await vi.waitFor(() => expect(record.transition).toBe("teardown"));
    expect(await manager.deliver(id, "late")).toBe("held");
    expect(record.pendingInput).toEqual([{ text: "late" }]);
    expect(await refused).toBe(false);
    expect(resumeAgent).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "late", expect.anything()));
  });

  it("parks input received during the settle-time teardown and delivers it once the teardown ends", async () => {
    manager = new AgentManager();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    resolvedRun({ ...mockSession(), extensionRunner: { emit: () => hold } });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await vi.waitFor(() => expect(record.transition).toBe("teardown"), { timeout: 5_000 });
    expect(record.settled).toBe(false);
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "after settle" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    expect(await manager.deliver(id, "late")).toBe("held");
    release();
    await record.promise;
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "late", expect.anything()));
  });

  it("parks input for an adopted record whose teardown is running and delivers it when the teardown ends", async () => {
    const source = new AgentManager();
    resolvedRun();
    const id = source.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = source.getRecord(id)!;
    await record.promise;
    const dto = toDto(record);
    source.dispose();

    manager = new AgentManager();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "adopted" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    manager.adopt({ dto, session: { ...mockSession(), extensionRunner: { emit: () => hold } } }, false, { appendEntry: () => undefined });

    expect(await manager.deliver(id, "during")).toBe("held");
    release();
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "during", expect.anything()));
  });

  it("reports only the steers it took to onSteered", async () => {
    const onSteered = vi.fn();
    manager = new AgentManager(undefined, undefined, undefined, undefined, undefined, onSteered);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });

    expect(await manager.steer("nope", "lost")).toBe(false);
    expect(onSteered).not.toHaveBeenCalled();
    expect(await manager.steer(id, "kept")).toBe("queued");
    expect(onSteered).toHaveBeenCalledTimes(1);
    expect(onSteered).toHaveBeenCalledWith(expect.objectContaining({ id }), "kept");
  });

  it("does not report a refused record to onSteered", async () => {
    const onSteered = vi.fn();
    manager = new AgentManager(undefined, undefined, undefined, undefined, undefined, onSteered);
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;
    manager.getRecord(id)!.ownerAborted = true;
    expect(await manager.steer(id, "late")).toBe(false);
    expect(onSteered).not.toHaveBeenCalled();
  });

  it("shares one reopen between concurrent restores", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;
    vi.mocked(createChildSession).mockClear().mockResolvedValue(mockSession());
    const [a, b] = await Promise.all([manager.restoreSession(id), manager.restoreSession(id)]);
    expect(createChildSession).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("two concurrent messages to a finished agent: one resumes it framed, the other steers the resumed run framed", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;
    const child = { ...mockSession(), prompt: vi.fn(() => Promise.resolve()), sendCustomMessage: vi.fn(() => Promise.resolve()) };
    vi.mocked(createChildSession).mockClear().mockResolvedValue(child);
    vi.mocked(resumeAgent).mockClear().mockImplementation(() => new Promise(() => {}));
    const outcomes = await Promise.all([
      manager.deliver(id, "one", { from: "main" }),
      manager.deliver(id, "two", { from: "main" }),
    ]);
    expect([...outcomes].sort()).toEqual(["delivered", "resumed"]);
    expect(createChildSession).toHaveBeenCalledTimes(1);
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect(child.prompt).not.toHaveBeenCalled();
    const resumedPrompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    const steered = child.sendCustomMessage.mock.calls[0][0] as { content: string };
    const framed = (text: string) => `<cross-session-message from="main">\n${text}\n</cross-session-message>`;
    expect(new Set([resumedPrompt, steered.content])).toEqual(new Set([framed("one"), framed("two")]));
  });

  it("logs parked input whose flush is refused", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.transition = "teardown";
    expect(await manager.deliver(id, "parked")).toBe("held");
    record.childSettings = undefined; // the reopen will fail
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    (manager as unknown as { endTransition(r: AgentRecord): void }).endTransition(record);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(`dropped 1 of 1 input(s) parked for ${id}`)));
    warn.mockRestore();
  });

  it("logs a refused parked batch once, naming the dropped count over the parked one", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.transition = "teardown";
    expect(await manager.deliver(id, "one")).toBe("held");
    expect(await manager.deliver(id, "two")).toBe("held");
    expect(await manager.deliver(id, "three")).toBe("held");
    // Two of the three fail: the line has to name both counts, or "dropped 2" reads as the whole parked batch.
    const deliver = vi
      .spyOn(manager, "deliver")
      .mockResolvedValueOnce("delivered")
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("boom"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    (manager as unknown as { endTransition(r: AgentRecord): void }).endTransition(record);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`dropped 2 of 3 input(s) parked for ${id}`)),
    );
    expect(warn.mock.calls.filter(([line]) => String(line).includes("input(s) parked"))).toHaveLength(1);
    deliver.mockRestore();
    warn.mockRestore();
  });

  it("logs input parked during a teardown when the manager shuts down, and never resumes it", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.transition = "teardown";
    expect(await manager.deliver(id, "parked")).toBe("held");
    vi.mocked(resumeAgent).mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await manager.dispose();
    (manager as unknown as { endTransition(r: AgentRecord): void }).endTransition(record);
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`dropped 1 input(s) parked for ${id} during shutdown`));
    expect(resumeAgent).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("logs input parked for an adoption that never ends when the manager shuts down", async () => {
    manager = new AgentManager();
    manager.beginAdoption("adopt-1");
    expect(await manager.deliver("adopt-1", "parked")).toBe("held");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await manager.dispose();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("dropped 1 input(s) parked for adopt-1 during shutdown"));
    warn.mockRestore();
  });

  it("delivers the owner's input to a draining record through the pool's deliver", async () => {
    manager = new AgentManager();
    const deliver = vi.fn(() => Promise.resolve("delivered" as const));
    const record = { id: "old-1", status: "running" } as unknown as AgentRecord;
    manager.setDrainingPools([{ runningCount: () => 1, abortAll: () => 0, dispose: () => {}, ownAgents: () => [record], deliver }]);

    expect(await manager.deliver("old-1", "note")).toBe("delivered");
    expect(deliver).toHaveBeenCalledWith("old-1", "note", {});
  });

  it("a B1-shaped pool without deliver sends a framed custom message into a running session", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const running = { id: "old-1", status: "running", session } as unknown as AgentRecord;
    const finished = { id: "old-2", status: "completed" } as unknown as AgentRecord;
    manager.setDrainingPools([{ runningCount: () => 1, abortAll: () => 0, dispose: () => {}, ownAgents: () => [running, finished] }]);

    expect(await manager.deliver("old-1", "note")).toBe("delivered");
    expect(session.steer).toHaveBeenCalledWith("note");
    expect(await manager.deliver("old-1", "framed", { from: "main" })).toBe("delivered");
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "pi-subagents-message",
        content: '<cross-session-message from="main">\nframed\n</cross-session-message>',
        display: true,
        details: { from: "main", batch: expect.any(String) },
      }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    expect(await manager.deliver("old-2", "late")).toBe(false);
  });

  it("frames an agent message on a draining record even when the pool's deliver predates the options bag", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const record = { id: "old-1", status: "running", session } as unknown as AgentRecord;
    // A pool from an older activation: its deliver takes (id, text) only and would drop the sender.
    const legacyDeliver = vi.fn((_id: string, _text: string) => Promise.resolve("delivered" as const));
    manager.setDrainingPools([{ runningCount: () => 1, abortAll: () => 0, dispose: () => {}, ownAgents: () => [record], deliver: legacyDeliver }]);

    expect(await manager.deliver("old-1", "framed", { from: "main" })).toBe("delivered");
    expect(legacyDeliver).not.toHaveBeenCalled();
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "pi-subagents-message",
        content: '<cross-session-message from="main">\nframed\n</cross-session-message>',
        display: true,
        details: { from: "main", batch: expect.any(String) },
      }),
      { triggerTurn: true, deliverAs: "steer" },
    );

    // The owner's text still goes through the pool's own route.
    expect(await manager.deliver("old-1", "owner")).toBe("delivered");
    expect(legacyDeliver).toHaveBeenCalledWith("old-1", "owner", {});
  });

  it("parks a framed message on a draining record in a teardown, and the pool resumes it framed", async () => {
    const old = new AgentManager();
    try {
      resolvedRun();
      const id = old.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
      const record = old.getRecord(id) as AgentRecord;
      await record.promise;
      record.transition = "teardown";
      vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
      vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });

      manager = new AgentManager();
      manager.setDrainingPools([old]);

      // The owning activation parks it with its sender, where main parked every message.
      expect(await manager.deliver(id, "framed", { from: "worker", fromId: "4d602738" })).toBe("held");
      expect(record.pendingInput).toEqual([{ text: "framed", from: "worker", fromId: "4d602738" }]);
      expect(resumeAgent).not.toHaveBeenCalled();

      (old as unknown as { endTransition(r: AgentRecord): void }).endTransition(record);
      await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledTimes(1));
      expect(vi.mocked(resumeAgent).mock.calls[0][1]).toBe('<cross-session-message from="worker" from-id="4d602738">\nframed\n</cross-session-message>');
    } finally {
      await old.dispose();
    }
  });

  it("parks a framed message on a draining record in its ending window, and the pool wakes it framed", async () => {
    const old = new AgentManager();
    try {
      const session = liveSession();
      const id = spawnHosted(old, session);
      const record = old.getRecord(id) as AgentRecord;
      await vi.waitFor(() => expect(record.session).toBe(session));
      record.ending = true;

      manager = new AgentManager();
      manager.setDrainingPools([old]);

      expect(await manager.deliver(id, "framed", { from: "main" })).toBe("held");
      expect(record.held).toEqual([{ text: "framed", from: "main" }]);
      expect(session.sendCustomMessage).not.toHaveBeenCalled();

      settleRun(old, id);
      expect(record.held).toBeUndefined();
      expect(session.sendCustomMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: "pi-subagents-message",
          content: '<cross-session-message from="main">\nframed\n</cross-session-message>',
          display: true,
          details: { from: "main", batch: expect.any(String) },
        }),
        { triggerTurn: true, deliverAs: "steer" },
      );
    } finally {
      await old.dispose();
    }
  });

  it("hands a framed message for a settled draining record to the pool, which resumes it framed", async () => {
    const old = new AgentManager();
    try {
      resolvedRun();
      const id = old.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
      const record = old.getRecord(id) as AgentRecord;
      await record.promise;
      expect(record.status).toBe("completed");
      vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
      vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "again" });

      manager = new AgentManager();
      manager.setDrainingPools([old]);

      expect(await manager.deliver(id, "framed", { from: "main" })).toBe("resumed");
      expect(vi.mocked(resumeAgent).mock.calls[0][1]).toBe('<cross-session-message from="main">\nframed\n</cross-session-message>');
    } finally {
      await old.dispose();
    }
  });
});

// Regression for #44: the manager wires a caller-supplied parent AbortSignal's
// "abort" event to this.abort(id), stopping the child. Covers the manager in
// isolation — the Agent tool no longer forwards the parent ESC/abort signal to
// child runs, so no production spawn caller passes one today.
describe("AgentManager — finish waits for idle and pending work", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("flushes steers queued before the session existed once it is bound", async () => {
    manager = new AgentManager();
    const session = liveSession();
    let host: (() => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      host = () => hostChild(opts, session);
      return new Promise(() => {});
    });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
    expect(await manager.deliver(id, "first", { from: "main" })).toBe("queued");
    expect(await manager.deliver(id, "second")).toBe("queued");
    expect(await manager.deliver(id, "third", { from: "worker", fromId: "4d602738" })).toBe("queued");
    expect(manager.getRecord(id)?.pendingSteers).toEqual([
      { text: "first", from: "main" },
      { text: "second" },
      { text: "third", from: "worker", fromId: "4d602738" },
    ]);
    host?.();
    // An agent's queued message stays a custom message through the bind; the owner's stays a plain steer.
    expect(session.agent.steer).toHaveBeenCalledWith(expect.objectContaining({
      role: "custom",
      content: '<cross-session-message from="main">\nfirst\n</cross-session-message>',
      details: { from: "main", batch: expect.any(String) },
    }));
    expect(session.agent.steer).toHaveBeenCalledWith(expect.objectContaining({
      content: '<cross-session-message from="worker" from-id="4d602738">\nthird\n</cross-session-message>',
    }));
    expect(session.steer).toHaveBeenCalledWith("second");
  });

  it("wakes a settled session that holds parked input instead of finishing it", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    const record = manager.getRecord(id) as AgentRecord;
    record.held = [{ text: "late note", from: "main" }];
    settleRun(manager, id);
    // A held agent message is the agent-message type, not the fork's wake: the viewer and the frame agree on the sender.
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "pi-subagents-message",
        content: '<cross-session-message from="main">\nlate note\n</cross-session-message>',
        display: true,
        details: { from: "main", batch: expect.any(String) },
      }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    expect(record.held).toBeUndefined();
    expect(internals(manager).lives.has(id)).toBe(true);
  });

  it("flushes an ending-window batch per item in order: agent messages framed, the owner's text a wake", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    const record = manager.getRecord(id) as AgentRecord;
    record.ending = true;

    expect(await manager.deliver(id, "from-main", { from: "main" })).toBe("held");
    expect(await manager.deliver(id, "from-owner")).toBe("held");
    expect(await manager.deliver(id, "from-agent", { from: "agent-x" })).toBe("held");
    record.ending = false;
    settleRun(manager, id);

    await vi.waitFor(() => expect(session.sendCustomMessage).toHaveBeenCalledTimes(3));
    const sent = session.sendCustomMessage.mock.calls.map(([message]) => message as {
      customType: string; content: string; display: boolean; details: { from?: string };
    });
    expect(sent.map((message) => message.customType)).toEqual([
      "pi-subagents-message",
      "pi-subagents-wake",
      "pi-subagents-message",
    ]);
    expect(sent[0].content).toBe('<cross-session-message from="main">\nfrom-main\n</cross-session-message>');
    expect(sent[0].details).toEqual({ from: "main", batch: expect.any(String) });
    expect(sent[1].content).toBe("from-owner");
    expect(sent[1].display).toBe(false);
    expect(sent[1].details.from).toBeUndefined();
    expect(sent[2].content).toBe('<cross-session-message from="agent-x">\nfrom-agent\n</cross-session-message>');
    expect(sent[2].details).toEqual({ from: "agent-x", batch: expect.any(String) });
  });

  it("wakes a settled session that still has queued messages", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.agent.hasQueuedMessages = () => true;
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    settleRun(manager, id);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "pi-subagents-wake" }), {
      triggerTurn: true,
      deliverAs: "steer",
    });
  });

  it("a stopped finish names the input it drops and empties the session queue", async () => {
    manager = new AgentManager();
    const session = liveSession();
    session.clearQueue = vi.fn(() => ({ steering: ["queued steer"], followUp: ["queued follow-up"] }));
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    const record = manager.getRecord(id) as AgentRecord;
    record.held = [{ text: "parked", from: "main" }];
    record.status = "stopped";
    settleRun(manager, id);
    const text = await record.promise;
    // The loss report names the text the sender wrote, never the frame the child would have read.
    expect(text).toContain('Input not delivered because the agent finished first: "parked", "queued steer", "queued follow-up".');
    expect(text).not.toContain("cross-session-message");
    expect(record.result).toBe(text);
    expect(session.clearQueue).toHaveBeenCalledTimes(1);
  });

  it("counts a nested result delivered only once the parent observes the wake", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const parentId = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(parentId)?.session).toBe(session));
    const child = { parentAgentId: parentId, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "child result");
    await vi.waitFor(() => expect(session.sendCustomMessage).toHaveBeenCalledTimes(1));
    expect(child.resultDelivered).toBe(false);
    observeLastCustom(session);
    expect(child.resultDelivered).toBe(true);
  });

  /** A finished nested child of a running parent, reopened so it can be resumed; the parent's session is the test's to observe. */
  const finishedNestedChild = async () => {
    manager = new AgentManager();
    const session = liveSession();
    const parentId = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(parentId)?.session).toBe(session));
    resolvedRun();
    const childId = manager.spawn(mockPi, mockCtx, "X", "p", { description: "child", parentAgentId: parentId });
    const child = manager.getRecord(childId) as AgentRecord;
    await child.promise;
    await reopen(manager, childId);
    vi.mocked(resumeAgent).mockImplementationOnce(() => new Promise(() => {}));
    return { session, child };
  };

  it("an earlier run's nested notice that lands after the child resumed leaves the new run undelivered (#358)", async () => {
    const { session, child } = await finishedNestedChild();
    manager.deliverNested(child, "first run's result");
    await vi.waitFor(() => expect(session.sendCustomMessage).toHaveBeenCalledTimes(1));
    expect(manager.resume(child.id, "more")).toBe(child);
    // The notice was already handed to the parent's session, so it still lands there.
    observeLastCustom(session);
    expect(child.status).toBe("running");
    expect(child.resultDelivered).toBe(false);
  });

  it("drops an earlier run's nested notice still held for the parent when the child resumes (#358)", async () => {
    const { session, child } = await finishedNestedChild();
    manager.deliverNested(child, "first run's result");
    expect(manager.resume(child.id, "more")).toBe(child);
    await new Promise((resolve) => setTimeout(resolve, NUDGE_HOLD_MS + 50));
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
    expect(child.resultDelivered).toBe(false);
  });

  it("sends a nested result as the subagent-notification message, never as a prompt", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const parentId = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(parentId)?.session).toBe(session));
    const child = { parentAgentId: parentId, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "/reload");
    await vi.waitFor(() => expect(session.sendCustomMessage).toHaveBeenCalledTimes(1));
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "subagent-notification", content: "/reload", display: true, details: { batch: expect.any(String) } }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("finishes a settled session only after a second quiet observation", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    settleRun(manager, id);
    expect(internals(manager).lives.has(id)).toBe(true);
    settleRun(manager, id);
    expect(internals(manager).lives.has(id)).toBe(true);
    await vi.waitFor(() => expect(internals(manager).lives.has(id)).toBe(false));
  });

  it("does not finish while a wake it sent is still unobserved", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const parentId = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(parentId)?.session).toBe(session));
    const child = { parentAgentId: parentId, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "child result");
    settleRun(manager, parentId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(internals(manager).lives.has(parentId)).toBe(true);
    expect(child.resultDelivered).toBe(false);
  });

  it("clears the lifecycle tick when it finishes", async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    const tick = internals(manager).lives.get(id)?.tick;
    expect(tick).toBeDefined();
    const clear = vi.spyOn(globalThis, "clearInterval");
    try {
      (manager.getRecord(id) as AgentRecord).status = "stopped";
      settleRun(manager, id);
      expect(clear).toHaveBeenCalledWith(tick);
    } finally {
      clear.mockRestore();
    }
  });

  it("a resumed run starts with a fresh turn budget, not the soft limit of the run before", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id) as AgentRecord;
    await record.promise;
    record.turnBudget = { turns: 1, softLimitReached: true };
    await reopen(manager, id);
    vi.mocked(resumeAgent).mockImplementationOnce(() => new Promise(() => {}));
    manager.resume(id, "more");
    settleRun(manager, id);
    expect(internals(manager).lives.has(id)).toBe(true);
  });
});

describe("AgentManager — finish after a wake steer the aborted run never drained (#103)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  /** Starts a streaming run whose prompt never reports. The test ends the loop with `endLoop`. */
  const streamingRun = async () => {
    manager = new AgentManager();
    const session = {
      ...liveSession(),
      messages: [],
      abort: vi.fn(),
      prompt: vi.fn((_text: string, _options?: { preflightResult?: () => void }) => new Promise<void>(() => {})),
    };
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      void attachSessionLifecycle(session).prompt("go", { observer: opts.observer, signal: opts.signal });
      return new Promise(() => {});
    });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r" });
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    session.isStreaming = true;
    session.agent.state.isStreaming = true;
    session.emit({ type: "agent_start" });
    // The loop returns without draining its steering queue: no message_start for a queued wake, then agent_settled.
    const endLoop = () => {
      session.emit({ type: "agent_end" });
      session.isStreaming = false;
      session.agent.state.isStreaming = false;
      session.emit({ type: "agent_settled" });
    };
    return { id, session, record: manager.getRecord(id) as AgentRecord, endLoop };
  };

  /** Resolves "settled" when the promise does, "hang" when it has not within `ms`. */
  const settlesWithin = async (promise: Promise<unknown>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hang = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("hang"), ms);
    });
    const outcome = await Promise.race([promise.then(() => "settled"), hang]);
    clearTimeout(timer);
    return outcome;
  };

  it("settles a stopped record whose queued wake the aborted loop never drained", async () => {
    const { id, record, endLoop } = await streamingRun();
    const child = { parentAgentId: id, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "child result");
    await vi.waitFor(() => expect(internals(manager).waking.has(id)).toBe(true));
    manager.abort(id);
    endLoop();
    expect(await settlesWithin(record.promise, 1000)).toBe("settled");
    expect(child.resultDelivered).toBe(false);
  });

  it("names held input whose wake the aborted loop never drained", async () => {
    const { id, record, endLoop } = await streamingRun();
    record.held = [{ text: "also run the linter" }];
    endLoop();
    await vi.waitFor(() => expect(internals(manager).waking.has(id)).toBe(true));
    manager.abort(id);
    expect(await settlesWithin(record.promise, 1000)).toBe("settled");
    expect(record.result).toContain('"also run the linter"');
  });

  it("settles a soft-limited record whose queued wake the hard stop never drained", async () => {
    const { id, record, endLoop } = await streamingRun();
    record.turnBudget = { turns: 1, softLimitReached: true };
    const child = { parentAgentId: id, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "child result");
    endLoop();
    expect(await settlesWithin(record.promise, 1000)).toBe("settled");
    expect(child.resultDelivered).toBe(false);
  });

  it("settles a wake steered into a run already streaming, with no run start after it", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    const child = { parentAgentId: id, resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(child, "child result");
    await vi.waitFor(() => expect(internals(manager).waking.has(id)).toBe(true));
    observeLastCustom(session);
    expect(child.resultDelivered).toBe(true);
    endLoop();
    expect(await settlesWithin(record.promise, 1000)).toBe("settled");
  });

  // #308: `agent_end` ends one low-level attempt; pi's retry, the settle boundary and a compaction or queued
  // continuation continue the same run in place, so only `agent_settled` ends it.
  it("steers a message sent after an attempt ended, while the session still streams", async () => {
    const { id, record, session } = await streamingRun();
    session.emit({ type: "agent_end" });
    expect(record.ending).toBe(true);

    expect(await manager.deliver(id, "late", { from: "main" })).toBe("delivered");
    expect(record.held).toBeUndefined();
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      {
        customType: "pi-subagents-message",
        content: '<cross-session-message from="main">\nlate\n</cross-session-message>',
        display: true,
        details: { from: "main", batch: expect.any(String) },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  it("still holds once the run has stopped streaming, and the settle flushes it", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    session.emit({ type: "agent_end" });
    // pi drops the session's busy flag in `_emitAgentSettled`, and the agent's own on run end, before the settle.
    session.isStreaming = false;
    session.agent.state.isStreaming = false;

    expect(await manager.deliver(id, "late")).toBe("held");
    expect(record.held).toEqual([{ text: "late", from: undefined }]);
    expect(session.sendCustomMessage).not.toHaveBeenCalled();

    endLoop();
    await vi.waitFor(() =>
      expect(session.sendCustomMessage).toHaveBeenCalledWith(
        { customType: "pi-subagents-wake", content: "late", display: false, details: { batch: expect.any(String) } },
        { triggerTurn: true, deliverAs: "steer" },
      ),
    );
  });

  it("the incident's chain: two attempts, two messages, nothing held and nothing reported undelivered", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    // pi reports a taken steer's disposition through the prompt's `preflightResult`; the finish check waits on it.
    session.prompt.mockImplementation((_text: string, options?: { preflightResult?: () => void }) => {
      options?.preflightResult?.();
      return new Promise<void>(() => {});
    });
    session.emit({ type: "agent_end" });
    expect(await manager.deliver(id, "first", { from: "main" })).toBe("delivered");
    expect(record.held).toBeUndefined();
    session.emit({ type: "agent_start" });
    expect(await manager.deliver(id, "second")).toBe("delivered");
    expect(session.prompt).toHaveBeenCalledWith("second", expect.objectContaining({ streamingBehavior: "steer" }));
    expect(record.held).toBeUndefined();
    // pi started the steer: the run read it, so the finish has nothing to report as undelivered.
    observeLastCustom(session);

    endLoop();
    const text = await record.promise;
    expect(text).not.toContain("Input not delivered");
    expect(record.held).toBeUndefined();
  });

  /** The loss line's rendering of a framed steer, as `dropUndelivered` quotes it. */
  const framed = (text: string) => `<cross-session-message from="main">\n${text}\n</cross-session-message>`;

  it("names every framed steer the stopped run never read, on pi's one-at-a-time steering mode", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    session.emit({ type: "agent_end" });
    expect(await manager.deliver(id, "one", { from: "main" })).toBe("delivered");
    expect(await manager.deliver(id, "two", { from: "main" })).toBe("delivered");
    // pi's default steering mode previews one message: only the queue head is readable, never both.
    const [[head]] = session.sendCustomMessage.mock.calls as unknown as [
      [{ customType: string; content: string; display: boolean; details: unknown }],
    ];
    session.agent.peekQueuedMessages.mockReturnValue([{ role: "custom", ...head, timestamp: Date.now() }]);

    manager.abort(id);
    endLoop();
    const text = await record.promise;
    expect(text).toContain(framed("one"));
    expect(text).toContain(framed("two"));
    expect(record.sentFramed).toBeUndefined();
  });

  it("names a framed steer queued behind the owner's own steer", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    session.prompt.mockImplementation((_text: string, options?: { preflightResult?: () => void }) => {
      options?.preflightResult?.();
      return new Promise<void>(() => {});
    });
    session.emit({ type: "agent_end" });
    expect(await manager.deliver(id, "owner text")).toBe("delivered");
    expect(await manager.deliver(id, "late", { from: "main" })).toBe("delivered");
    // The owner's text is a user message ahead of the frame in the same queue, so the preview shows only it.
    session.agent.peekQueuedMessages.mockReturnValue([
      { role: "user", content: [{ type: "text", text: "owner text" }], timestamp: Date.now() },
    ]);

    manager.abort(id);
    endLoop();
    const text = await record.promise;
    expect(text).toContain(framed("late"));
  });

  it("leaves out a framed steer the run already started", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    session.emit({ type: "agent_end" });
    expect(await manager.deliver(id, "read", { from: "main" })).toBe("delivered");
    observeLastCustom(session);
    expect(record.sentFramed).toEqual([]);

    manager.abort(id);
    endLoop();
    const text = await record.promise;
    expect(text).not.toContain("Input not delivered");
  });

  it("names a steered frame once, ahead of the texts the session queue still holds", async () => {
    const { id, record, session, endLoop } = await streamingRun();
    session.clearQueue = vi.fn(() => ({ steering: ["queued steer"], followUp: [] }));
    session.emit({ type: "agent_end" });
    expect(await manager.deliver(id, "late", { from: "main" })).toBe("delivered");

    manager.abort(id);
    endLoop();
    const text = await record.promise;
    const steered = text.indexOf(framed("late"));
    expect(steered).toBeGreaterThan(-1);
    expect(text.indexOf('"queued steer"')).toBeGreaterThan(steered);
    expect(text.split(framed("late"))).toHaveLength(2);
    expect(text.split('"queued steer"')).toHaveLength(2);
  });

  it("holds for a stopped record whose session is still streaming", async () => {
    const { id, record, session } = await streamingRun();
    session.emit({ type: "agent_end" });
    record.status = "stopped";

    expect(await manager.deliver(id, "late", { from: "main" })).toBe("held");
    expect(record.held).toEqual([{ text: "late", from: "main" }]);
  });
});

describe("AgentManager — nested results batch per parent (#83)", () => {
  let manager: AgentManager;
  afterEach(() => {
    manager?.dispose();
    vi.useRealTimers();
  });

  /** A settled nested child of `parentId`. */
  const nestedChild = (parentId: string) => ({ parentAgentId: parentId, resultDelivered: false, status: "completed" }) as unknown as AgentRecord;

  /** The marks the RPC `consume` verb sets: the caller already showed the model this result. */
  const consumed = (record: AgentRecord) => {
    record.resultConsumed = true;
    record.resultDelivered = true;
  };

  /** A hosted parent, then fake timers so the window is driven by `vi.advanceTimersByTime`. */
  const parentWithSession = async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return { id, session };
  };

  it("sends results that settle within the window as one message, and a pulled result from a later window sends nothing", async () => {
    const { id, session } = await parentWithSession();
    const first = nestedChild(id);
    const second = nestedChild(id);
    manager.deliverNested(first, "first");
    vi.advanceTimersByTime(100);
    manager.deliverNested(second, "second");
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "subagent-notification", content: "first\n\nsecond" }),
      expect.anything(),
    );
    observeLastCustom(session);
    expect([first.resultDelivered, second.resultDelivered]).toEqual([true, true]);
    const third = nestedChild(id);
    manager.deliverNested(third, "third");
    consumed(third);
    vi.advanceTimersByTime(NUDGE_HOLD_MS * 2);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when a pull empties the open window", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    vi.advanceTimersByTime(50);
    consumed(child);
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("flushes an open window at once when the parent's decide runs, and the parent stays live", async () => {
    const { id, session } = await parentWithSession();
    manager.deliverNested(nestedChild(id), "child result");
    settleRun(manager, id);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(manager.getRecord(id)?.status).toBe("running");
    expect(internals(manager).lives.has(id)).toBe(true);
  });

  it("holds a window that closes while an earlier wake is unobserved, then sends it once that wake is observed", async () => {
    const { id, session } = await parentWithSession();
    manager.deliverNested(nestedChild(id), "first");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    manager.deliverNested(nestedChild(id), "second");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    observeLastCustom(session);
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(2);
    expect(session.sendCustomMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: "second" }), expect.anything());
  });

  it("a pull during the window removes that result from the batch", async () => {
    const { id, session } = await parentWithSession();
    const first = nestedChild(id);
    const second = nestedChild(id);
    manager.deliverNested(first, "first");
    manager.deliverNested(second, "second");
    consumed(second);
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "first" }), expect.anything());
  });

  it("a result is in flight only while its sent batch is unobserved, and that never consumes it", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    expect(internals(manager).nestedInFlight.has(child)).toBe(false);
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(internals(manager).nestedInFlight.has(child)).toBe(true);
    observeLastCustom(session);
    expect(internals(manager).nestedInFlight.has(child)).toBe(false);
    expect(child.resultConsumed).toBeUndefined();
  });

  it("a child result sent from inside the parent's agent_settled listener wakes the parent, which stays live until that wake runs", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    const settled = { type: "agent_settled" };
    session.subscribe((event) => {
      if (event === settled) manager.deliverNested(child, "late child");
    });
    session.emit(settled);
    settleRun(manager, id);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "late child" }), expect.anything());
    expect(manager.getRecord(id)?.status).toBe("running");
    expect(internals(manager).lives.has(id)).toBe(true);
    observeLastCustom(session);
    expect(child.resultDelivered).toBe(true);
    expect(internals(manager).waking.has(id)).toBe(false);
    settleRun(manager, id);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
  });

  it("a result text starting with /reload is delivered as a message and runs no command", async () => {
    const { id, session } = await parentWithSession();
    manager.deliverNested(nestedChild(id), "/reload now");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "/reload now" }), expect.anything());
    expect(session.prompt).not.toHaveBeenCalled();
  });
});

describe("AgentManager — parent abort signal forwarding (#44)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("aborts the child when the parent signal aborts", () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const parent = new AbortController();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
      signal: parent.signal,
    });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");

    parent.abort();
    expect(record.status).toBe("stopped");
    expect(record.completedAt).toBeGreaterThan(0);
  });
});

describe("AgentManager — listAgents() ordering", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("returns records sorted by startedAt descending (most recent first)", () => {
    manager = new AgentManager();
    resolvedRun();

    const a = manager.spawn(mockPi, mockCtx, "X", "1", { description: "a" });
    const b = manager.spawn(mockPi, mockCtx, "X", "2", { description: "b" });
    const c = manager.spawn(mockPi, mockCtx, "X", "3", { description: "c" });

    // Force deterministic startedAt — Date.now() can collide on fast runs
    manager.getRecord(a)!.startedAt = 100;
    manager.getRecord(b)!.startedAt = 200;
    manager.getRecord(c)!.startedAt = 300;

    expect(manager.listAgents().map((r) => r.id)).toEqual([c, b, a]);
  });
});

describe("AgentManager — abortAll", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("stops both queued and running agents and returns the total count", () => {
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const running = manager.spawn(mockPi, mockCtx, "X", "r", {
      description: "r",
    });
    const queued = manager.spawn(mockPi, mockCtx, "Y", "q", {
      description: "q",
    });
    expect(manager.getRecord(running)?.status).toBe("running");
    expect(manager.getRecord(queued)?.status).toBe("queued");

    expect(manager.abortAll()).toBe(2);
    expect(manager.getRecord(running)?.status).toBe("stopped");
    expect(manager.getRecord(queued)?.status).toBe("stopped");
    expect(manager.hasRunning()).toBe(false);
  });

  it("settles queued records through the completion tail and leaves running ones to unwind", () => {
    const completed: AgentRecord[] = [];
    manager = new AgentManager((record) => completed.push(record), 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const running = manager.spawn(mockPi, mockCtx, "X", "r", { description: "r" });
    const queued = manager.spawn(mockPi, mockCtx, "Y", "q", { description: "q" });

    expect(manager.abortAll()).toBe(2);

    const queuedRecord = manager.getRecord(queued)!;
    expect(queuedRecord.status).toBe("stopped");
    expect(queuedRecord.completedAt).toBeDefined();
    expect(queuedRecord.settled).toBe(true);
    // The queued record settles inline; the running record's promise unwinds
    // through afterRun later.
    expect(completed.map((r) => r.id)).toEqual([queued]);
    expect(manager.getRecord(running)!.status).toBe("stopped");
    expect(manager.getRecord(running)!.settled).toBe(false);
  });

  it("returns 0 when there are no running or queued agents", () => {
    manager = new AgentManager();
    expect(manager.abortAll()).toBe(0);
  });
});

describe("AgentManager — hasRunning", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("is true while a background agent is running, false after it completes", async () => {
    manager = new AgentManager();
    resolvedRun();

    expect(manager.hasRunning()).toBe(false);
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
    });
    expect(manager.hasRunning()).toBe(true);

    await manager.getRecord(id)?.promise;
    expect(manager.hasRunning()).toBe(false);
  });

  it("is true when an agent is queued behind the concurrency limit", () => {
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    manager.spawn(mockPi, mockCtx, "X", "r", { description: "r" });
    manager.spawn(mockPi, mockCtx, "Y", "q", { description: "q" });
    expect(manager.hasRunning()).toBe(true);
  });
});

describe("AgentManager — runAgent rejection leaves the record visible with error status", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("sets status='error', captures the error message, and stamps completedAt", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
    });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.error).toBe("boom");
    expect(record.completedAt).toBeGreaterThan(0);
  });
});

// #144 — a run that RESOLVES with a failed final turn (pi never rejects on
// retry exhaustion) must map to status "error", not "completed".
describe("AgentManager — resolved runs with a failed final turn map to error (#144)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  const failedRun = (failure: string, responseText = "") =>
    vi.mocked(runAgent).mockResolvedValue({
      responseText,
      session: mockSession(),
      aborted: false,
      steered: false,
      failure,
    } as any);

  it("sets status='error' and captures the provider message", async () => {
    manager = new AgentManager();
    failedRun("retries exhausted: 529 overloaded");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.error).toBe("retries exhausted: 529 overloaded");
    expect(record.completedAt).toBeGreaterThan(0);
  });

  it("keeps earlier-turn text available as result context, but never as a clean completion", async () => {
    manager = new AgentManager();
    failedRun("provider died", "partial progress from an earlier turn");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.result).toBe("partial progress from an earlier turn");
  });

  it("onComplete sees the error status (routes to subagents:failed in the host)", async () => {
    let completed: AgentRecord | undefined;
    manager = new AgentManager((r) => { completed = r; });
    failedRun("boom");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    await manager.getRecord(id)!.promise;

    expect(completed?.status).toBe("error");
  });

  it("an external stop still wins over a late failure resolution", async () => {
    manager = new AgentManager();
    let resolveRun: ((v: unknown) => void) | undefined;
    const session = mockSession();
    vi.mocked(runAgent).mockImplementation(() => new Promise((r) => { resolveRun = r; }));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    record.status = "stopped"; // external abort() path
    resolveRun!({ responseText: "", session, aborted: false, steered: false, failure: "late error" });
    await record.promise;

    expect(record.status).toBe("stopped");
    expect(record.error).toBeUndefined();
  });

  it("resume(): a failed final turn on the resumed prompt maps to error too", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.status).toBe("completed");

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    // resumeAgent bounds its fallback to this invocation, so a failed empty
    // resume yields text "" — never the prior turn's answer (#144 root-fix).
    vi.mocked(resumeMock).mockResolvedValue({
      text: "",
      failure: "retries exhausted on resume",
    });

    await reopen(manager, id);
    const rec = manager.resume(id, "more");
    await rec!.promise;

    expect(record.status).toBe("error");
    expect(record.error).toBe("retries exhausted on resume");
    expect(record.result).toBe(""); // no stale prior answer
  });

  it("resume(): partial text produced before the failure is kept as result", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x" });
    const record = manager.getRecord(id)!;
    await record.promise;

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockResolvedValue({
      text: "new partial progress",
      failure: "provider died mid-turn",
    });

    await reopen(manager, id);
    const rec = manager.resume(id, "more");
    await rec!.promise;

    expect(record.status).toBe("error");
    expect(record.result).toBe("new partial progress"); // salvageable, this-run text
  });
});

// Every run writes its pi session to disk while it runs. `persist_session` is a
// RETENTION flag: the record's removal (10-minute eviction, or clearCompleted on
// session switch) is the disposal point, and shutdown keeps only a run that is
// still unwinding so a run killed mid-flight stays recoverable.
describe("AgentManager — session file retention", () => {
  let manager: AgentManager;
  let root: string;

  afterEach(() => {
    manager?.dispose();
    registerAgents(new Map());
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** Real SessionManager, with a message already written so the file exists. */
  function sessionWithFile(): { session: any; file: string } {
    const sessionManager = SessionManager.create(root, join(root, "sessions"));
    sessionManager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "hi" }],
      timestamp: Date.now(),
    });
    return {
      session: { ...mockSession(), sessionManager },
      file: sessionManager.getSessionFile()!,
    };
  }

  /** Register a keeper agent — persist_session: true. */
  function registerKeeper() {
    registerAgents(
      new Map([
        [
          "keeper",
          {
            name: "keeper",
            description: "keeps its session file",
            builtinToolNames: ["read"],
            extensions: false,
            skills: false,
            systemPrompt: "",
            promptMode: "replace",
            persistSession: true,
          } as AgentConfig,
        ],
      ]),
    );
  }

  /** Spawn a run that stays pending until the returned resolver is called. */
  function spawnPending(type: string, session: any): { id: string; resolve: (v: unknown) => void } {
    let resolve!: (v: unknown) => void;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return new Promise((r) => { resolve = r; });
    });
    const id = manager.spawn(mockPi, mockCtx, type, "p", { description: "d" });
    return { id, resolve: (v) => resolve(v) };
  }

  const done = (session: any) => ({ responseText: "done", session, aborted: false, steered: false });

  it("writes the file while the agent runs and keeps it until the record is removed", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    manager = new AgentManager();
    const { session, file } = sessionWithFile();
    const { id, resolve } = spawnPending("general-purpose", session);

    expect(manager.getRecord(id)!.status).toBe("running");
    expect(existsSync(file)).toBe(true); // on disk mid-run

    resolve(done(session));
    await manager.getRecord(id)!.promise;
    // The completed record can still be resumed, so the file outlives the run.
    expect(existsSync(file)).toBe(true);
  });

  it("the settled record reports the context figure read at settle, after the child is torn down", async () => {
    manager = new AgentManager();
    let disposed = false;
    const session = {
      ...mockSession(),
      dispose: vi.fn(() => {
        disposed = true;
      }),
      getSessionStats: () => {
        if (disposed) throw new Error("disposed");
        return { contextUsage: { percent: 42 } };
      },
    };
    const { id, resolve } = spawnPending("general-purpose", session);
    resolve(done(session));
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(disposed).toBe(true);
    expect(record.session).toBeUndefined();
    expect(getSessionContextPercent(record.sessionSnapshot)).toBe(42);
  });

  it("refuses a restore called from the completion callback, before the teardown starts", async () => {
    let probe: Promise<AgentSession | undefined> | undefined;
    manager = new AgentManager((record) => {
      probe = manager.restoreSession(record.id);
    });
    const session = mockSession();
    const { id, resolve } = spawnPending("general-purpose", session);
    resolve(done(session));
    await manager.getRecord(id)!.promise;
    expect(await probe).toBeUndefined();
  });

  it("a child event after the teardown does not reach the settled record's usage", async () => {
    manager = new AgentManager();
    const listeners = new Set<(event: unknown) => void>();
    const emit = (event: unknown) => {
      for (const listener of [...listeners]) listener(event);
    };
    const assistantUsage = (output: number) => ({
      type: "message_end",
      message: { role: "assistant", usage: { input: 1, output, cacheWrite: 0, cacheRead: 0 } },
    });
    const session = {
      ...mockSession(),
      messages: [],
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      // pi persists the message after our listener runs, so the read that follows the message_end
      // accounts what the file already holds; moving the totals first models the same effect.
      prompt: async () => {
        Object.assign(session.stats, { input: 1, output: 3 });
        emit(assistantUsage(3));
      },
      abort: async () => {},
    };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      await attachSessionLifecycle(session).prompt("p", { hooks: opts });
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d" });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.lifetimeUsage.output).toBe(3);

    emit(assistantUsage(7)); // a late event from the torn-down session
    expect(record.lifetimeUsage.output).toBe(3);
  });

  it("deletes the file when clearCompleted() removes a default agent's record", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    manager = newRetentionManager();
    const { session, file } = sessionWithFile();
    const { id, resolve } = spawnPending("general-purpose", session);
    resolve(done(session));
    await manager.getRecord(id)!.promise;

    manager.clearCompleted();

    expect(manager.getRecord(id)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it("keeps the file when clearCompleted() removes a persist_session record", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    registerKeeper();
    manager = new AgentManager();
    const { session, file } = sessionWithFile();
    const { id, resolve } = spawnPending("keeper", session);
    resolve(done(session));
    await manager.getRecord(id)!.promise;

    manager.clearCompleted();

    expect(manager.getRecord(id)).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });

  /** A manager that can journal a removal: its accounted writer is the root's, as in production. */
  function newRetentionManager(): AgentManager {
    const m = new AgentManager();
    m.setAccountedWriter({ appendEntry: () => {} });
    return m;
  }

  it("evicts the default agent's file after the 60-minute grace window", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    vi.useFakeTimers();
    try {
      manager = newRetentionManager();
      const { session, file } = sessionWithFile();
      const { id, resolve } = spawnPending("general-purpose", session);
      resolve(done(session));
      const finished = manager.getRecord(id)!.promise;
      await vi.advanceTimersByTimeAsync(2_000);
      await finished;
      expect(existsSync(file)).toBe(true);
      // The completion nudge (index.ts) marks it delivered; this manager has no completion surface.
      manager.getRecord(id)!.resultDelivered = true;

      vi.advanceTimersByTime(61 * 60_000);

      expect(manager.getRecord(id)).toBeUndefined();
      expect(existsSync(file)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts after evictAfterMinutes: 1 and deletes the file", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    vi.useFakeTimers();
    try {
      manager = newRetentionManager();
      manager.setEvictAfterMinutes(1);
      const { session, file } = sessionWithFile();
      const { id, resolve } = spawnPending("general-purpose", session);
      resolve(done(session));
      const finished = manager.getRecord(id)!.promise;
      await vi.advanceTimersByTimeAsync(2_000);
      await finished;
      manager.getRecord(id)!.resultDelivered = true;

      vi.advanceTimersByTime(3 * 60_000);

      expect(manager.getRecord(id)).toBeUndefined();
      expect(existsSync(file)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an undelivered record past the grace window, listed as background work, and evicts it once delivered", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    vi.useFakeTimers();
    try {
      manager = new AgentManager();
      const { session } = sessionWithFile();
      const { id, resolve } = spawnPending("general-purpose", session);
      resolve(done(session));
      const finished = manager.getRecord(id)!.promise;
      await vi.advanceTimersByTimeAsync(2_000);
      await finished;

      vi.advanceTimersByTime(61 * 60_000);
      expect(manager.getRecord(id)).toBeDefined();

      manager.getRecord(id)!.resultDelivered = true;
      vi.advanceTimersByTime(60_000);
      expect(manager.getRecord(id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a stopped-but-unwinding record alone in both removal paths", async () => {
    // A stopped run whose promise has not unwound is still appending to its
    // session: evicting it would dispose a live session and unlink the file the
    // crash-recovery case exists for.
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    vi.useFakeTimers();
    try {
      manager = new AgentManager();
      const { session, file } = sessionWithFile();
      const dispose = vi.fn();
      session.dispose = dispose;
      const { id } = spawnPending("general-purpose", session); // never resolves
      const record = manager.getRecord(id)!;
      record.status = "stopped";
      record.completedAt = Date.now() - 11 * 60_000;

      manager.clearCompleted();
      vi.advanceTimersByTime(11 * 60_000);

      expect(manager.getRecord(id)).toBeDefined();
      expect(dispose).not.toHaveBeenCalled();
      expect(existsSync(file)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() keeps an in-flight run's file and deletes a settled one's", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    registerKeeper();
    manager = newRetentionManager();
    const inflight = sessionWithFile();
    const settled = sessionWithFile();
    const kept = sessionWithFile();
    // In flight — the crash-recovery case dispose() must not undo.
    spawnPending("general-purpose", inflight.session);
    // Also in flight, but with persist_session: kept for a second reason.
    spawnPending("keeper", kept.session);
    // Settled inside the 10-minute grace window, so the record is still in the
    // map and this is the only place its file would ever be deleted: the next
    // process's manager starts empty.
    const finished = spawnPending("general-purpose", settled.session);
    finished.resolve(done(settled.session));
    await manager.getRecord(finished.id)!.promise;
    expect(existsSync(settled.file)).toBe(true);

    manager.dispose();

    expect(manager.listAgents()).toEqual([]);
    expect(existsSync(inflight.file)).toBe(true);
    expect(existsSync(kept.file)).toBe(true);
    expect(existsSync(settled.file)).toBe(false);
  });

  it("a resumed run keeps the same session file and the same retention decision", async () => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-retention-"));
    manager = newRetentionManager();
    const { session, file } = sessionWithFile();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return done(session) as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d" });
    const record = manager.getRecord(id)!;
    await record.promise;

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockResolvedValue({ text: "again" });
    await reopen(manager, id, { ...mockSession(), sessionManager: SessionManager.open(file) });
    await manager.resume(id, "more")!.promise;

    // The resume reused the record, so it is still the file the first run wrote. The live
    // session is gone after settle (M7): the record keeps the file it was bound to.
    expect(record.sessionFile).toBe(file);
    manager.clearCompleted();
    expect(existsSync(file)).toBe(false); // still a default agent: disposed on removal
  });
});

// #264 — a pick made on a settled child from its view is appended to the child's own session
// as pi's own `model_change` / `thinking_level_change` entry (`core/agent-session.js:2149-2166`,
// `2249-2262`), and a reopened session restores it (`core/sdk.js:91-101`, `121-127`).
describe("AgentManager — settled selection (#264)", () => {
  let manager: AgentManager;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-settled-selection-"));
    manager = new AgentManager();
  });

  afterEach(() => {
    manager?.dispose();
    rmSync(root, { recursive: true, force: true });
    vi.mocked(runAgent).mockReset();
  });

  /** A settled record whose child wrote a real session file, with one user message in it. */
  async function settledChild(): Promise<{ id: string; file: string; entries: () => SessionEntry[] }> {
    const sessionManager = SessionManager.create(root, join(root, "sessions"));
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const session = { ...mockSession(), sessionManager };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d" });
    await manager.getRecord(id)!.promise;
    return {
      id,
      file: sessionManager.getSessionFile()!,
      entries: () => SessionManager.open(sessionManager.getSessionFile()!).getEntries(),
    };
  }

  const modelA = { provider: "acme", id: "m1", name: "m1" } as any;
  const modelB = { provider: "acme", id: "m2", name: "m2" } as any;

  it("appends model_change and thinking_level_change to the child's session file", async () => {
    const { id, file } = await settledChild();

    expect(manager.recordSettledSelection(id, { model: modelB, thinkingLevel: "high" })).toBe(true);

    // What a reopen reads: the selection a session reports, as after /model on an idle main session.
    const context = SessionManager.open(file).buildSessionContext();
    expect(context.model).toEqual({ provider: "acme", modelId: "m2" });
    expect(context.thinkingLevel).toBe("high");
  });

  // F3: pi restores through getBranchSelection, where a virtual model_change outranks a later
  // physical response — so a model equal to the last assistant's still gets its own entry.
  it("appends model_change even when it names the model of the last assistant message", async () => {
    const { id, file } = await settledChild();
    const before = SessionManager.open(file).getEntries().filter((entry) => entry.type === "model_change").length;

    expect(manager.recordSettledSelection(id, { model: modelA })).toBe(true);

    const after = SessionManager.open(file).getEntries().filter((entry) => entry.type === "model_change");
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ provider: "acme", modelId: "m1" });
  });

  // Negative control for the level gate: pi appends only when the level changes
  // (core/agent-session.js:2249-2262), so an equal last entry writes nothing.
  it("appends no thinking_level_change for the level the branch already holds", async () => {
    const { id, file } = await settledChild();
    SessionManager.open(file).appendThinkingLevelChange("high");
    const before = SessionManager.open(file).getEntries().length;

    expect(manager.recordSettledSelection(id, { thinkingLevel: "high" })).toBe(true);

    expect(SessionManager.open(file).getEntries()).toHaveLength(before);
  });

  it("appends a level of off when the branch holds no thinking_level_change", async () => {
    const { id, file } = await settledChild();

    expect(manager.recordSettledSelection(id, { thinkingLevel: "off" })).toBe(true);

    expect(SessionManager.open(file).buildSessionContext().thinkingLevel).toBe("off");
  });

  it("appends into an in-memory child's captured entries", async () => {
    const sessionManager = SessionManager.inMemory(root);
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const session = { ...mockSession(), sessionManager };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d" });
    await manager.getRecord(id)!.promise;
    const record = manager.getRecord(id)!;
    expect(record.memoryEntries).toBeDefined();

    expect(manager.recordSettledSelection(id, { model: modelB, thinkingLevel: "low" })).toBe(true);

    // The passed array is the manager's storage: the append lands in record.memoryEntries itself.
    expect(record.memoryEntries?.at(-2)).toMatchObject({ type: "model_change", modelId: "m2" });
    expect(record.memoryEntries?.at(-1)).toMatchObject({ type: "thinking_level_change", thinkingLevel: "low" });
  });

  // F1: an in-memory child's entries were captured before its teardown, so a live caller's
  // selection that lands during the teardown still reaches the entries the next resume restores.
  // The file-backed arm stays refused (the next test): pi already appended the switch to its file.
  it("appends into an in-memory child's captured entries while it tears down", async () => {
    const sessionManager = SessionManager.inMemory(root);
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const session = { ...mockSession(), sessionManager };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d" });
    await manager.getRecord(id)!.promise;
    const record = manager.getRecord(id)!;
    expect(record.memoryEntries).toBeDefined();
    record.transition = "teardown";

    expect(manager.recordSettledSelection(id, { model: modelB })).toBe(true);

    expect(record.memoryEntries?.at(-1)).toMatchObject({ type: "model_change", provider: "acme", modelId: "m2" });
  });

  // Negative controls: each arm refuses, and the file is left byte-identical.
  it("refuses while the record holds a live session", async () => {
    const { id, file } = await settledChild();
    const record = manager.getRecord(id)!;
    record.session = mockSession();
    const before = SessionManager.open(file).getEntries().length;

    expect(manager.recordSettledSelection(id, { model: modelB, thinkingLevel: "high" })).toBe(false);
    expect(SessionManager.open(file).getEntries()).toHaveLength(before);
  });

  it("refuses while the record tears its session down", async () => {
    const { id, file } = await settledChild();
    manager.getRecord(id)!.transition = "teardown";
    const before = SessionManager.open(file).getEntries().length;

    expect(manager.recordSettledSelection(id, { model: modelB })).toBe(false);
    expect(SessionManager.open(file).getEntries()).toHaveLength(before);
  });

  it("refuses while a reopen of the record is in flight", async () => {
    const { id, file } = await settledChild();
    let finish!: (session: unknown) => void;
    vi.mocked(createChildSession).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as Promise<AgentSession>);
    const reopening = manager.restoreSession(id);
    const before = SessionManager.open(file).getEntries().length;

    expect(manager.recordSettledSelection(id, { model: modelB })).toBe(false);
    expect(SessionManager.open(file).getEntries()).toHaveLength(before);

    finish(mockSession());
    await reopening;
  });

  it("returns true with nothing written when the child's file is gone", async () => {
    const { id, file } = await settledChild();
    rmSync(file, { force: true });

    expect(manager.recordSettledSelection(id, { model: modelB, thinkingLevel: "high" })).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("settles naming the model the child switched to without its view", async () => {
    const session = { ...mockSession(), model: modelB, thinkingLevel: "high" };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", {
      description: "d",
      invocation: { modelId: "acme/m1", requestedThinking: "low" },
    });
    await manager.getRecord(id)!.promise;

    // The settle tail adopts the session's last selection: no child view saw the rotation.
    expect(manager.getRecord(id)!.invocation).toMatchObject({ modelId: "acme/m2", thinking: "high", requestedThinking: "low" });
  });

  // Negative control: an unchanged session keeps the spawn request's level untouched.
  it("settles an unchanged session with the request it was spawned with", async () => {
    const session = { ...mockSession(), model: modelA, thinkingLevel: "low" };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", {
      description: "d",
      invocation: { modelId: "acme/m1", requestedThinking: "low" },
    });
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.invocation).toMatchObject({ modelId: "acme/m1", thinking: "low", requestedThinking: "low" });
  });

  it("hands pi's restore warning to its owner and to the delivery that read it", async () => {
    const { id } = await settledChild();
    const onModelFallback = vi.fn();
    manager.onModelFallback = onModelFallback;
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, _sessionManager, opts) => {
      opts?.onModelFallback?.("Could not restore model acme/m1. Using acme/m2");
      return mockSession();
    });

    await manager.restoreSession(id);

    expect(onModelFallback).toHaveBeenCalledWith(manager.getRecord(id), "Could not restore model acme/m1. Using acme/m2");
    // Reading it consumes it: the SendMessage that triggered the reopen reports it once.
    expect(manager.modelFallbackOf(id)).toBe("Could not restore model acme/m1. Using acme/m2");
    expect(manager.modelFallbackOf(id)).toBeUndefined();
  });

  // F4: two deliveries share one reopen. The second re-enters `deliver` after the first
  // resumed; a clear at deliver entry would wipe the warning before the first caller reads it.
  it("keeps the warning of a shared reopen when a second delivery re-enters", async () => {
    const { id } = await settledChild();
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" } as never);
    const session = { ...mockSession(), prompt: vi.fn(async () => {}) };
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, _sessionManager, opts) => {
      opts?.onModelFallback?.("Could not restore model acme/m1. Using acme/m2");
      return session;
    });

    const outcomes = await Promise.all([manager.deliver(id, "one"), manager.deliver(id, "two")]);

    expect(outcomes).toEqual(["resumed", "delivered"]);
    expect(manager.modelFallbackOf(id)).toBe("Could not restore model acme/m1. Using acme/m2");
  });

  // Negative control: a reopen that restored its model records nothing.
  it("records no fallback for a clean reopen", async () => {
    const { id } = await settledChild();
    const onModelFallback = vi.fn();
    manager.onModelFallback = onModelFallback;
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect(onModelFallback).not.toHaveBeenCalled();
    expect(manager.modelFallbackOf(id)).toBeUndefined();
  });
});

// #310 — a child session records its own role once, in a `subagents:role` custom entry, so an
// extension can tell a subagent from a top-level session without inferring it from its host.
describe("AgentManager — session role entry (#310)", () => {
  let manager: AgentManager;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-role-entry-"));
    manager = new AgentManager();
  });

  afterEach(() => {
    manager?.dispose();
    rmSync(root, { recursive: true, force: true });
    vi.mocked(runAgent).mockReset();
    vi.mocked(createChildSession).mockReset();
  });

  /** The `subagents:role` entries a session file holds. */
  const roleEntriesOf = (file: string) =>
    SessionManager.open(file).getEntries().filter((entry) => entry.type === "custom" && entry.customType === "subagents:role");

  /** A settled record whose child wrote a real session file with one user message in it. */
  async function settledChild(options: { name?: string; parentAgentId?: string; depth?: number } = {}) {
    const sessionManager = SessionManager.create(root, join(root, "sessions"));
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const session = { ...mockSession(), sessionManager };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d", ...options });
    await manager.getRecord(id)!.promise;
    return { id, file: sessionManager.getSessionFile()! };
  }

  it("writes one entry naming the record when a resume reopens its file", async () => {
    const { id, file } = await settledChild({ name: "probe" });
    expect(roleEntriesOf(file)).toHaveLength(0);
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect(roleEntriesOf(file)).toHaveLength(1);
    expect((roleEntriesOf(file)[0] as { data: unknown }).data).toEqual({
      v: 1,
      role: "subagent",
      id,
      name: "probe",
      type: "general-purpose",
      depth: 1,
    });
  });

  it("records a nested child's own depth and its spawning agent", async () => {
    const { id, file } = await settledChild({ parentAgentId: "parent-1", depth: 2 });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect((roleEntriesOf(file)[0] as { data: unknown }).data).toEqual({
      v: 1,
      role: "subagent",
      id,
      type: "general-purpose",
      depth: 2,
      parentAgentId: "parent-1",
    });
  });

  it("omits a depth nobody knows, keeping the spawner a recovered nested record still names", async () => {
    const { id, file } = await settledChild({ parentAgentId: "parent-1", depth: 2 });
    // A ledger entry written before the field: nested, and its depth was never recorded.
    manager.getRecord(id)!.depth = undefined;
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect((roleEntriesOf(file)[0] as { data: unknown }).data).toEqual({
      v: 1,
      role: "subagent",
      id,
      type: "general-purpose",
      parentAgentId: "parent-1",
    });
  });

  it("records a top-level record recovered without a depth as depth 1", async () => {
    const { id, file } = await settledChild();
    manager.getRecord(id)!.depth = undefined;
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect((roleEntriesOf(file)[0] as { data: unknown }).data).toMatchObject({ id, depth: 1 });
    expect(Object.keys((roleEntriesOf(file)[0] as { data: object }).data)).not.toContain("parentAgentId");
  });

  it("adds nothing on a second reopen, so a resumed child keeps the one it has", async () => {
    const { id, file } = await settledChild({ name: "probe" });
    vi.mocked(createChildSession).mockResolvedValue(mockSession());
    await manager.restoreSession(id);
    // A second resume of the same settled record: the manager has no live session to hand back.
    manager.getRecord(id)!.session = undefined;

    await manager.restoreSession(id);

    expect(roleEntriesOf(file)).toHaveLength(1);
  });

  it("appends once for two concurrent reopens of one record", async () => {
    const { id, file } = await settledChild();
    vi.mocked(createChildSession).mockResolvedValue(mockSession());

    await Promise.all([manager.restoreSession(id), manager.restoreSession(id)]);

    expect(roleEntriesOf(file)).toHaveLength(1);
  });

  it("keeps a file that already holds the entry at one", async () => {
    const { id, file } = await settledChild();
    SessionManager.open(file).appendCustomEntry("subagents:role", { v: 1, role: "subagent", id, type: "general-purpose", depth: 1 });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());

    await manager.restoreSession(id);

    expect(roleEntriesOf(file)).toHaveLength(1);
  });

  it("keeps an in-memory child's entry through the reopen, without a second copy", async () => {
    const sessionManager = SessionManager.inMemory(root);
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
    const session = { ...mockSession(), sessionManager };
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "d", name: "probe" });
    await manager.getRecord(id)!.promise;
    const record = manager.getRecord(id)!;
    vi.mocked(createChildSession).mockResolvedValue(mockSession());

    await manager.restoreSession(id);

    // The captured array is the manager's storage, so the entry lands in it and survives the next reopen.
    expect(record.memoryEntries?.filter((entry) => entry.type === "custom" && entry.customType === "subagents:role")).toHaveLength(1);
    record.session = undefined;

    await manager.restoreSession(id);

    expect(record.memoryEntries?.filter((entry) => entry.type === "custom" && entry.customType === "subagents:role")).toHaveLength(1);
  });
});

// Nested delegation lifecycle: a nested child is reachable only through the
// agent that spawned it (its owning parent's scoped tools), so one that outlives
// its parent burns tokens nobody can see or stop. And it must not take a
// maxConcurrent slot: its parent already holds one, so queueing it behind that
// parent would deadlock a parent waiting on its own child.
describe("AgentManager — nested children", () => {
  let manager: AgentManager;
  afterEach(() => {
    manager?.dispose();
    vi.mocked(runAgent).mockReset();
  });

  /** A run that never settles until its signal aborts, like a live child. */
  const hangingRun = () =>
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never,
    );

  it("stops a parent's children when the parent settles", async () => {
    manager = new AgentManager();
    resolvedRun();

    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    hangingRun();
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "c", {
      description: "child",
      parentAgentId: parent,
      depth: 2,
    });
    expect(manager.getRecord(child)!.status).toBe("running");

    await manager.getRecord(parent)!.promise;

    expect(manager.getRecord(child)!.status).toBe("stopped");
  });

  it("does not leak a concurrency slot when a nested child is resumed", async () => {
    // A nested child is a pool member like any run. Its resume takes no slot
    // synchronously and counts from its first provider request; the run that
    // settles must release what it took, or an unmatched increment queues every
    // later spawn forever.
    manager = new AgentManager(undefined, 1);
    resolvedRun();
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "c", {
      description: "nested child",
      parentAgentId: "parent-1",
      depth: 1,
    });
    await manager.getRecord(child)!.promise;

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockResolvedValue({ text: "again" });
    await reopen(manager, child);
    await manager.resume(child, "more")!.promise;

    expect(manager.runningCount()).toBe(0);
  });

  it("stops children spawned during a resumed turn when that turn settles", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    await manager.getRecord(id)!.promise;

    // The resumed turn spawns a child, then settles.
    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockImplementation(async () => {
      hangingRun();
      manager.spawn(mockPi, mockCtx, "general-purpose", "c", {
        description: "child of resumed turn",
        parentAgentId: id,
        depth: 2,
      });
      return { text: "resumed" };
    });

    await reopen(manager, id);
    const resumed = manager.resume(id, "more")!;
    await resumed.promise;

    const children = manager.listAgents().filter((r) => r.parentAgentId === id);
    expect(children).toHaveLength(1);
    expect(children[0].status).toBe("stopped");
  });

  it("stops grandchildren transitively, each through its own settle tail", async () => {
    manager = new AgentManager();
    resolvedRun();
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    hangingRun();
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "c", {
      description: "child",
      parentAgentId: parent,
      depth: 2,
    });
    const grandchild = manager.spawn(mockPi, mockCtx, "general-purpose", "g", {
      description: "grandchild",
      parentAgentId: child,
      depth: 3,
    });

    await manager.getRecord(parent)!.promise;
    // The child's own settle tail runs asynchronously after its abort; give the
    // rejection chain a turn to land before asserting on the grandchild.
    await manager.getRecord(child)!.promise?.catch(() => {});

    expect(manager.getRecord(child)!.status).toBe("stopped");
    expect(manager.getRecord(grandchild)!.status).toBe("stopped");
  });

  it("queues a nested child behind a full pool and returns at once", () => {
    manager = new AgentManager(undefined, 1);
    hangingRun();

    // The top-level spawn takes the only slot.
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    expect(manager.getRecord(parent)!.status).toBe("running");

    // The nested child is a pool member: it queues instead of running past maxConcurrent.
    // The spawn itself returns, so the parent's turn can end and release its slot.
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "c", {
      description: "child",
      parentAgentId: parent,
      depth: 2,
    });
    expect(manager.getRecord(child)!.status).toBe("queued");
    expect(manager.runningCount()).toBe(1);

    // A second top-level spawn queues behind it too, so the pool is not bypassed.
    const sibling = manager.spawn(mockPi, mockCtx, "general-purpose", "s", { description: "sibling" });
    expect(manager.getRecord(sibling)!.status).toBe("queued");
  });

  it("an owner-aborted child is never delivered, and the parent result names it", async () => {
    manager = new AgentManager();
    hangingRun();
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    const child = manager.spawn(mockPi, mockCtx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
    const deliver = vi.spyOn(manager, "deliver");
    // Only a deliberate stop kills the subtree; any other end pauses it (see nested-pause.test.ts).
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;
    await manager.getRecord(child)!.promise?.catch(() => {});
    manager.deliverNested(manager.getRecord(child)!, "stopped result");
    expect(manager.getRecord(child)!.ownerAborted).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(manager.getRecord(parent)!.result).toContain("stopped with parent: " + child));
  });

  it("a result for a settled nested parent resumes it once; the resumed finish is its one notification", async () => {
    const onComplete = vi.fn();
    manager = new AgentManager(onComplete);
    resolvedRun();
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent" });
    await manager.getRecord(parent)!.promise;
    expect(onComplete).toHaveBeenCalledTimes(1);
    vi.mocked(resumeAgent).mockClear().mockResolvedValue({ text: "resumed" });
    vi.mocked(createChildSession).mockResolvedValueOnce(mockSession());
    const late = { id: "late", parentAgentId: parent, status: "completed", resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(late, "late result");
    await vi.waitFor(() => expect(late.resultDelivered).toBe(true));
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "late result", expect.anything());
  });

  it("a resumed settled parent folds its turns' usage into its ancestors, as a live nested run's does", async () => {
    manager = new AgentManager();
    hangingRun();
    const grand = manager.spawn(mockPi, mockCtx, "general-purpose", "g", { description: "grand" });
    resolvedRun();
    const parent = manager.spawn(mockPi, mockCtx, "general-purpose", "p", { description: "parent", parentAgentId: grand, depth: 2 });
    await manager.getRecord(parent)!.promise;
    // The resumed parent's reopen binds a session whose totals already hold its turns; the
    // manager's read folds their growth into every ancestor, as a live nested run's does.
    const resumed = mockSession({ input: 70, output: 30, cacheWrite: 5 });
    vi.mocked(resumeAgent).mockClear().mockImplementation(async (_session, _prompt, opts) => {
      opts?.onUsage?.();
      return { text: "resumed" };
    });
    vi.mocked(createChildSession).mockResolvedValueOnce(resumed);
    const late = { id: "late", parentAgentId: parent, status: "completed", resultDelivered: false } as unknown as AgentRecord;
    manager.deliverNested(late, "late result");
    await vi.waitFor(() => expect(late.resultDelivered).toBe(true));
    // The grandparent never bound a session here, so its lifetime is the fold alone: the three token
    // fields it accumulates, with no seeded cacheRead/cost keys of its own.
    expect(manager.getRecord(grand)!.lifetimeUsage).toMatchObject({ input: 70, output: 30, cacheWrite: 5 });
    // The parent's own record holds its own spend, not the fold it pushed upward.
    expect(manager.getRecord(parent)!.lifetimeUsage).toEqual(lifetime(70, 30, 5));
  });
});

// A relative `session_dir` resolves from a branch's pre-worktree cwd: the
// worktree is deleted at cleanup, so a file rooted inside it dies with it even
// under `persist_session: true`. The base is branch metadata on the record,
// inherited from the parent record at any depth — never a caller option (#87).
describe("AgentManager — root cwd of a branch (#87)", () => {
  let manager: AgentManager;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-rootcwd-"));
  });
  afterEach(() => {
    manager?.dispose();
    vi.mocked(runAgent).mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  /** The nested runtime the spawn being asserted on was handed. */
  const nestedRuntimeOfLastRun = () => vi.mocked(runAgent).mock.lastCall![3].nestedRuntime!;
  /** A nested spawn's context: the child session's OWN cwd, read at spawn for the snapshot. */
  const childCtx = (cwd: string) => ({
    cwd,
    sessionManager: {
      getSessionId: () => "child-session",
      getSessionFile: () => undefined,
      getSessionDir: () => "/sessions",
      getBranch: () => [],
    },
    getSystemPrompt: () => "child prompt",
    isProjectTrusted: () => true,
    modelRegistry: { find: () => undefined, getAvailable: () => [] },
    ui: { theme: undefined },
  }) as unknown as ExtensionContext;

  it("seeds a top-level worktree spawn from the spawning session's cwd, never the copy", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockReturnValueOnce({
      path: join(root, "wt"), branch: "pi-agent-x", baseSha: "abc", commonDir: join(root, ".git"),
    });
    resolvedRun();
    manager = new AgentManager();

    const id = manager.spawn(mockPi, childCtx(root), "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    });
    await manager.getRecord(id)!.promise;

    expect(nestedRuntimeOfLastRun().rootCwd).toBe(root);
  });

  it("seeds a cwd spawn from the spawning session's cwd: its agent file's session_dir resolves where the call was made (#360)", async () => {
    resolvedRun();
    manager = new AgentManager();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test", cwd: root });
    await manager.getRecord(id)!.promise;

    expect(nestedRuntimeOfLastRun().rootCwd).toBe(mockCtx.cwd);
  });

  it("inherits the root through a worktree child, at any depth", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockReturnValue({
      path: join(root, "wt"), branch: "pi-agent-x", baseSha: "abc", commonDir: join(root, ".git"),
    });
    resolvedRun();
    manager = new AgentManager();

    const a = manager.spawn(mockPi, childCtx(root), "general-purpose", "a", {
      description: "a", isolation: "worktree",
    });
    await manager.getRecord(a)!.promise;
    expect(nestedRuntimeOfLastRun().rootCwd).toBe(root);

    // B runs in A's worktree and C in B's, as real nested spawns do. C sits at
    // depth 3 — past the product's default cap of 2, which the manager never
    // enforces at spawn; the run side is what caps nesting.
    const b = manager.spawn(mockPi, childCtx(join(root, "wt")), "general-purpose", "b", {
      description: "b", parentAgentId: a, depth: 2, maxSubagentDepth: 3,
    });
    await manager.getRecord(b)!.promise;
    expect(nestedRuntimeOfLastRun().rootCwd).toBe(root);

    const c = manager.spawn(mockPi, childCtx(join(root, "wt", "nested")), "general-purpose", "c", {
      description: "c", parentAgentId: b, depth: 3, maxSubagentDepth: 3,
    });
    await manager.getRecord(c)!.promise;
    expect(nestedRuntimeOfLastRun().rootCwd).toBe(root);
  });

  it("seeds from the spawning session's cwd when no other base exists", async () => {
    resolvedRun();
    manager = new AgentManager();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    expect(nestedRuntimeOfLastRun().rootCwd).toBe(mockCtx.cwd);
  });

  it("falls back to its own base when the parent record is gone", async () => {
    resolvedRun();
    manager = new AgentManager();

    const id = manager.spawn(mockPi, childCtx(root), "general-purpose", "test", {
      description: "test", parentAgentId: "missing", depth: 2,
    });
    await manager.getRecord(id)!.promise;

    expect(nestedRuntimeOfLastRun().rootCwd).toBe(root);
  });
});

describe("AgentManager — dispose() prunes worktrees only when asked (F5a)", () => {
  it("a child's shutdown passes prune=false and leaves the worktrees alone", async () => {
    vi.mocked(pruneWorktrees).mockClear();
    const manager = new AgentManager();
    await manager.dispose(false);
    expect(pruneWorktrees).not.toHaveBeenCalled();
    await manager.dispose(true);
    expect(pruneWorktrees).toHaveBeenCalledWith(process.cwd());
  });
});

describe("AgentManager — PR119 r1 findings", () => {
  let manager: AgentManager;
  afterEach(() => {
    manager?.dispose();
    vi.useRealTimers();
  });
  const nestedChild = (parentId: string, id = "c1") => ({ id, parentAgentId: parentId, resultDelivered: false, status: "completed" }) as unknown as AgentRecord;
  const parentWithSession = async () => {
    manager = new AgentManager();
    const session = liveSession();
    const id = spawnHosted(manager, session);
    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBe(session));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return { id, session };
  };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };

  it("a soft-limit settle names a batch sent but never observed in the parent's result", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    manager.getRecord(id)!.turnBudget = { turns: 1, softLimitReached: true };
    settleRun(manager, id);
    await flush();
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(manager.getRecord(id)?.settled).toBe(true);
    expect(internals(manager).nestedInFlight.has(child)).toBe(false);
    expect(manager.getRecord(id)?.result ?? "").toContain("c1");
  });

  it("a stop names a debounced child result in the parent's result", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    manager.abort(id);
    settleRun(manager, id);
    await flush();
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(manager.getRecord(id)?.settled).toBe(true);
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
    expect(manager.getRecord(id)?.result ?? "").toContain("c1");
    expect(child.resultDelivered).toBe(false);
  });

  it("a rejected batch send does not leave its children reading as reached by the parent", async () => {
    const { id, session } = await parentWithSession();
    const child = nestedChild(id);
    session.sendCustomMessage.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    manager.deliverNested(child, "child result");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    await flush();
    expect(internals(manager).nestedInFlight.has(child)).toBe(false);
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(2);
    expect(session.sendCustomMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: "child result" }), expect.anything());
    expect(internals(manager).nestedInFlight.has(child)).toBe(true);
  });

  it("a wake's observation does not make the listener after it miss the message_start", async () => {
    const { id, session } = await parentWithSession();
    const before = session.listenerCount();
    manager.deliverNested(nestedChild(id), "child result");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    const seen: string[] = [];
    session.subscribe((event) => seen.push((event as { type: string }).type));
    observeLastCustom(session);
    await flush();
    expect(seen).toEqual(["message_start"]);
    expect(session.listenerCount()).toBe(before + 1);
  });

  it("a nested result the settled parent refuses is logged and stays pullable", async () => {
    const { id } = await parentWithSession();
    manager.getRecord(id)!.session = undefined;
    const deliver = vi.spyOn(manager, "deliver").mockResolvedValueOnce(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    await flush();
    expect(deliver).toHaveBeenCalledWith(id, "child result");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("refused nested result(s) c1"));
    expect(child.resultDelivered).toBe(false);
    expect(internals(manager).nestedInFlight.has(child)).toBe(false);
    deliver.mockRestore();
    warn.mockRestore();
  });

  it("a batch sent but not yet observed is handed over on reload", async () => {
    const { id } = await parentWithSession();
    const child = nestedChild(id);
    manager.deliverNested(child, "child result");
    vi.advanceTimersByTime(NUDGE_HOLD_MS);
    expect(manager.takeNestedPending().map((entry) => entry.id)).toContain("c1");
  });

  it("a held batch the session accepted but never announced keeps the parent's nested results here", async () => {
    const { id, session } = await parentWithSession();
    const record = manager.getRecord(id) as AgentRecord;
    const child = nestedChild(id);
    // The hand-over's view: a child whose nested wake this activation sent, and a held batch the session took without a
    // message_start. The batch is one accepted wake, so the child stays in flight here instead of coming back as a nudge
    // the new activation delivers a second time.
    internals(manager).nestedInFlight.add(child);
    record.held = [{ text: "a note", from: "main" }];
    settleRun(manager, id);
    await flush();
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(manager.takeNestedPending()).toEqual([]);
    expect(internals(manager).nestedInFlight.has(child)).toBe(true);
  });

  it("a mixed held batch keeps the accepted wake until its last message is announced", async () => {
    const { id, session } = await parentWithSession();
    const record = manager.getRecord(id) as AgentRecord;
    const child = nestedChild(id);
    // Two held messages, one announced while the other stays unobserved: the first announcement must not end the
    // batch's accepted-wake account, or a hand-over nudges this parent's in-flight child a second time.
    internals(manager).nestedInFlight.add(child);
    record.held = [{ text: "first", from: "main" }, { text: "second", from: "main" }];
    settleRun(manager, id);
    await flush();
    expect(session.sendCustomMessage).toHaveBeenCalledTimes(2);
    observeLastCustom(session);
    await flush();
    expect(manager.takeNestedPending()).toEqual([]);
    expect(internals(manager).nestedInFlight.has(child)).toBe(true);
    // The last announcement does end it: the child is now the hand-over's to nudge.
    observeLastCustom(session, 0);
    await flush();
    expect(manager.takeNestedPending().map((entry) => entry.id)).toEqual(["c1"]);
  });

  it("a nested send that keeps failing stops after NESTED_SEND_ATTEMPTS; the parent settles and its result names the child", async () => {
    const { id, session } = await parentWithSession();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = nestedChild(id);
    child.spawnerSessionId = manager.getRecord(id)!.sessionId;
    internals(manager).agents.set(child.id, child);
    const unregister = registerBackgroundWorkProvider({
      name: "pr119-r2-stall",
      listActiveWork: (context) => listSubagentWork({ listAgents: () => manager.listAgents() }, context),
    });
    setQuietMs(0);
    try {
      session.sendCustomMessage.mockImplementation(() => Promise.reject(new Error("boom")));
      manager.deliverNested(child, "child result");
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(NUDGE_HOLD_MS);
        await flush();
      }
      expect(session.sendCustomMessage.mock.calls.length).toBeLessThanOrEqual(3);
      expect(warn.mock.calls.filter(([msg]) => String(msg).includes("refused nested result(s) c1"))).toHaveLength(1);
      expect(child.resultDelivered).toBe(false);
      settleRun(manager, id);
      settleRun(manager, id);
      await flush();
      expect(manager.getRecord(id)?.settled).toBe(true);
      expect(manager.getRecord(id)?.result ?? "").toContain("c1");
    } finally {
      setQuietMs(20);
      unregister();
      warn.mockRestore();
    }
  });
});

describe("AgentManager — dialog answerability", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("forwards the root's dialog answerability to a spawn and to a reopen", async () => {
    resolvedRun();
    manager = new AgentManager();
    // A headless root never sets it: the default must be "nobody can answer".
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;
    expect(vi.mocked(runAgent).mock.lastCall?.[3]).toMatchObject({ dialogsAnswerable: false });

    await vi.waitFor(() => expect(manager.getRecord(id)?.session).toBeUndefined());

    manager.setDialogsAnswerable(true);
    const rootTheme = { name: "root" } as unknown as Theme;
    manager.uiTheme = () => rootTheme;
    await reopen(manager, id);
    // A resumed child is rebuilt outside any spawn's context: both the answerability and the live
    // root theme have to reach it, or its extensions see the fallback theme and park forever.
    expect(vi.mocked(createChildSession).mock.lastCall?.[2]).toMatchObject({
      dialogsAnswerable: true,
      uiTheme: rootTheme,
    });
  });
});

describe("AgentManager — a child's cache miss reaches the main session (#372)", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  const usageOf = (input: number, cacheRead: number, cacheWrite: number) => ({
    input, output: 10, cacheRead, cacheWrite, totalTokens: input + cacheRead + cacheWrite + 10,
    cost: { input: (input * 3) / 1e6, output: 0, cacheRead: (cacheRead * 0.3) / 1e6, cacheWrite: (cacheWrite * 3.75) / 1e6, total: 0 },
  });
  const assistant = (usage: ReturnType<typeof usageOf>, timestamp: number) =>
    ({ role: "assistant", content: [], provider: "anthropic", model: "claude-sonnet", usage, stopReason: "stop", timestamp }) as any;
  /** 50k prompt tokens on a warm cache, then a request that read none of them: pi's "Cache miss". */
  const warm = assistant(usageOf(200, 0, 50_000), 0);
  const missed = assistant(usageOf(300, 0, 50_200), 60_000);

  /** A child whose entries hold one warm turn, and whose listeners a test can drive as pi does. */
  const missSession = () => {
    const listeners: ((event: any) => void)[] = [];
    const base = mockSession();
    return {
      ...base,
      subscribe: (listener: (event: any) => void) => {
        listeners.push(listener);
        return () => {};
      },
      sessionManager: { ...base.sessionManager, getEntries: () => [{ type: "message", id: "m0", parentId: null, timestamp: new Date(0).toISOString(), message: warm }] },
      modelRuntime: { getModel: () => ({ cost: { cacheRead: 0.3 } }) },
      emit(event: unknown) {
        for (const listener of listeners) listener(event);
      },
    };
  };

  const sink = (enabled = true) => ({ enabled: vi.fn(() => enabled), show: vi.fn() });

  it("shows a live child's miss with the agent named, and nothing for a hit, a user message or a failed request", async () => {
    manager = new AgentManager(() => {});
    const notices = sink();
    manager.cacheMissNotices = notices;
    const child = missSession();
    let finish!: () => void;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      hostChild(opts, child);
      await new Promise<void>((resolve) => { finish = resolve; });
      return { responseText: "done", session: child, aborted: false, steered: false } as any;
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test", name: "reviewer" });
    await vi.waitFor(() => expect(finish).toBeDefined());

    child.emit({ type: "message_end", message: assistant(usageOf(300, 50_000, 0), 60_000) });
    child.emit({ type: "message_end", message: { role: "user", content: "x", timestamp: 1 } });
    // pi shows no miss for a request that was aborted or failed: its usage is not a completed turn's.
    child.emit({ type: "message_end", message: { ...missed, stopReason: "aborted" } });
    child.emit({ type: "message_end", message: { ...missed, stopReason: "error" } });
    expect(notices.show).not.toHaveBeenCalled();

    child.emit({ type: "message_end", message: missed });
    expect(notices.show).toHaveBeenCalledWith(manager.getRecord(id), "Cache miss in agent reviewer: 50k tokens re-billed (~$0.17)");
    finish();
    await manager.getRecord(id)!.promise;
  });

  it("shows a nested child's miss: it is spawned through the same manager as its parent", async () => {
    manager = new AgentManager(() => {});
    const notices = sink();
    manager.cacheMissNotices = notices;
    const grandchild = missSession();
    let nestedId: string | undefined;
    let finish!: () => void;
    let runs = 0;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      if (runs++ === 0 && opts.nestedRuntime) {
        // The parent's run spawns its child through the manager its nested tools are handed.
        hostChild(opts, mockSession());
        nestedId = opts.nestedRuntime.manager.spawn(mockPi, mockCtx, "general-purpose", "deeper", {
          description: "nested", name: "deep", depth: 2, parentAgentId: opts.nestedRuntime.parentAgentId,
        } as never);
        await new Promise<void>((resolve) => { finish = resolve; });
        return { responseText: "done", session: mockSession(), aborted: false, steered: false } as any;
      }
      hostChild(opts, grandchild);
      return new Promise(() => {});
    });

    manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "parent" });
    await vi.waitFor(() => expect(nestedId).toBeDefined());
    await vi.waitFor(() => expect(manager.getRecord(nestedId as string)?.session).toBe(grandchild));
    expect(manager.getRecord(nestedId as string)?.parentAgentId).toBeDefined();
    grandchild.emit({ type: "message_end", message: missed });
    expect(notices.show).toHaveBeenCalledWith(manager.getRecord(nestedId as string), "Cache miss in agent deep: 50k tokens re-billed (~$0.17)");
    finish();
  });

  it("checks nothing while the main session's notice is off", async () => {
    manager = new AgentManager(() => {});
    const notices = sink(false);
    manager.cacheMissNotices = notices;
    const child = missSession();
    resolvedRun(child);
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    child.emit({ type: "message_end", message: missed });
    expect(notices.enabled).toHaveBeenCalled();
    expect(notices.show).not.toHaveBeenCalled();
  });

  it("watches a reopened child as it watches a spawned one", async () => {
    manager = new AgentManager(() => {});
    const notices = sink();
    manager.cacheMissNotices = notices;
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    const reopened = missSession();
    await reopen(manager, id, reopened);
    reopened.emit({ type: "message_end", message: missed });
    expect(notices.show).toHaveBeenCalledTimes(1);
    expect(notices.show.mock.calls[0][1]).toMatch(/^Cache miss in agent \S+: 50k tokens re-billed/);
  });

  it("keeps a failing check inside the listener, so pi's walk over the others goes on", async () => {
    manager = new AgentManager(() => {});
    manager.cacheMissNotices = { enabled: () => { throw new Error("settings unreadable"); }, show: vi.fn() };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = missSession();
    resolvedRun(child);
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    expect(() => child.emit({ type: "message_end", message: missed })).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cache-miss check"));
    warn.mockRestore();
  });
});
