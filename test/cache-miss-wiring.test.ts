/**
 * cache-miss-wiring.test.ts — a child's cache miss reaches the main session's UI under pi's own setting (#372).
 *
 * pi shows a "Cache miss" notice only in the session that paid it, and only while `notices.cacheMisses` is on (off by
 * default, toggled in /settings). The extension forwards a live child's miss to the main session on the warning
 * surface the fork's warnings use, under the main session's own value of that setting. The run is stood in for: the
 * manager binds the session the mocked `runAgent` hosts, and the test drives its listeners as pi would.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { attachSessionLifecycle, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { agentIdOf, MANAGER_KEY, makePi, spawnCtx } from "./helpers/subagents-harness.js";

let cwd: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  prevCwd = process.cwd();
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  cwd = mkdtempSync(join(tmpdir(), "cache-miss-wiring-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  mkdirSync(join(cwd, "agent-dir"), { recursive: true });
  process.chdir(cwd);
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  vi.mocked(runAgent).mockReset();
  process.chdir(prevCwd);
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(cwd, { recursive: true, force: true });
});

const usageOf = (input: number, cacheRead: number, cacheWrite: number) => ({
  input, output: 10, cacheRead, cacheWrite, totalTokens: input + cacheRead + cacheWrite + 10,
  cost: { input: (input * 3) / 1e6, output: 0, cacheRead: (cacheRead * 0.3) / 1e6, cacheWrite: (cacheWrite * 3.75) / 1e6, total: 0 },
});
const assistant = (usage: ReturnType<typeof usageOf>, timestamp: number) =>
  ({ role: "assistant", content: [], provider: "anthropic", model: "claude-sonnet", usage, stopReason: "stop", timestamp });
/** 50k prompt tokens written to the cache, then a request that read none of them. */
const warm = assistant(usageOf(200, 0, 50_000), 0);
const missed = assistant(usageOf(300, 0, 50_200), 60_000);

/** A live child holding one warm turn; `emit` walks its listeners as pi's session does. */
function childSession() {
  const listeners: ((event: unknown) => void)[] = [];
  return {
    sessionId: "child-session-id",
    isStreaming: false,
    agent: { state: { isStreaming: false }, hasQueuedMessages: () => false, peekQueuedMessages: () => [] },
    clearQueue: () => ({ steering: [], followUp: [] }),
    getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
    dispose: vi.fn(),
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {};
    },
    sessionManager: {
      getSessionId: () => "child-session-id",
      getSessionFile: () => undefined,
      getHeader: () => ({ type: "session" }),
      getEntries: () => [{ type: "message", id: "m0", parentId: null, timestamp: new Date(0).toISOString(), message: warm }],
    },
    modelRuntime: { getModel: () => ({ cost: { cacheRead: 0.3 } }) },
    emit(event: unknown) {
      for (const listener of listeners) listener(event);
    },
  };
}

function ctx() {
  const base = spawnCtx(cwd);
  return {
    ...base,
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    sessionManager: { ...base.sessionManager, getSessionId: vi.fn(() => "parent-session") },
  } as unknown as ExtensionContext;
}

/** Boot the extension, spawn one child, and return the child and the main session's notify. */
async function spawnChild() {
  const made = makePi();
  subagentsExtension(made.pi);
  const bindCtx = ctx();
  await made.lifecycle.get("session_start")({}, bindCtx);
  const child = childSession();
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
    options.onSessionCreated?.(child as never, attachSessionLifecycle(child as never));
    return new Promise(() => {});
  });
  const spawn = await made.tools.get("Agent").execute(
    "toolu_cache_miss",
    { prompt: "go", description: "cache miss", subagent_type: "general-purpose", name: "reviewer" },
    undefined,
    undefined,
    ctx(),
  );
  agentIdOf(spawn);
  const notify = (bindCtx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
  notify.mockClear();
  return { child, notify };
}

const NOTICE = "Cache miss in agent reviewer: 50k tokens re-billed (~$0.17)";

describe("a child's cache miss on the main session (#372)", () => {
  it("is shown as a warning when the main session's notices.cacheMisses is on", async () => {
    writeFileSync(join(cwd, "agent-dir", "settings.json"), JSON.stringify({ notices: { cacheMisses: true } }));
    const { child, notify } = await spawnChild();
    child.emit({ type: "message_end", message: missed });
    expect(notify.mock.calls).toEqual([[NOTICE, "warning"]]);
  });

  it("is not shown under pi's default, which keeps the notice off", async () => {
    const { child, notify } = await spawnChild();
    child.emit({ type: "message_end", message: missed });
    expect(notify).not.toHaveBeenCalled();
  });

  it("follows the setting as it is now, so a /settings change applies to the next message", async () => {
    const { child, notify } = await spawnChild();
    child.emit({ type: "message_end", message: missed });
    writeFileSync(join(cwd, "agent-dir", "settings.json"), JSON.stringify({ notices: { cacheMisses: true } }));
    child.emit({ type: "message_end", message: missed });
    expect(notify.mock.calls).toEqual([[NOTICE, "warning"]]);
  });
});
