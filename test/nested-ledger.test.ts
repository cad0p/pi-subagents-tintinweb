/**
 * nested-ledger.test.ts — where a nested run's ledger lives (#333).
 *
 * A nested record's entries go into its parent's session file from the spawn onward: the spawn entry, the rewrite a
 * pause makes of it, every resume and the settle. Main's own file names none of them, so a restart cannot rebuild a
 * nested run from it, and a parent's eviction takes its subtree's ledger with it. A recovered pause is dated at the
 * pause, not at the replay.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type ExtensionContext, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, setQuietMs } from "../src/agent-manager.js";
import { openChildSession, replayLedger, spawnsOf } from "../src/ledger.js";
import type { OwnerHost } from "../src/owner-identity.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(), createChildSession: vi.fn() };
});

import { attachSessionLifecycle, type ChildSessionSettings, createChildSession, type RunOptions, resumeAgent, runAgent } from "../src/agent-runner.js";

// Settles wait a quiet window; a few ms keeps the suite fast (production keeps 1000 ms).
setQuietMs(20);

const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "parent-session" } } as unknown as ExtensionContext;
/** A root `pi` that keeps no ledger: a test that does not read main's entries passes this. */
const barePi = { appendEntry: () => {} } as unknown as Parameters<AgentManager["spawn"]>[0];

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
const resolvedRun = (session: AgentSession) =>
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
    hostChild(opts, session);
    return { responseText: "done", session, aborted: false, steered: false } as unknown as Awaited<ReturnType<typeof runAgent>>;
  });

/** A run that never settles until its signal aborts, like a live child. */
const hangingRun = (session: AgentSession) =>
  vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
    hostChild(opts, session);
    return new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }) as never;
  });

let manager: AgentManager;
let root: string;

/** A session backed by a real file, so a resume can reopen it and a removal can unlink it. */
const sessionWithFile = () => {
  const sessionManager = SessionManager.create(root, join(root, "sessions"));
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
  return { session: mockSession(sessionManager), file: sessionManager.getSessionFile()! };
};

/** The root session: a real file, and a `pi` whose appendEntry writes into it, as the extension's does. */
const rootSession = () => {
  const sessionManager = SessionManager.create(root, join(root, "sessions"));
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
  const pi = { appendEntry: (customType: string, data: object) => sessionManager.appendCustomEntry(customType, data) } as unknown as Parameters<AgentManager["spawn"]>[0];
  return { sessionManager, pi };
};

/** A session file's entries, as the next process reads them. */
const fileEntries = (file: string): SessionEntry[] => openChildSession(file)?.getEntries() ?? [];

/** Every ledger entry that names `id`. */
const mentionsOf = (entries: readonly SessionEntry[], id: string) =>
  entries.filter((entry) => entry.type === "custom" && (entry.data as { id?: string } | undefined)?.id === id);

const isOfType = (entry: SessionEntry, customType: string) => entry.type === "custom" && entry.customType === customType;

const deadHost: OwnerHost = { bootId: undefined, startTime: () => undefined, pidAlive: () => false };

/** Replays a file with every owner dead, as a restart does. */
const replayAt = (entries: readonly SessionEntry[], now: number) =>
  replayLedger(entries, { host: deadHost, isLiveHere: () => false, lastActivity: () => undefined, now });

/** A parent spawned by `pi` and the child it spawns: the parent's run ends, which pauses the child. */
const pausedChild = async (pi: Parameters<AgentManager["spawn"]>[0] = barePi) => {
  const parentSession = sessionWithFile();
  const childSession = sessionWithFile();
  resolvedRun(parentSession.session);
  const parent = manager.spawn(pi, ctx, "general-purpose", "p", { description: "parent" });
  hangingRun(childSession.session);
  const child = manager.spawn(pi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });
  await manager.getRecord(parent)!.promise;
  await manager.getRecord(child)!.promise?.catch(() => {});
  return { parent, child, parentFile: parentSession.file, childFile: childSession.file };
};

/**
 * Brings a settled parent back, so it can continue its own child: only a running parent may resume a nested record
 * (#333, decision 3). The run stays in flight, so the parent is live when it delivers.
 */
const resumeParent = async (parent: string): Promise<void> => {
  vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager) => mockSession(sessionManager));
  vi.mocked(resumeAgent).mockImplementation((_session, _prompt, callbacks) =>
    new Promise((_resolve, reject) => {
      callbacks?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }) as never,
  );
  expect(await manager.deliver(parent, "continue")).toBe("resumed");
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nested-ledger-"));
  // The ledger entries are written from the completion surface, so this manager needs one.
  manager = new AgentManager(() => {});
});

afterEach(async () => {
  await manager.dispose(false);
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createChildSession).mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe("nested ledger — placement", () => {
  it("a nested record's spawn and pause rewrite go into its parent's session file, never main's", async () => {
    const main = rootSession();
    // The parent's run is live while it spawns the child, as a real nested Agent call is.
    const { child, parentFile } = await pausedChild(main.pi);

    // Main's file names the run main spawned, and nothing the parent spawned — not even the pause rewrite.
    expect([...spawnsOf(main.sessionManager.getEntries()).keys()]).toHaveLength(1);
    expect(mentionsOf(main.sessionManager.getEntries(), child)).toEqual([]);

    // The parent's file carries the child's spawn, then the pause rewrite of it, dated at the pause.
    const writes = fileEntries(parentFile).filter((entry) => isOfType(entry, "subagent-spawned") && (entry.data as { id?: string }).id === child);
    expect(writes.map((entry) => (entry.data as { endedBy?: string }).endedBy)).toEqual([undefined, "pause"]);
    const pausedWrite = writes.at(-1)?.data as { pausedAt?: number } | undefined;
    expect(pausedWrite?.pausedAt).toBe(manager.getRecord(child)!.completedAt);
    // A pause writes no settle entry, here or anywhere else.
    expect(fileEntries(parentFile).filter((entry) => isOfType(entry, "subagents:record") && (entry.data as { id?: string }).id === child)).toEqual([]);
  });

  it("a resume and a settle of a nested run land in its parent's file, never main's", async () => {
    const main = rootSession();
    const { parent, child, parentFile } = await pausedChild(main.pi);

    // Continue the paused child as its parent does: the reopen reads its own file, and the run then completes. The
    // child's resume is its parent's alone (decision 3), so the parent runs again and carries that sender, not the UI's.
    await resumeParent(parent);
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager) => mockSession(sessionManager));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "continued" } as never);
    expect(await manager.deliver(child, "continue", { sender: { agentId: parent } })).toBe("resumed");
    await manager.getRecord(child)!.promise;

    const childMentions = mentionsOf(fileEntries(parentFile), child);
    expect(childMentions.some((entry) => isOfType(entry, "subagent-resumed"))).toBe(true);
    expect(childMentions.some((entry) => isOfType(entry, "subagents:record") && (entry.data as { status?: string }).status === "completed")).toBe(true);
    // Nothing for the child reached the root session, while the parent's own entries are there.
    expect(mentionsOf(main.sessionManager.getEntries(), child)).toEqual([]);
    expect(mentionsOf(main.sessionManager.getEntries(), parent).length).toBeGreaterThan(0);
  });

  it("a parent's eviction takes its subtree's ledger with it: main's replay rebuilds no nested run", async () => {
    const main = rootSession();
    const { parent, child, parentFile, childFile } = await pausedChild(main.pi);

    await resumeParent(parent);
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager) => mockSession(sessionManager));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "continued" } as never);
    await manager.deliver(child, "continue", { sender: { agentId: parent } });
    await manager.getRecord(child)!.promise;
    // The pause ended with the child's run, so only the records keep the files now.
    expect(manager.getRecord(child)!.endedBy).toBeUndefined();
    // The parent ends too, so nothing keeps its subtree.
    manager.abort(parent);
    await manager.getRecord(parent)!.promise;

    // Delivered and read: the eviction takes the parent's subtree, and both files with it.
    for (const id of [parent, child]) Object.assign(manager.getRecord(id)!, { resultDelivered: true, resultConsumed: true });
    manager.clearCompleted();
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
    expect(existsSync(parentFile)).toBe(false);
    expect(existsSync(childFile)).toBe(false);

    // The restart replays main's ledger alone: neither run is in it any more.
    const replayed = replayAt(main.sessionManager.getEntries(), Date.now() + 60_000);
    expect(replayed.map((record) => record.id)).not.toContain(child);
    expect(replayed.map((record) => record.id)).not.toContain(parent);
  });

  it("keeps a settled parent and its file while a descendant is still settling, so the pause write lands", async () => {
    const main = rootSession();
    const parentSession = sessionWithFile();
    const childSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(main.pi, ctx, "general-purpose", "p", { description: "parent" });

    // A child whose run ends only when the test says so: the window between the parent's settle and the child's.
    let release = () => {};
    vi.mocked(runAgent).mockImplementationOnce((_ctx, _type, _prompt, opts) => {
      hostChild(opts, childSession.session);
      return new Promise((_resolve, reject) => {
        release = () => reject(new Error("aborted"));
      }) as never;
    });
    const child = manager.spawn(main.pi, ctx, "general-purpose", "c", { description: "child", parentAgentId: parent, depth: 2 });

    // The parent ends and pauses the child; the child's own settle is still pending, as a session switch can find it.
    await manager.getRecord(parent)!.promise;
    manager.clearCompleted();

    // The parent stays with its subtree, and its file stays for the pause write that resolves it at write time.
    expect(manager.getRecord(parent)).toBeDefined();
    expect(manager.getRecord(child)).toBeDefined();
    expect(existsSync(parentSession.file)).toBe(true);

    release();
    await manager.getRecord(child)!.promise?.catch(() => {});

    // The pause rewrite landed in the parent's file after all: the entry the removal would have dropped.
    const writes = fileEntries(parentSession.file).filter((entry) => isOfType(entry, "subagent-spawned") && (entry.data as { id?: string }).id === child);
    expect(writes.map((entry) => (entry.data as { endedBy?: string }).endedBy)).toEqual([undefined, "pause"]);

    // The child's run has ended, so the sweep now takes the subtree and both files: only a quit keeps a pause, so
    // the next process can rebuild it (#333).
    manager.clearCompleted();
    expect(manager.getRecord(parent)).toBeUndefined();
    expect(manager.getRecord(child)).toBeUndefined();
    expect(existsSync(parentSession.file)).toBe(false);
    expect(existsSync(childSession.file)).toBe(false);
  });

  it("a clean quit keeps a settled parent's file and the paused child's, so a restart can rebuild the pause", async () => {
    const main = rootSession();
    const { child, parentFile, childFile } = await pausedChild(main.pi);
    expect(manager.getRecord(child)).toMatchObject({ endedBy: "pause" });

    await manager.dispose(false);

    // Neither file goes: the parent's carries the child's open spawn entry, and the child's is the transcript its
    // parent's resume reopens. Main's ledger names no nested run, so the parent's file is the only place either lives.
    expect(existsSync(parentFile)).toBe(true);
    expect(existsSync(childFile)).toBe(true);
    expect(mentionsOf(main.sessionManager.getEntries(), child)).toEqual([]);
  });

  it("a clean quit still unlinks the file of a parent that owed nothing", async () => {
    const parentSession = sessionWithFile();
    resolvedRun(parentSession.session);
    const parent = manager.spawn(barePi, ctx, "general-purpose", "p", { description: "parent" });
    await manager.getRecord(parent)!.promise;

    await manager.dispose(false);

    expect(existsSync(parentSession.file)).toBe(false);
  });

  it("a paused child replays with its pause time as its end, not with the replay's clock", async () => {
    const { child, parentFile } = await pausedChild();
    const pausedAt = manager.getRecord(child)!.completedAt!;
    const now = pausedAt + 3_600_000;

    const [recovered] = replayAt(fileEntries(parentFile), now);

    expect(recovered).toMatchObject({ id: child, endedBy: "pause" });
    expect(recovered?.completedAt).toBe(pausedAt);
    expect(recovered?.completedAt).not.toBe(now);
    // Its parent's file is the only place this run's ledger lives, so the pause time came from its own rewrite.
    expect(recovered?.pausedBy).toBeUndefined();
  });
});
