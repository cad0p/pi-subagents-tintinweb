/**
 * agent-model-display.test.ts — the model and thinking level a run ACTUALLY
 * used, read back from the child session onto `AgentRecord.invocation`.
 *
 * What was requested is not what ran: pi applies its own defaults and clamps the
 * thinking level to what the model supports at session creation. So the record
 * is filled in from the live session once, in `onSessionCreated`, and every
 * surface (widget row, conversation viewer, the `subagents:usage` event) is a
 * plain reader of it. Where the effective value differs from the request, the
 * request is kept beside it — `thinking: low (asked max)` — rather than dropped.
 *
 * Each test names what it would catch if the read-back were stubbed out: every
 * assertion below is about the value the SESSION reported, never the one the
 * caller passed in.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { type AgentSession, resolveCliModel } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The label must call pi's exported resolver, never match on its own.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, resolveCliModel: vi.fn(actual.resolveCliModel) };
});

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

// Only the side-effecting worktree calls are stubbed: the extension's settings
// appliers import the rest of this module (the isolation switch), so a partial
// replacement would fail to resolve them.
vi.mock("../src/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/worktree.js")>();
  return {
    ...actual,
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
    pruneWorktrees: vi.fn(),
  };
});

import { AgentManager, setQuietMs } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { agentModelLabel, buildInvocationTags, type Theme } from "../src/ui/agent-display.js";
import { FleetList, type FleetUICtx } from "../src/ui/fleet-list.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";
import { MANAGER_KEY, makePi, spawnCtx } from "./helpers/subagents-harness.js";

// Settles wait a quiet window; a few ms keeps the suite fast (production keeps 1000 ms).
setQuietMs(20);

const PARENT_MODEL = { provider: "openai", id: "gpt-5.5", name: "GPT 5.5" };
const CHILD_MODEL = { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };

/**
 * A child session stand-in that reports what pi resolved. `thinkingLevel` is
 * deliberately omitted in the "session reports none" case, which is what an
 * older or stubbed session looks like.
 */
/** What `getSessionStats()` reports: a session's cumulative totals, moved by a test to simulate spend. */
type SessionSpend = { input: number; output: number; cacheWrite?: number; cacheRead?: number; cost?: number };

function reportingSession(
  model: { provider: string; id: string; name: string } | undefined,
  thinkingLevel: string | undefined,
  spend: SessionSpend = { input: 0, output: 0 },
): AgentSession {
  return {
    getSessionStats: () => ({ tokens: { input: spend.input, output: spend.output, cacheWrite: spend.cacheWrite ?? 0, cacheRead: spend.cacheRead ?? 0 }, cost: spend.cost ?? 0 }),
    sessionId: "child-session-id",
    dispose: vi.fn(),
    subscribe: () => () => {},
    isStreaming: false,
    agent: { state: { isStreaming: false }, hasQueuedMessages: () => false }, clearQueue: () => ({ steering: [], followUp: [] }),
    sendCustomMessage: () => Promise.resolve(),
    sessionManager: { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] },
    model,
    thinkingLevel,
  } as unknown as AgentSession;
}

describe("AgentManager — the model and level the session actually reported", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
    vi.mocked(runAgent).mockReset();
  });

  it("overwrites the requested level with the one pi resolved, keeping the request", async () => {
    // Catches a record that renders the request: the caller asked for `max`, the
    // model only goes to `low`, and the widget would otherwise claim `max`.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(reportingSession(CHILD_MODEL, "low"));
      return { responseText: "done", session: reportingSession(CHILD_MODEL, "low"), aborted: false, steered: false };
    });

    const id = manager.spawn({} as never, { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as never, "general-purpose", "go", {
      description: "clamped",
      thinkingLevel: "max",
      invocation: { thinking: "max", maxTurns: 10 },
    });
    await manager.getRecord(id)?.promise;

    expect(manager.getRecord(id)?.invocation).toEqual({
      // Both display forms come off the session, not the request.
      modelName: "haiku 4.5",
      modelId: "anthropic/claude-haiku-4-5",
      thinking: "low",
      // Kept because the caller did not get it.
      requestedThinking: "max",
      maxTurns: 10,
    });
  });

  it("records no request when the session reports exactly what was asked for", async () => {
    // Catches an unconditional `requestedThinking`: every agent would then read
    // "low (asked low)", which discloses nothing and is just noise.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(reportingSession(CHILD_MODEL, "low"));
      return { responseText: "done", session: reportingSession(CHILD_MODEL, "low"), aborted: false, steered: false };
    });

    const id = manager.spawn({} as never, { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as never, "general-purpose", "go", {
      description: "honored",
      thinkingLevel: "low",
      invocation: { thinking: "low" },
    });
    await manager.getRecord(id)?.promise;

    const invocation = manager.getRecord(id)?.invocation;
    expect(invocation?.thinking).toBe("low");
    expect(invocation).not.toHaveProperty("requestedThinking");
  });

  it("keeps the requested level when the session reports none", async () => {
    // Catches an unconditional overwrite: a stubbed or older session would blank
    // the thinking tag, which is worse than the stale-but-true value it replaced.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(reportingSession(CHILD_MODEL, undefined));
      return { responseText: "done", session: reportingSession(CHILD_MODEL, undefined), aborted: false, steered: false };
    });

    const id = manager.spawn({} as never, { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as never, "general-purpose", "go", {
      description: "no level",
      thinkingLevel: "max",
      invocation: { thinking: "max" },
    });
    await manager.getRecord(id)?.promise;

    expect(manager.getRecord(id)?.invocation).toMatchObject({ thinking: "max" });
    expect(manager.getRecord(id)?.invocation).not.toHaveProperty("requestedThinking");
  });

  it("gives an agent that had no invocation at all one from the session", async () => {
    // The scheduler and the cross-extension RPC build no snapshot. Without this,
    // their records render no model at all — and the widget is the only place a
    // scheduled run is visible.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(reportingSession(CHILD_MODEL, "low"));
      return { responseText: "done", session: reportingSession(CHILD_MODEL, "low"), aborted: false, steered: false };
    });

    const id = manager.spawn({} as never, { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as never, "general-purpose", "go", {
      description: "scheduled",
    });
    await manager.getRecord(id)?.promise;

    expect(manager.getRecord(id)?.invocation).toMatchObject({
      modelName: "haiku 4.5",
      modelId: "anthropic/claude-haiku-4-5",
      thinking: "low",
    });
  });
});

describe("the read-back reaching the surfaces", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-model-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-model-agent-"));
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
    registerAgents(new Map());
    vi.mocked(runAgent).mockReset();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  function boot(settings: Record<string, unknown> = {}) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify(settings));
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    return { pi, tools };
  }

  const handle = () =>
    (globalThis as Record<symbol, { listAgents(): AgentRecord[] }>)[MANAGER_KEY];

  /** Spawn through the real Agent tool, then let the child session report
   *  its own model — the record must end up with the child's. */
  async function spawnAndReport(tools: Map<string, unknown>, level: string, cost = 0.01): Promise<AgentRecord> {
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      // The session's own totals move, then the run says usage may have been appended: the
      // manager reads the session, so a payload would prove nothing.
      const spend: SessionSpend = { input: 0, output: 0 };
      const child = reportingSession(CHILD_MODEL, level, spend);
      options.onSessionCreated?.(child); // seeds at zero
      Object.assign(spend, { input: 100, output: 50, cost });
      options.onUsage?.();
      return { responseText: "done", session: child, aborted: false, steered: false };
    });
    const agent = tools.get("Agent") as {
      execute(id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown): Promise<unknown>;
    };
    await agent.execute(
      "tc-1",
      { prompt: "go", description: "model", subagent_type: "general-purpose" },
      undefined,
      undefined,
      // The parent runs a different model. An unpinned spawn has no
      // pre-session model snapshot, so the assertion below is about the read-back.
      { ...spawnCtx(cwd), model: PARENT_MODEL },
    );
    return handle().listAgents()[0];
  }

  it("makes the record authoritative once the child session reports", async () => {
    // Catches a surface that re-derives the spawn request instead of adopting
    // the session: it would miss that the child ran haiku.
    const { tools } = boot();
    const record = await spawnAndReport(tools, "low");

    expect(record.invocation?.modelId).toBe("anthropic/claude-haiku-4-5");
    expect(record.invocation?.modelName).toBe("haiku 4.5");
    expect(record.invocation?.thinking).toBe("low");
  });

  it("carries the read-back model and level on the per-message usage event", async () => {
    // Catches an event that reports the spawn-time snapshot: a ledger breaking
    // spend down by model and level would attribute it to the wrong model.
    const { pi, tools } = boot();
    await spawnAndReport(tools, "low");

    const event = pi.events.emit.mock.calls.find((c) => c[0] === "subagents:usage")?.[1] as
      | { model?: string; thinking?: string; usage: Usage }
      | undefined;
    expect(event?.model).toBe("anthropic/claude-haiku-4-5");
    expect(event?.thinking).toBe("low");
    expect(event?.usage.totalTokens).toBe(150);
  });

  it("discloses a clamped level beside the effective one", async () => {
    // The tag is built from the record, so the "(asked X)" annotation survives
    // into every surface that renders it.
    const { tools } = boot();
    const record = await spawnAndReport(tools, "low");

    // Simulate the clamp: the caller asked for max, pi gave low.
    record.invocation = { ...record.invocation, requestedThinking: "max" };

    expect(buildInvocationTags(record.invocation).tags).toContain("thinking: low (asked max)");
  });

  it("carries no prompt-mode tag on the Agent result row (#324)", async () => {
    // `append` is the default type's mode, so a "(twin)" label rode on most rows
    // and named nothing a reader knows. The row renders the invocation's tags, and
    // only those: the prompt mode is not one of them.
    const { tools } = boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(reportingSession(CHILD_MODEL, "low"));
      return { responseText: "done", session: reportingSession(CHILD_MODEL, "low"), aborted: false, steered: false };
    });

    const result = await tools.get("Agent").execute(
      "tc-mode",
      { prompt: "go", description: "mode row", subagent_type: "general-purpose", max_turns: 5 },
      undefined,
      undefined,
      { ...spawnCtx(cwd), model: PARENT_MODEL },
    );

    // The positive tag first: without it this case would also pass if the row stopped
    // carrying tags at all, which is the one thing it must not regress to.
    const tags = (result as { details?: { tags?: string[] } }).details?.tags;
    expect(tags).toContain("max turns: 5");
    expect(tags).not.toContain("twin");
  });
});

describe("the /agents model label", () => {
  const registry = fakeModelRegistry([
    { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { provider: "openrouter", id: "anthropic/claude-haiku-4.5", name: "Haiku 4.5" },
    { provider: "cerebras", id: "gpt-oss-120b", name: "GPT OSS 120B" },
    { provider: "p", id: "gpt-oss:120b", name: "GPT OSS 120B" },
  ], { authed: ["anthropic", "p", "openrouter"] });

  it("labels the built-in Explore as settings default (it pins no model)", () => {
    expect(agentModelLabel(getAgentConfig("Explore")?.model, registry)).toBe("settings default");
  });

  it("names pi's settings default for an unpinned agent, synchronously", () => {
    // The menu cannot run the async scope pivot; the honest static label is the
    // rule itself, not a guess at which model will win it.
    expect(agentModelLabel(undefined, registry)).toBe("settings default");
  });

  it("reads (unavailable) for a pin pi cannot resolve", () => {
    expect(agentModelLabel("missing/no-such-model", registry)).toBe("no-such-model (unavailable)");
  });

  it("reads (no API key) for a resolvable pin on an unauthed provider", () => {
    expect(agentModelLabel("cerebras/gpt-oss-120b", registry)).toBe("gpt-oss-120b (no API key)");
  });

  it("reads (custom id) for pi's custom-id fallback", () => {
    expect(agentModelLabel("anthropic/zz", registry)).toBe("zz (custom id)");
  });

  it("names the provider pi resolved instead (the gateway rule)", () => {
    expect(agentModelLabel("anthropic/claude-haiku-4.5", registry)).toBe("claude-haiku-4.5 (→ openrouter/anthropic/claude-haiku-4.5)");
  });

  it("keeps a resolvable pin's label unchanged", () => {
    expect(agentModelLabel("anthropic/claude-haiku-4-5", registry)).toBe("claude-haiku-4-5");
  });

  it("strips a suffix for the arrow comparison but keeps it in the label", () => {
    expect(agentModelLabel("anthropic/claude-opus-4-6:high", registry)).toBe("claude-opus-4-6:high");
  });

  it("never cuts a colon-bearing id carried verbatim", () => {
    // "120b" is no level, so the whole id is the pin; stripping a colon suffix here would cut it.
    expect(agentModelLabel("p/gpt-oss:120b", registry)).toBe("gpt-oss:120b");
  });

  it("asks pi's resolver once with the raw pin", () => {
    const spy = vi.mocked(resolveCliModel);
    spy.mockClear();
    agentModelLabel("anthropic/claude-haiku-4.5", registry);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].cliModel).toBe("anthropic/claude-haiku-4.5");
  });
});

describe("FleetView's model row", () => {
  const theme: Theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

  function renderRow(showModel: boolean): string {
    const record = {
      id: "agent",
      type: "general-purpose",
      description: "model row",
      status: "running",
      toolUses: 0,
      startedAt: Date.now(),
      lifetimeUsage: { input: 100, output: 50, cacheWrite: 0 },
      compactionCount: 0,
      session: reportingSession(undefined, undefined),
      invocation: { modelName: "haiku 4.5", modelId: "anthropic/claude-haiku-4-5", thinking: "low" },
    };
    const fleet = new FleetList(
      { isDraining: () => false, listAgents: () => [record] } as unknown as ConstructorParameters<typeof FleetList>[0],
      new Map(),
      () => false,
      () => showModel,
    );
    let factory: ((tui: unknown, t: Theme) => { render(width: number): string[] }) | undefined;
    fleet.setUICtx({
      setWidget: (_key, content) => {
        if (typeof content === "function") factory = content;
      },
      onTerminalInput: () => () => {},
      getEditorText: () => "",
      notify: () => {},
      custom: () => Promise.resolve(undefined),
    } as FleetUICtx);
    fleet.update();
    const text = factory?.({ terminal: { columns: 160 }, requestRender: () => {} }, theme).render(160).join("\n") ?? "";
    fleet.dispose();
    return text;
  }

  it("names the model and level when enabled", () => {
    // Catches the common case the old widget could not express: model and
    // thinking level must travel together. Both come from the record's single
    // snapshot.
    const row = renderRow(true);
    expect(row).toContain("haiku 4.5");
    expect(row).toContain("thinking: low");
  });

  it("shows neither when disabled — the row is already dense", () => {
    const row = renderRow(false);
    expect(row).not.toContain("haiku 4.5");
    expect(row).not.toContain("thinking:");
    expect(row).toContain("model row");
  });
});
