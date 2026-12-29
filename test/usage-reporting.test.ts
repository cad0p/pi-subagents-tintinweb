/**
 * usage-reporting.test.ts — subagent spend reaching the parent session, the per-message
 * `subagents:usage` ledger, and `subagents:disposed`.
 *
 * Subagents run in their own pi sessions, so none of what they spend shows up in the parent's own
 * accounting. Since #272 the way in is pi's `appendUsage`: a read of a child's totals feeds a
 * `kind: "subagent"` usage entry per account, booked together at most once a minute and once at the
 * run's settle (#335). The observable contract is therefore the sequence of `pi.appendUsage`
 * records: that a settled run's reads produce one entry per account, that a seed produces none, that
 * a delta with no account is marked as such, and that a nested child's spend is booked once rather
 * than once per ancestor record.
 *
 * Each test names what it would catch if the feature were stubbed out; a test that passes against
 * a no-op is worse than none.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, SessionEntry, UsageRecord } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { setQuietMs } from "../src/agent-manager.js";
import { attachSessionLifecycle, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { type AgentDto, type DrainingPool, HANDOVER_KEY, publishHandovers, ReloadHandover } from "../src/reload-handover.js";
import type { AgentRecord } from "../src/types.js";
import type { LifetimeUsage } from "../src/usage.js";
import { childCtx, MANAGER_KEY, makePi, makeRootAndChild, spawnCtx, textOf } from "./helpers/subagents-harness.js";

/** A session's cumulative totals, as `getSessionStats()` reports them. */
type FakeStats = { input: number; output: number; cacheWrite: number; cacheRead: number; cost: number };

/** A child session stand-in — only the members the manager touches. `stats` is what the
 *  manager reads: it starts at zero and a test accrues spend into it. `entries` is what
 *  `getEntries()` reports, so a test can make the live read see the same spend pi would
 *  have persisted (the #247 breakdown comes from those entries). */
function fakeSession(
  dispose: () => void = vi.fn(),
  stats: FakeStats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 },
  entries: SessionEntry[] = [],
): AgentSession & { stats: FakeStats; entries: SessionEntry[] } {
  // A wake is observed through pi's message_start, which is what lets a parent's lifecycle finish; a fake that
  // never emits it leaves a nested parent running forever.
  type SessionEvent = { type: string; message: { role: string; customType?: string; details?: unknown } };
  const subscribers = new Set<(event: SessionEvent) => void>();
  return {
    stats,
    entries,
    getSessionStats: () => ({
      tokens: { input: stats.input, output: stats.output, cacheRead: stats.cacheRead, cacheWrite: stats.cacheWrite, total: stats.input + stats.output + stats.cacheRead + stats.cacheWrite },
      cost: stats.cost,
    }),
    dispose,
    subscribe: (listener: (event: SessionEvent) => void) => {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    isStreaming: false,
    abort: vi.fn(),
    steer: vi.fn(),
    sendCustomMessage: vi.fn(async (message: { customType?: string; details?: unknown }) => {
      for (const listener of subscribers) {
        listener({ type: "message_start", message: { role: "custom", customType: message.customType, details: message.details } });
      }
    }),
    agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }),
    sessionManager: { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => entries },
  } as unknown as AgentSession & { stats: FakeStats; entries: SessionEntry[] };
}

/** Accrue spend into a session's totals, the way pi appends it to the file. */
function accrue(session: AgentSession & { stats: FakeStats }, usage: LifetimeUsage): void {
  session.stats.input += usage.input;
  session.stats.output += usage.output;
  session.stats.cacheWrite += usage.cacheWrite;
  session.stats.cacheRead += usage.cacheRead ?? 0;
  session.stats.cost += usage.cost ?? 0;
}

/** Accrue spend AND append the assistant message that produced it, on a named account. */
function accrueOn(session: AgentSession & { stats: FakeStats; entries: SessionEntry[] }, provider: string, model: string, usage: LifetimeUsage): void {
  accrue(session, usage);
  const cacheRead = usage.cacheRead ?? 0;
  session.entries.push({
    type: "message", id: `m-${session.entries.length}`, parentId: null, timestamp: new Date().toISOString(),
    message: {
      role: "assistant", content: [], provider, model,
      usage: {
        input: usage.input, output: usage.output, cacheRead, cacheWrite: usage.cacheWrite,
        totalTokens: usage.input + usage.output + cacheRead + usage.cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost ?? 0 },
      },
    },
  } as unknown as SessionEntry);
}

/** Host a session the way the runner does: bind it, then hand the run its hooks. */
function host(options: { onSessionCreated?: (s: AgentSession, l: ReturnType<typeof attachSessionLifecycle>) => void }, session: AgentSession) {
  options.onSessionCreated?.(session, attachSessionLifecycle(session));
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// A run settles after two quiet observations; keep them short so awaiting a settle is a few milliseconds.
setQuietMs(20);

/** Every record the root activation booked, in order. */
function booked(pi: { appendUsage: { mock: { calls: unknown[][] } } }): UsageRecord[] {
  return pi.appendUsage.mock.calls.map((call) => call[0] as UsageRecord);
}

describe("booking subagent usage into the parent session", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-usage-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-usage-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    process.chdir(cwd);
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    // A reload test publishes a hand-over nothing adopts; the store lives on globalThis across tests.
    delete (globalThis as Record<symbol, unknown>)[HANDOVER_KEY];
    registerAgents(new Map());
    vi.mocked(runAgent).mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  /** Register the extension against an empty settings file. */
  function boot(settings: Record<string, unknown> = {}) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify(settings));
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    return { pi, tools, lifecycle };
  }

  /** One run that spends `usage` on one account synchronously, i.e. before the tool returns. The
   *  session binds at zero and then grows, which is what makes the growth a delta rather than a seed. */
  function runSpending(usage: LifetimeUsage, provider = "faux", model = "faux-1") {
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = fakeSession();
      host(options, session);
      accrueOn(session, provider, model, usage);
      options.onUsage?.();
      return { responseText: "done", session, aborted: false, steered: false };
    });
  }

  /** A run whose read lands after the spawning tool has returned — the shape a background agent
   *  actually has. No tool result follows it; the spend must already be in the parent's file. */
  function runSpendingLater(usage: LifetimeUsage, provider = "faux", model = "faux-1") {
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = fakeSession();
      host(options, session);
      await flush();
      accrueOn(session, provider, model, usage);
      options.onUsage?.();
      return { responseText: "done", session, aborted: false, steered: false };
    });
  }

  async function spawn(tools: Map<string, unknown>) {
    const agent = tools.get("Agent") as {
      execute(id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown): Promise<{ content: { type: string; text: string }[] }>;
    };
    return agent.execute(
      "tc-1",
      { prompt: "go", description: "spend", subagent_type: "general-purpose" },
      undefined, undefined, spawnCtx(cwd),
    );
  }

  const managerHandle = () =>
    (globalThis as Record<symbol, { getRecord(id: string): AgentRecord | undefined; listAgents(): AgentRecord[] }>)[MANAGER_KEY];

  /** Resolves once every record has settled, i.e. after its settle flush booked the run's tail (#335). */
  async function settleAll(): Promise<void> {
    await Promise.all(managerHandle().listAgents().map((record) => record.promise));
  }

  it("books a settled run once, one entry per account, with the agent id as its note", async () => {
    // The whole channel: pi counts a usage entry in the footer, getSessionStats() and /session, so
    // an entry per account is what makes a delegating session's own totals right without a tool result.
    const { pi, tools } = boot();
    runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

    const result = await spawn(tools);
    await settleAll();

    const entries = booked(pi);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "subagent",
      provider: "faux",
      model: "faux-1",
      note: managerHandle().listAgents()[0].id,
      usage: {
        input: 100,
        output: 50,
        // Included, unlike our own display total (#38): pi sums cacheRead across the parent's own
        // messages into the same figure, so withholding it would make a subagent's row differ.
        cacheRead: 900,
        cacheWrite: 10,
        totalTokens: 1060,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
      },
    });
    // Nothing rides on the tool result any more.
    expect(result).not.toHaveProperty("usage");
    expect(textOf(result)).toContain("Agent started in background");
  });

  it("books spend that arrives after the spawning tool returned, without another tool call", async () => {
    // Catches the shape #272 removed: a pool waiting for the next tool result. A background agent
    // that spends between calls would stay unaccounted until an unrelated later call.
    const { pi, tools } = boot();
    runSpendingLater({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

    await spawn(tools);
    expect(booked(pi)).toEqual([]);
    await flush();
    await settleAll();

    expect(booked(pi)).toHaveLength(1);
    expect(booked(pi)[0].usage.cost.total).toBe(0.0123);
  });

  it("books nothing for a seed read", async () => {
    // A child that binds to a session which already spent (a resume) was never watched: its whole
    // total is a seed, not a delta. Booking it would add history the parent never witnessed.
    const { pi, tools } = boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = fakeSession(vi.fn(), { input: 500, output: 250, cacheWrite: 0, cacheRead: 0, cost: 1 });
      host(options, session);
      options.onUsage?.();
      return { responseText: "done", session, aborted: false, steered: false };
    });

    await spawn(tools);

    expect(booked(pi)).toEqual([]);
    // The record still owns the total, so recovery books only growth past it later.
    expect(managerHandle().listAgents()[0].usageBaseline?.input).toBe(500);
  });

  it("files spend with no account under the run's model, marked in the note", async () => {
    // A child's compaction summary has no provider or model. Filing it under whichever account
    // happened to be nearest would bill one account for spend another made; the note is what lets
    // recovery read it back as unknown instead of as the model it was filed under.
    vi.useFakeTimers();
    const { pi, tools } = boot();
    let session: AgentSession & { stats: FakeStats } = fakeSession();
    let read: (() => void) | undefined;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      session = fakeSession();
      host(options, session);
      accrueOn(session as never, "faux", "faux-1", { input: 10, output: 0, cacheWrite: 0 });
      options.onUsage?.();
      read = options.onUsage;
      return { responseText: "done", session, aborted: false, steered: false };
    });
    await spawn(tools);
    const record = managerHandle().listAgents()[0];
    record.invocation = { modelId: "run/provider-model" };
    // Stats grow with no entry to attribute it: the delta's breakdown is one message behind.
    accrue(session, { input: 5, output: 0, cacheWrite: 0 });
    read?.();
    // The read landed after the run settled; its window's timer is what books it (#335).
    vi.advanceTimersByTime(60_000);

    const unattributed = booked(pi).filter((entry) => entry.note?.endsWith(" unattributed"));
    expect(unattributed).toHaveLength(1);
    expect(unattributed[0]).toMatchObject({
      kind: "subagent",
      provider: "run",
      // Split at the first "/": the rest of a provider-qualified model id stays whole.
      model: "provider-model",
      note: `${record.id} unattributed`,
      usage: { input: 5, totalTokens: 5 },
    });
  });

  it("falls back to subagents/unattributed when the run has no model yet", async () => {
    // The owner-approved fallback: a record with no model cannot name one, and an entry under the
    // wrong account is worse than one that admits it does not know.
    const { pi, tools } = boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = fakeSession();
      host(options, session);
      accrue(session, { input: 7, output: 3, cacheWrite: 0 });
      options.onUsage?.();
      return { responseText: "done", session, aborted: false, steered: false };
    });

    await spawn(tools);
    await settleAll();

    expect(booked(pi)).toHaveLength(1);
    expect(booked(pi)[0]).toMatchObject({ provider: "subagents", model: "unattributed", note: expect.stringMatching(/ unattributed$/) });
    expect(booked(pi)[0].usage.input).toBe(7);
  });

  it("splits a byModel key at its first slash, so a model id with a slash stays whole", async () => {
    // Providers do not contain "/" and model ids can. Splitting at the last one would file the spend
    // under a provider that does not exist.
    const { pi, tools } = boot();
    runSpending({ input: 10, output: 5, cacheWrite: 0, cost: 0 }, "prov", "vendor/model");

    await spawn(tools);
    await settleAll();

    expect(booked(pi)[0]).toMatchObject({ provider: "prov", model: "vendor/model" });
  });

  it("books an unpriced model's tokens with a zero cost rather than dropping them", async () => {
    // A model pi has no rates for still spent tokens. Dropping the entry would lose them from the
    // session's totals.
    const { pi, tools } = boot();
    runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0 });

    await spawn(tools);
    await settleAll();

    expect(booked(pi)[0].usage.totalTokens).toBe(160);
    expect(booked(pi)[0].usage.cost.total).toBe(0);
  });

  it("appends nothing for a read that spent nothing", async () => {
    // The absence is the contract: a zero entry would add a row of zeros to the session's totals.
    const { pi, tools } = boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const session = fakeSession();
      host(options, session);
      options.onUsage?.();
      return { responseText: "done", session, aborted: false, steered: false };
    });

    await spawn(tools);

    expect(booked(pi)).toEqual([]);
  });

  it("drops a failed append with a warning instead of failing the read", async () => {
    // pi throws on a stale runtime, which is the reload window the hand-over relay covers. The
    // alternative is a throw inside the manager's usage hook, which would cost the run.
    const { pi, tools } = boot();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    pi.appendUsage.mockImplementation(() => { throw new Error("stale runtime"); });
    runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });

    await expect(spawn(tools)).resolves.toBeDefined();
    await settleAll();

    expect(warning).toHaveBeenCalledWith(expect.stringContaining("could not book subagent spend"));
    expect(managerHandle().listAgents()[0].lifetimeUsage.input).toBe(100);
  });

  it("counts a nested chain's spend once, not once per ancestor record", async () => {
    // Catches deriving the booking from the records: each node's delta is folded into every ancestor's
    // lifetime, so summing records over-counts. The true total is 450 tokens / $0.03.
    const { pi, tools } = boot();
    const perMessage: LifetimeUsage = { input: 100, output: 50, cacheWrite: 0, cost: 0.01 };

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      const { manager, parentAgentId, depth } = options.nestedRuntime;
      const session = fakeSession();
      host(options, session);
      accrueOn(session, "faux", "faux-1", perMessage);
      options.onUsage?.();
      if (depth < 3) {
        const childId = manager.spawn(pi, spawnCtx(cwd), "general-purpose", "sub", {
          description: `depth ${depth + 1}`,
          depth: depth + 1,
          parentAgentId,
          maxSubagentDepth: 3,
          configCwd: cwd,
        });
        await manager.getRecord(childId)?.promise;
      }
      return { responseText: "done", session, aborted: false, steered: false };
    });

    await spawn(tools);
    await settleAll();

    const entries = booked(pi);
    expect(entries).toHaveLength(3);
    expect(entries.reduce((sum, entry) => sum + entry.usage.totalTokens, 0)).toBe(450);
    expect(entries.reduce((sum, entry) => sum + entry.usage.cost.total, 0)).toBeCloseTo(0.03, 10);
    expect(new Set(entries.map((entry) => entry.note)).size).toBe(3);
  });

  it("never appends from a child activation's manager", async () => {
    // A subagent session re-activates this extension in-process. Its own entries would land in the
    // intermediate child's file and raise that child's total, which the root then books again.
    const { root, child } = makeRootAndChild();
    runSpendingLater({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

    await spawn(root.tools);
    await flush();
    await settleAll();

    expect(booked(root.pi)).toHaveLength(1);
    expect(booked(child.pi)).toEqual([]);
    expect(child.lifecycle.has("message_end")).toBe(true);
  });

  describe("the per-message `subagents:usage` event", () => {
    const usageEvents = (pi: { events: { emit: { mock: { calls: unknown[][] } } } }) =>
      pi.events.emit.mock.calls.filter((c) => c[0] === "subagents:usage").map((c) => c[1] as Record<string, unknown>);

    it("carries each message's spend with the agent's type, level and depth", async () => {
      // Catches a ledger that fires without the fields it exists for: another
      // extension keys its own accounting off exactly these.
      const { pi, tools } = boot();
      runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

      await spawn(tools);

      const events = usageEvents(pi);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "general-purpose",
        description: "spend",
        depth: 1,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 900,
          cacheWrite: 10,
          totalTokens: 1060,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
        },
      });
      expect(typeof events[0].id).toBe("string");
      // A top-level agent has no owner: the key is absent, not `undefined`.
      expect(events[0]).not.toHaveProperty("parentAgentId");
    });

    it("is not emitted for a message that spent nothing", async () => {
      const { pi, tools } = boot();
      runSpending({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 });

      await spawn(tools);

      expect(usageEvents(pi)).toHaveLength(0);
    });

    it("reports a nested child's growth once, as the child's own", async () => {
      // The lifecycle events never fire for a nested child, and its delta is
      // double-booked into the ancestor records. A ledger summing this event
      // must see each delta exactly once, under the agent that spent it.
      const { pi, tools } = boot();
      let nested = false;

      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        const { manager, parentAgentId } = options.nestedRuntime;
        const session = fakeSession();
        host(options, session);
        accrueOn(session, "faux", "faux-1", { input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
        options.onUsage?.();
        if (!nested) {
          nested = true;
          const childId = manager.spawn(pi, spawnCtx(cwd), "general-purpose", "sub", {
            description: "nested",
            depth: 2,
            parentAgentId,
            maxSubagentDepth: 2,
            configCwd: cwd,
          });
          await manager.getRecord(childId)?.promise;
        }
        return { responseText: "done", session, aborted: false, steered: false };
      });

      await spawn(tools);

      const events = usageEvents(pi);
      expect(events).toHaveLength(2);
      const child = events.find((e) => e.description === "nested");
      const parent = events.find((e) => e.description === "spend");
      expect(child).toMatchObject({ depth: 2, parentAgentId: parent?.id });
      expect(events.reduce((sum, e) => sum + (e.usage as { cost: { total: number } }).cost.total, 0)).toBeCloseTo(0.02, 10);
    });

    it("splits each reading by the account that billed it, and books it under that account", async () => {
      // Account rotation mid-run (pi-fallback-provider), same model: the event's single `model`
      // names where the run started, so a tracker keying on it attributes both readings to one
      // account. Each reading carries its own split, and each entry lands on its own account.
      const { pi, tools } = boot();
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        const session = fakeSession();
        host(options, session);
        accrueOn(session, "opencode-go-2", "deepseek-v4.1-flash", { input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
        options.onUsage?.();
        accrueOn(session, "opencode-go-6", "deepseek-v4.1-flash", { input: 10, output: 5, cacheWrite: 0, cost: 0.002 });
        options.onUsage?.();
        return { responseText: "done", session, aborted: false, steered: false };
      });

      await spawn(tools);
      await settleAll();

      const events = usageEvents(pi);
      expect(events).toHaveLength(2);
      expect(events[0].byModel).toEqual({
        "opencode-go-2/deepseek-v4.1-flash": {
          input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
        },
      });
      // The second reading splits only its own growth: the first account is not re-reported.
      expect(events[1].byModel).toEqual({
        "opencode-go-6/deepseek-v4.1-flash": {
          input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
        },
      });
      expect(events[1].byModel).not.toHaveProperty("opencode-go-2/deepseek-v4.1-flash");

      // The entries are the durable half: one per account for the run, never re-booked.
      expect(booked(pi).map((entry) => [`${entry.provider}/${entry.model}`, entry.usage.input])).toEqual([
        ["opencode-go-2/deepseek-v4.1-flash", 100],
        ["opencode-go-6/deepseek-v4.1-flash", 10],
      ]);
    });

    it("emits the last subagents:usage before subagents:disposed", async () => {
      // A ledger's own session_shutdown can run before this extension aborts the
      // agents; `disposed` is its signal that no more usage can arrive. So it
      // must come after the child sessions shut down, not before them.
      const { pi, tools, lifecycle } = boot();
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        // The run is cut short by the shutdown, and pi appends the aborted turn's
        // usage as the abort lands — so the last growth arrives with the abort and
        // has to be reported before the manager announces disposal.
        const session = fakeSession();
        host(options, session);
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            accrueOn(session, "faux", "faux-1", { input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
            options.onUsage?.();
            reject(new Error("aborted"));
          }, { once: true });
        }) as never;
      });

      await spawn(tools);
      await lifecycle.get("session_shutdown")?.({ reason: "quit" }, spawnCtx(cwd));

      const names = pi.events.emit.mock.calls.map((c) => c[0]);
      const usageIdx = pi.events.emit.mock.calls.findIndex(
        (c) => c[0] === "subagents:usage" && (c[1] as { usage: { cost: { total: number } } }).usage.cost.total === 0.001,
      );
      expect(usageIdx).toBeGreaterThan(-1);
      expect(usageIdx).toBeLessThan(names.lastIndexOf("subagents:disposed"));
      expect(names.at(-1)).toBe("subagents:disposed");
      // The reason travels with it: pi emits session_shutdown for resume, reload,
      // /new and /fork too, where the process lives on and a ledger must not
      // treat this as final.
      const disposed = pi.events.emit.mock.calls.find((c) => c[0] === "subagents:disposed");
      expect(disposed?.[1]).toEqual({ reason: "quit" });
      // The abort's read is booked too: the sink and the event take the same delta.
      expect(booked(pi).some((entry) => entry.usage.cost.total === 0.001)).toBe(true);
    });

    it("announces subagents:disposed only from the root activation", async () => {
      // A child session re-activates this extension in-process. Its shutdown is not
      // the process's final flush, so only the root activation announces disposal.
      const { root, child } = makeRootAndChild();

      await child.lifecycle.get("session_shutdown")?.({ reason: "reload" }, childCtx("child-session"));
      expect(child.pi.events.emit).not.toHaveBeenCalledWith("subagents:disposed", expect.anything());

      await root.lifecycle.get("session_shutdown")?.({ reason: "quit" }, spawnCtx(cwd));
      expect(root.pi.events.emit).toHaveBeenCalledWith("subagents:disposed", { reason: "quit" });
    });
  });

  describe("batched booking (#335)", () => {
    /** A run that stays in flight, with its session and read hook exposed, so a test can drive several reads. */
    function pendingRun() {
      let session: (AgentSession & { stats: FakeStats; entries: SessionEntry[] }) | undefined;
      let read: (() => void) | undefined;
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        session = fakeSession();
        host(options, session);
        // Seed at zero: every read the test drives later is growth, not a seed.
        options.onUsage?.();
        read = options.onUsage;
        return new Promise<never>(() => {});
      });
      return { session: () => session as AgentSession & { stats: FakeStats; entries: SessionEntry[] }, read: () => read };
    }

    it("books a minute of reads once per account", async () => {
      // The acceptance bar: several model calls inside one window are one entry per account, not one
      // entry per call. The footer may lag a running child by up to the window.
      vi.useFakeTimers();
      const { pi, tools } = boot();
      const run = pendingRun();
      await spawn(tools);

      accrueOn(run.session(), "faux", "faux-1", { input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
      run.read()?.();
      accrueOn(run.session(), "faux", "faux-1", { input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
      run.read()?.();
      accrueOn(run.session(), "opencode-go-6", "deepseek-v4.1-flash", { input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
      run.read()?.();

      expect(booked(pi)).toEqual([]);
      vi.advanceTimersByTime(59_999);
      expect(booked(pi)).toEqual([]);
      vi.advanceTimersByTime(1);

      expect(booked(pi).map((entry) => [`${entry.provider}/${entry.model}`, entry.usage.input, entry.usage.output])).toEqual([
        ["faux/faux-1", 110, 55],
        ["opencode-go-6/deepseek-v4.1-flash", 7, 3],
      ]);
    });

    it("books the remainder at settle, so a settled child's booked total equals its session total", async () => {
      // The settle read has to land before the record stops being readable: what the window has not
      // booked yet is written then, not left for a timer the session will never reach.
      vi.useFakeTimers();
      const { pi, tools } = boot();
      let session: (AgentSession & { stats: FakeStats; entries: SessionEntry[] }) | undefined;
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        session = fakeSession();
        host(options, session);
        options.onUsage?.();
        accrueOn(session, "faux", "faux-1", { input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
        options.onUsage?.();
        accrueOn(session, "faux", "faux-1", { input: 20, output: 10, cacheWrite: 0, cost: 0.002 });
        options.onUsage?.();
        return { responseText: "done", session, aborted: false, steered: false };
      });
      await spawn(tools);
      const record = managerHandle().listAgents()[0];
      await vi.advanceTimersByTimeAsync(1000);
      await record.promise;

      expect(booked(pi)).toHaveLength(1);
      expect(booked(pi)[0].usage).toMatchObject({ input: 120, output: 60, totalTokens: 180, cost: { total: 0.012 } });
      const stats = session!.getSessionStats();
      expect(booked(pi)[0].usage.input).toBe(stats.tokens.input);
      expect(booked(pi)[0].usage.output).toBe(stats.tokens.output);
      expect(booked(pi)[0].usage.cost.total).toBeCloseTo(stats.cost ?? 0, 10);
      expect(record.lifetimeUsage.input).toBe(stats.tokens.input);
    });

    it("books a pending remainder on quit, before the session is replaced", async () => {
      // A shutdown has no later read to wait for: what the window held is written while the old pi is
      // still writable, and the disposed event comes after it.
      vi.useFakeTimers();
      const { pi, tools, lifecycle } = boot();
      const order: string[] = [];
      pi.appendUsage.mockImplementation(() => { order.push("book"); });
      pi.events.emit.mockImplementation((name: string) => { if (name === "subagents:disposed") order.push("disposed"); });
      let session: (AgentSession & { stats: FakeStats; entries: SessionEntry[] }) | undefined;
      let read: (() => void) | undefined;
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        session = fakeSession();
        host(options, session);
        options.onUsage?.();
        read = options.onUsage;
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            // The abort's own read lands after the window's booking started; it must be booked too.
            accrueOn(session!, "faux", "faux-1", { input: 30, output: 0, cacheWrite: 0, cost: 0.003 });
            options.onUsage?.();
            reject(new Error("aborted"));
          }, { once: true });
        }) as never;
      });
      await spawn(tools);
      accrueOn(session!, "faux", "faux-1", { input: 100, output: 10, cacheWrite: 0, cost: 0.01 });
      read?.();
      expect(booked(pi)).toEqual([]);
      await lifecycle.get("session_shutdown")?.({ reason: "quit" }, spawnCtx(cwd));

      const total = () => booked(pi).reduce((sum, entry) => sum + entry.usage.input, 0);
      expect(total()).toBe(130);
      expect(order.filter((step) => step === "book").length).toBeGreaterThan(0);
      expect(order.at(-1)).toBe("disposed");
      // The window's timer was cleared, not left to append after the session is gone.
      vi.advanceTimersByTime(60_000);
      expect(total()).toBe(130);
    });

    it("books a pending remainder before the reload hand-over replaces the session", async () => {
      // The old activation can still write during session_shutdown; after it, reads are relayed to the
      // successor as usage events, so the remainder must be booked first.
      vi.useFakeTimers();
      const { pi, tools, lifecycle } = boot();
      const run = pendingRun();
      await spawn(tools);
      accrueOn(run.session(), "faux", "faux-1", { input: 40, output: 0, cacheWrite: 0, cost: 0.004 });
      run.read()?.();
      expect(booked(pi)).toEqual([]);

      await lifecycle.get("session_shutdown")?.({ reason: "reload" }, spawnCtx(cwd));

      expect(booked(pi).map((entry) => entry.usage.input)).toEqual([40]);
      const published = (globalThis as Record<symbol, Map<string, unknown[]>>)[HANDOVER_KEY];
      expect(published.get("parent-session")).toHaveLength(1);

      // A read after the hand-over goes to the draining pool's relay, never to this session's file.
      accrueOn(run.session(), "faux", "faux-1", { input: 10, output: 0, cacheWrite: 0, cost: 0.001 });
      run.read()?.();
      vi.advanceTimersByTime(60_000);
      expect(booked(pi).map((entry) => entry.usage.input)).toEqual([40]);
    });

    it("books a settled nested child's relayed remainder at adoption, not after the window", async () => {
      // A nested child that settles while the old activation drains was already announced there (its DTO
      // carries `notified`), so the successor's completion callback is suppressed. Its settle read reaches
      // the successor as a usage event; adopting the item must book that relayed tail.
      const { pi, lifecycle } = boot();
      const dto: AgentDto = {
        id: "late-child",
        type: "general-purpose",
        description: "late child",
        status: "completed",
        toolUses: 0,
        startedAt: 1,
        completedAt: 2,
        turnCount: 0,
        lifetimeUsage: { input: 12, output: 0, cacheWrite: 0 },
        compactionCount: 0,
        settled: true,
        notified: true,
        parentAgentId: "parent",
        spawnerSessionId: "parent-session",
        resultDelivered: true,
      };
      // A pool that still lists a run keeps the hand-over attached past the adoption loop.
      const pool: DrainingPool = {
        runningCount: () => 0,
        abortAll: () => 0,
        dispose: () => {},
        ownAgents: () => [{ id: "late-child" } as AgentRecord],
      };
      const handover = new ReloadHandover([], [], [], pool);
      publishHandovers("parent-session", [handover]);
      await lifecycle.get("session_start")?.(
        { type: "session_start", reason: "reload" },
        { ...spawnCtx(cwd), ui: { onTerminalInput: () => () => {} } },
      );

      // The draining activation read the child's tail just before handing the settled item over.
      handover.emit({ kind: "usage", dto, usage: { input: 12, output: 0, cacheWrite: 0 } });
      handover.emit({ kind: "settled", items: [{ dto }] });

      await vi.waitFor(() => expect(booked(pi).map((entry) => [entry.note, entry.usage.input])).toEqual([["late-child unattributed", 12]]));
      expect(managerHandle().listAgents().map((record) => record.id)).toContain("late-child");
    });
  });
});
