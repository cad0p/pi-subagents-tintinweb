/**
 * crash-recovery.test.ts — session_start recovery of the runs a crash
 * interrupted, end to end: the one notification, the settles that keep a
 * reopen quiet, the crash-loop guard, the same-process rule, shutdown stops
 * recovered the same way, resume with the crash or shutdown note, and nested runs reported at their parent's resume.
 *
 * The parent session file is written by hand and appendEntry appends to it, so
 * the ledger the recovery replays is the file a real session would leave behind.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  createChildSession: vi.fn(async (_settings: unknown, sessionManager: unknown) => childSession(sessionManager)),
}));

import { setQuietMs } from "../src/agent-manager.js";
import { assertAgentName } from "../src/agent-name.js";
import { attachSessionLifecycle, type ChildSessionSettings, createChildSession, resumeAgent, runAgent } from "../src/agent-runner.js";
import { runInChildSessionContext } from "../src/child-context.js";
import subagentsExtension from "../src/index.js";
import { spawnedEntry } from "../src/ledger.js";
import type { AgentRecord } from "../src/types.js";
import { agentIdOf, MANAGER_KEY, makePi, pendingRun, spawnCtx } from "./helpers/subagents-harness.js";

setQuietMs(20);

const DEAD_PID = deadPid();
const NOTE = "interrupted twice by a crash; ask the user before resuming";

/** A pid that exited a moment ago: no process holds it. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  if (pid === undefined) throw new Error("could not spawn a child to obtain a dead pid");
  return pid;
}

/** A child session; a reopen hands its own session manager back, as the real session does. */
function childSession(sessionManager?: unknown): AgentSession {
  return {
    abort: vi.fn(async () => {}),
    extensionRunner: { emit: vi.fn(async () => {}) },
    dispose: vi.fn(),
    prompt: vi.fn(async () => {}),
    sessionId: "child-session-id",
    messages: [],
    subscribe: () => () => {},
    isStreaming: false,
    agent: { state: { isStreaming: false }, hasQueuedMessages: () => false },
    clearQueue: () => ({ steering: [], followUp: [] }),
    sendCustomMessage: vi.fn(async () => {}),

    sessionManager: sessionManager ?? { getSessionId: () => "child-session-id", getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] },
  } as unknown as AgentSession;
}

let tmpDir: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-crash-recovery-"));
  mkdirSync(join(tmpDir, ".pi"), { recursive: true });
  prevCwd = process.cwd();
  process.chdir(tmpDir);
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tmpDir, "agent");
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  process.chdir(prevCwd);
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

/** A session file header followed by the given entries. */
function writeSession(file: string, entries: object[] = []): void {
  const header = { type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd: tmpDir };
  writeFileSync(file, [header, ...entries].map((line) => JSON.stringify(line)).join("\n") + "\n");
}

/** The child session files a run leaves behind: a header only, so each one opens. */
function writeChildFiles(...ids: string[]): void {
  for (const id of ids) writeSession(join(tmpDir, `${id}.jsonl`));
}

function custom(customType: string, data: object) {
  return { type: "custom", id: randomUUID().slice(0, 8), parentId: null, timestamp: new Date().toISOString(), customType, data };
}

/** A `subagent-spawned` entry for a run owned by `pid`; its child session file is `${id}.jsonl` unless overridden. */
function spawned(id: string, pid: number, extra: Record<string, unknown> = {}) {
  return custom("subagent-spawned", {
    v: 1,
    id,
    type: "general-purpose",
    description: `task ${id}`,
    sessionFile: join(tmpDir, `${id}.jsonl`),
    persistSession: false,
    spawnedAt: Date.now() - 60_000,
    ownerPid: pid,
    ...extra,
  });
}

/** A session file line after the header; custom entries carry `customType` and `data`. */
interface Entry {
  type: string;
  customType?: string;
  data?: { id?: string; status?: string; shutdown?: boolean };
}

function entriesOf(file: string): Entry[] {
  return readFileSync(file, "utf-8").trim().split("\n").slice(1).map((line) => JSON.parse(line) as Entry);
}

/** Ids of the runs the file settled as interrupted. */
function interruptedSettles(file: string): string[] {
  return entriesOf(file)
    .filter((e) => e.customType === "subagents:record" && e.data?.status === "interrupted")
    .map((e) => e.data?.id ?? "")
    .sort();
}

/** Registers the extension with `file` as the root session: appendEntry writes into it. */
function boot(file: string) {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  const made = makePi();
  made.pi.appendEntry.mockImplementation((customType: string, data: object) => appendFileSync(file, `${JSON.stringify(custom(customType, data))}\n`));
  subagentsExtension(made.pi);
  return made;
}

/** The session_start context: spawnCtx with the real session file opened. */
function startup(made: ReturnType<typeof makePi>, file: string, modelRegistry?: Record<string, unknown>) {
  const ctx = { ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir), ...(modelRegistry ? { modelRegistry } : {}) };
  return made.lifecycle.get("session_start")({ reason: "startup" }, ctx);
}

const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));

describe("crash recovery — startup report", () => {
  it("reports two interrupted runs in one turn-taking notification and settles both", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("a1", DEAD_PID), spawned("a2", DEAD_PID), spawned("live", process.ppid)]);
    writeChildFiles("a1", "a2");
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("a1");
    expect(message.content).toContain("a2");
    expect(message.content).not.toContain("live");
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["a1", "a2"]));
  });

  it("names a run whose transcript is gone with its file, offers it no resume, and reports it once", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("kept", DEAD_PID), spawned("gone", DEAD_PID)]);
    // gone's session file was deleted: a resume could only fail.
    writeChildFiles("kept");
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    // The run that can be resumed still takes the turn.
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("2 subagents were interrupted by a crash: kept (task kept), gone (task gone)");
    expect(message.content).toContain(`1 subagent cannot be resumed, because its session file is missing or unreadable: gone (task gone) at ${join(tmpDir, "gone.jsonl")}. Nothing can continue it; whether to redo its work is the user's call.`);
    expect(message.content).toContain('Resume kept now: SendMessage({ to: "kept", message: "continue" })');
    expect(message.content).not.toContain('to: "gone"');
    // Reported once, like any recovered run: its settle closes it.
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["gone", "kept"]));
    const again = boot(file);
    await startup(again, file);
    await quiet();
    expect(again.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("takes no turn when no recovered run has a transcript to resume from", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("gone", DEAD_PID)]);
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain(`gone (task gone) at ${join(tmpDir, "gone.jsonl")}`);
    expect(message.content).not.toContain("SendMessage(");
  });

  it("restores a recovered run's name, restores none for an older entry, and refuses another holder", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("n1", DEAD_PID, { name: "audit" }), spawned("n2", DEAD_PID)]);
    writeChildFiles("n1", "n2");
    const made = boot(file);

    await startup(made, file);

    const registry = (globalThis as Record<symbol, { getRecord?: (id: string) => AgentRecord | undefined; listAgents?: () => AgentRecord[] } | undefined>)[MANAGER_KEY];
    expect(registry?.getRecord?.("n1")?.name).toBe("audit");
    expect(registry?.getRecord?.("n2")?.name).toBeUndefined();
    expect(() => assertAgentName("audit", registry?.listAgents?.() ?? [])).toThrow(/already used by agent audit/);
  });

  it("shows the interrupted rows at reopen, before any tool has run", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("r1", DEAD_PID)]);
    writeChildFiles("r1");
    const made = boot(file);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), onTerminalInput: vi.fn(() => () => {}) };
    const ctx = { ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir), hasUI: true, ui };

    await made.lifecycle.get("session_start")({ reason: "startup" }, ctx);

    const keys = ui.setWidget.mock.calls.filter(([, content]) => content !== undefined).map(([key]) => key);
    expect(keys).not.toContain("agents");
    expect(keys).toContain("fleet");
    const factory = ui.setWidget.mock.calls.filter(([key, content]) => key === "fleet" && typeof content === "function").at(-1)?.[1];
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    expect(factory({ terminal: { columns: 120 }, requestRender: () => {} }, theme).render(120).join("\n")).toContain("task r1");
  });

  it("reports nothing on a reopen after the report settled the runs", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("b1", DEAD_PID)]);
    writeChildFiles("b1");
    const first = boot(file);
    await startup(first, file);
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["b1"]));

    const second = boot(file);
    await startup(second, file);
    await quiet();

    expect(second.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("does not report a run whose owner pid is alive", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("alive", process.ppid)]);
    const made = boot(file);

    await startup(made, file);
    await quiet();

    expect(made.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("does not recover on a reload: a reload's live runs are handed over, not reported as crashed", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("rl", DEAD_PID)]);
    writeChildFiles("rl");
    const made = boot(file);

    await made.lifecycle.get("session_start")({ reason: "reload" }, { ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir) });
    await quiet();

    expect(made.pi.sendMessage).not.toHaveBeenCalled();
    expect(interruptedSettles(file)).toEqual([]);
  });

  it("a child activation recovers nothing: the root activation owns the crash report", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("kid", DEAD_PID)]);
    writeChildFiles("kid");
    const child = makePi();
    child.pi.appendEntry.mockImplementation((customType: string, data: object) => appendFileSync(file, `${JSON.stringify(custom(customType, data))}\n`));
    runInChildSessionContext(() => subagentsExtension(child.pi));

    await child.lifecycle.get("session_start")({ reason: "startup" }, { ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir) });
    await quiet();

    expect(child.pi.sendMessage).not.toHaveBeenCalled();
    expect(interruptedSettles(file)).toEqual([]);
  });

  it("recovers a run owned by this pid when this process no longer holds it (F4)", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("mine", process.pid)]);
    writeChildFiles("mine");
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    expect(made.pi.sendMessage.mock.calls[0][0].content).toContain("mine");
  });

  it("asks the user instead of taking a turn when a run was interrupted twice", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("loop");
    writeSession(file, [
      spawned("loop", DEAD_PID),
      custom("subagents:record", { id: "loop", status: "interrupted" }),
      custom("subagent-resumed", { v: 1, id: "loop", ownerPid: DEAD_PID }),
    ]);
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain(NOTE);
    expect(message.content).not.toContain("SendMessage(");
    // Even the crash-loop record is resumable on request, just not autonomously.
    expect(message.content).toContain("SendMessage to any of them with a real instruction resumes it from its transcript first, and its answer says so.");
  });

  it("tells the main agent to resume a first interruption itself with SendMessage, naming its id", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("first");
    writeSession(file, [spawned("first", DEAD_PID)]);
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message] = made.pi.sendMessage.mock.calls[0];
    expect(message.content).toContain('Resume first now: SendMessage({ to: "first", message: "continue" }) without asking the user');
    expect(message.content).toContain("SendMessage to any of them with a real instruction resumes it from its transcript first, and its answer says so.");
    expect(message.content).not.toContain(NOTE);
  });

  it("names only the first interruption in a mixed batch as resumable; the crash loop keeps its note", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("loop", "fresh");
    writeSession(file, [
      spawned("loop", DEAD_PID),
      custom("subagents:record", { id: "loop", status: "interrupted" }),
      custom("subagent-resumed", { v: 1, id: "loop", ownerPid: DEAD_PID }),
      spawned("fresh", DEAD_PID),
    ]);
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain('SendMessage({ to: "fresh", message: "continue" })');
    expect(message.content).not.toContain('to: "loop"');
    expect(message.content).toContain(NOTE);
  });

  it("a normal completion batched with a crash loop still wakes the main agent; the loop keeps its note", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("loop");
    writeSession(file, [
      spawned("loop", DEAD_PID),
      custom("subagents:record", { id: "loop", status: "interrupted" }),
      custom("subagent-resumed", { v: 1, id: "loop", ownerPid: DEAD_PID }),
    ]);
    const made = boot(file);
    vi.mocked(runAgent).mockResolvedValue({ responseText: "fresh result", session: childSession(), aborted: false, steered: false });

    await startup(made, file);
    // A run this process spawns completes inside the same hold window, so it joins the crash batch.
    await made.tools.get("Agent").execute("tc-fresh", { prompt: "go", description: "fresh task", subagent_type: "general-purpose" }, undefined, undefined, spawnCtx(tmpDir));

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    await quiet();
    expect(made.pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("fresh task");
    expect(message.content).toContain(NOTE);
  });

  it("settles a crash report that the RPC consume marks read inside the hold window; a reopen reports nothing", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("held");
    writeSession(file, [spawned("held", DEAD_PID)]);
    const made = boot(file);

    await startup(made, file);
    // The bus registers on session_start; a caller that already showed the model the result marks it read.
    await made.busHandlers.get("subagents:rpc:consume")!({ requestId: "consume-held", agentId: "held" });

    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["held"]));
    await quiet();
    expect(made.pi.sendMessage).not.toHaveBeenCalled();

    const reopened = boot(file);
    await startup(reopened, file);
    await quiet();
    expect(reopened.pi.sendMessage).not.toHaveBeenCalled();
  });

  /** A run that starts and never settles: the fixture the shutdown tests stop. */
  async function unendingRun(file: string) {
    const childFile = join(tmpDir, "stop.jsonl");
    writeSession(file);
    // What the run wrote before the quit: the resume must reopen this transcript, not a fresh one.
    writeSession(childFile, [custom("before-quit", { step: 1 })]);
    vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, opts) => {
      const session = childSession();
      session.sessionManager.getSessionFile = () => childFile;
      opts.onChildSettings?.({ effectiveCwd: tmpDir });
      opts.onSessionCreated?.(session, attachSessionLifecycle(session));
      return new Promise(() => {});
    });
    const made = boot(file);
    const spawn = await made.tools.get("Agent").execute("tc-stop", { prompt: "go", description: "stop me", subagent_type: "general-purpose" }, undefined, undefined, spawnCtx(tmpDir));
    const id = agentIdOf(spawn);
    await vi.waitFor(() => expect(entriesOf(file).some((e) => e.customType === "subagent-spawned" && e.data?.id === id)).toBe(true));
    return { made, id };
  }

  it("recovers a run the quit stopped like a crashed one: its file kept, a visible turn-taking notice, then a resume", async () => {
    const file = join(tmpDir, "parent.jsonl");
    const { made, id } = await unendingRun(file);

    await made.lifecycle.get("session_shutdown")({ reason: "quit" }, spawnCtx(tmpDir));

    const settle = entriesOf(file).find((e) => e.customType === "subagents:record");
    expect(settle?.data).toMatchObject({ status: "stopped", shutdown: true });
    // The quit disposed the manager while the run was unwinding: its transcript stays for the resume.
    expect(existsSync(join(tmpDir, "stop.jsonl"))).toBe(true);

    const reopened = boot(file);
    await startup(reopened, file);
    await vi.waitFor(() => expect(reopened.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = reopened.pi.sendMessage.mock.calls[0];
    expect(message).toMatchObject({ customType: "subagent-notification", display: true });
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain(`1 subagent was stopped when pi shut down: ${id} (stop me)`);
    expect(message.content).toContain(`SendMessage({ to: "${id}", message: "continue" }) without asking the user`);
    expect(message.content).not.toContain("crash");
    // Recovered, not noticed: no marker, and the delivery settle keeps a later reopen quiet.
    expect(entriesOf(file).some((e) => e.customType === "subagent-shutdown-notice")).toBe(false);
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual([id]));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });

    const sent = await reopened.tools.get("SendMessage").execute("tc-cont", { to: id, message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    expect(sent.details).toEqual({ sendOutcome: "resumedAfterCrash" });
    expect(sent.content[0].text).not.toContain("crash");
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt).toMatch(/^<cross-session-message from="main">\ncontinue\n<\/cross-session-message>\n\nYou were stopped when pi shut down\. /);
    expect(prompt).not.toContain("crash");
    expect(prompt).toContain("continue");
    const resumed = vi.mocked(resumeAgent).mock.calls[0][0] as AgentSession;
    expect(resumed.sessionManager.getSessionFile()).toBe(join(tmpDir, "stop.jsonl"));
    expect(resumed.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === "before-quit")).toBe(true);
    // #310: the resume marks the session as a subagent's, once, in a file that predates the entry.
    const roleEntries = resumed.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "subagents:role");
    expect(roleEntries).toHaveLength(1);
    expect((roleEntries[0] as { data: unknown }).data).toMatchObject({ v: 1, role: "subagent", id, type: "general-purpose", depth: 1 });
  });

  it("a reopen after the recovery was delivered reports the shutdown stop no more", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("q1", DEAD_PID), custom("subagents:record", { id: "q1", status: "stopped", shutdown: true })]);
    writeChildFiles("q1");
    const first = boot(file);
    await startup(first, file);
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["q1"]));

    const second = boot(file);
    await startup(second, file);
    await quiet();

    expect(second.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("the recovery notification names a recovered shutdown stop as one, not as a crash", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("g1", DEAD_PID), custom("subagents:record", { id: "g1", status: "stopped", shutdown: true })]);
    writeChildFiles("g1");
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const text = made.pi.sendMessage.mock.calls[0][0].content as string;
    expect(text).toContain("1 subagent was stopped when pi shut down: g1 (task g1)");
    expect(text).not.toContain("crash");
  });

  it("names each cause in a batch with a crashed run and a stopped one", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("c1", DEAD_PID), spawned("s1", DEAD_PID), custom("subagents:record", { id: "s1", status: "stopped", shutdown: true })]);
    writeChildFiles("c1", "s1");
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const content = made.pi.sendMessage.mock.calls[0][0].content;
    expect(content).toContain("1 subagent was interrupted by a crash: c1 (task c1)");
    expect(content).toContain("1 subagent was stopped when pi shut down: s1 (task s1)");
    expect(content).toContain('SendMessage({ to: "c1", message: "continue" }), SendMessage({ to: "s1", message: "continue" })');
  });

  it("holds a shutdown stop for the user when the policy resumes nothing, without calling it a crash", async () => {
    writeFileSync(join(tmpDir, ".pi", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 0 }));
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("h1", DEAD_PID), custom("subagents:record", { id: "h1", status: "stopped", shutdown: true })]);
    writeChildFiles("h1");
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain("h1: ask the user before resuming");
    expect(message.content).not.toContain("crash");
  });

  it("keeps a stop an older release already noticed closed: no recovery, no second notice", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [
      spawned("old", DEAD_PID),
      custom("subagents:record", { id: "old", status: "stopped", shutdown: true }),
      custom("subagent-shutdown-notice", { v: 1, ids: ["old"], stops: [{ id: "old", description: "task old" }] }),
    ]);
    writeChildFiles("old");
    const made = boot(file);

    await startup(made, file);
    await quiet();

    expect(made.pi.sendMessage).not.toHaveBeenCalled();
    expect(interruptedSettles(file)).toEqual([]);
  });

  /** The settle `abortAll` writes for a run the quit stopped while it was queued: no spawn entry before it. */
  const queuedStop = (id = "never") => custom("subagents:record", { id, type: "general-purpose", description: "queued task", status: "stopped", shutdown: true });

  it("tells the main agent, in a visible turn, to start again a run the quit stopped before it started; once", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [queuedStop()]);
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message).toMatchObject({ customType: "subagent-notification", display: true });
    expect(message.content).toContain("1 subagent was stopped when pi shut down, before its transcript was saved: never (general-purpose: queued task)");
    expect(message.content).toContain("no transcript, so SendMessage cannot resume it");
    expect(message.content).toContain("start it again now with a new Agent call of the same subagent_type and prompt, without asking the user");
    // The exactly-once marker, flagged so the entry renderer draws no dim copy of this visible message.
    expect(entriesOf(file).filter((e) => e.customType === "subagent-shutdown-notice").map((e) => e.data)).toEqual([{ v: 1, ids: ["never"], visible: true }]);
    const again = boot(file);
    await startup(again, file);
    await quiet();
    expect(again.pi.sendMessage).not.toHaveBeenCalled();
  });

  // held-notice-e2e.test.ts proves, through a real session, that these options draw and save the message at once.
  it("holds a run that never started for the user when the policy resumes nothing: visible and saved now, no turn", async () => {
    writeFileSync(join(tmpDir, ".pi", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 0 }));
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [queuedStop()]);
    const made = boot(file);

    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    // No `deliverAs: "nextTurn"`: pi keeps that in memory until a user message, and a quit loses it.
    expect(options).toEqual({ triggerTurn: false });
    expect(message.display).toBe(true);
    expect(message.content).toContain("Ask the user before starting it again with a new Agent call of the same subagent_type and prompt.");
  });

  it("names a run that never started in the same notification as a recovered one", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("h1", DEAD_PID), custom("subagents:record", { id: "h1", status: "stopped", shutdown: true }), queuedStop()]);
    writeChildFiles("h1");
    const made = boot(file);

    await startup(made, file);
    await quiet();

    expect(made.pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("1 subagent was stopped when pi shut down: h1 (task h1)");
    expect(message.content).toContain("1 subagent was stopped when pi shut down, before its transcript was saved: never");
  });

  it("still names a run that never started when the recovered run beside it is consumed inside the hold window", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeChildFiles("held");
    writeSession(file, [spawned("held", DEAD_PID), queuedStop()]);
    const made = boot(file);

    await startup(made, file);
    await made.busHandlers.get("subagents:rpc:consume")!({ requestId: "consume-held", agentId: "held" });

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message] = made.pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("1 subagent was stopped when pi shut down, before its transcript was saved: never");
    expect(message.content).not.toContain("held (task held)");
  });

  it("names no run that settled before the shutdown: a completion or a user stop is not a shutdown stop", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [
      spawned("done", DEAD_PID),
      custom("subagents:record", { id: "done", status: "completed" }),
      spawned("stopped", DEAD_PID),
      custom("subagents:record", { id: "stopped", status: "stopped" }),
    ]);
    const made = boot(file);

    await startup(made, file);
    await quiet();

    expect(made.pi.sendMessage).not.toHaveBeenCalled();
  });

  /** Each entry's parent is the one before it, as pi chains a session: a branch then walks the whole path. */
  const chained = <T extends { id: string; parentId: string | null }>(entries: T[]) => entries.map((e, i) => ({ ...e, parentId: i === 0 ? null : entries[i - 1].id }));

  /** The two ways pi forks a session: `/fork` copies the branch to an entry, `pi --fork` copies the whole file. */
  const forks: [string, (file: string) => string][] = [
    ["/fork", (file) => {
      const source = SessionManager.open(file, tmpDir, tmpDir);
      return String(source.createBranchedSession(String(source.getLeafId())));
    }],
    ["pi --fork", (file) => String(SessionManager.forkFrom(file, tmpDir, tmpDir).getSessionFile())],
  ];

  it.each(forks)("a %s fork recovers none of the runs it copied: the source session owns them, a quit's or a crash's", async (_how, fork) => {
    const file = join(tmpDir, "parent.jsonl");
    // A user message: pi writes a branched session file only once its path holds a conversation.
    const prompt = { type: "message", id: randomUUID().slice(0, 8), parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "go", timestamp: Date.now() } };
    writeSession(file, chained([
      prompt,
      spawned("fs", DEAD_PID),
      custom("subagents:record", { id: "fs", status: "stopped", shutdown: true }),
      spawned("fc", DEAD_PID),
      queuedStop("fq"),
    ]));
    writeChildFiles("fs", "fc");
    const forked = fork(file);

    const inFork = boot(forked);
    await startup(inFork, forked);
    await quiet();
    expect(inFork.pi.sendMessage).not.toHaveBeenCalled();
    expect(interruptedSettles(forked)).toEqual([]);

    const inSource = boot(file);
    await startup(inSource, file);
    await vi.waitFor(() => expect(inSource.pi.sendMessage).toHaveBeenCalledTimes(1));
    const content = inSource.pi.sendMessage.mock.calls[0][0].content;
    expect(content).toContain("1 subagent was interrupted by a crash: fc (task fc)");
    expect(content).toContain("1 subagent was stopped when pi shut down: fs (task fs)");
    expect(content).toContain("before its transcript was saved: fq");
  });

  it("a fork recovers a run it spawned itself after the fork", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("copied", DEAD_PID)]);
    writeChildFiles("copied", "own");
    const forked = String(SessionManager.forkFrom(file, tmpDir, tmpDir).getSessionFile());
    appendFileSync(forked, `${JSON.stringify({ ...spawned("own", DEAD_PID), timestamp: new Date(Date.now() + 1_000).toISOString() })}\n`);
    const made = boot(forked);

    await startup(made, forked);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const content = made.pi.sendMessage.mock.calls[0][0].content;
    expect(content).toContain("own (task own)");
    expect(content).not.toContain("copied");
  });

  it("posts nothing on a clean start with nothing running", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file);
    const made = boot(file);

    await startup(made, file);
    await quiet();

    expect(made.pi.sendMessage).not.toHaveBeenCalled();
  });
});

/** A message line of a child session file, as pi writes one. */
function messageEntry(id: string, role: "user" | "assistant", extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role, content: [{ type: "text", text: id }], timestamp: Date.now(), ...extra },
  };
}

describe("crash recovery — resume", () => {
  // #264: the resume and the recovered record's display follow the CHILD'S SESSION, not the spawn
  // model the ledger recorded — a view pick made while the run was live lives in the file.
  it("resumes an interrupted run with the crash note and its session's last model", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("res", DEAD_PID, { model: "faux/model" })]);
    // The transcript: the ledger names the spawn model, the file names the switch the run made.
    writeSession(join(tmpDir, "res.jsonl"), [
      messageEntry("m1", "user"),
      messageEntry("m2", "assistant", { provider: "faux", model: "model" }),
      { type: "model_change", id: "mc1", parentId: "m2", timestamp: new Date().toISOString(), provider: "faux", modelId: "other" },
    ]);
    const made = boot(file);
    // A model object for both pairs, so the assertion names the lookup and is not satisfied by undefined.
    const findModel = vi.fn((provider: string, id: string) => ({ provider, id, name: id }));
    await startup(made, file, { find: findModel, getAvailable: vi.fn(() => []) });
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });

    // The recovered display is seeded from the file before any resume (the discriminating check: on
    // main this reads the ledger's "faux/model").
    expect(handle().getRecord("res")?.invocation?.modelId).toBe("faux/other");

    const sent = await made.tools.get("SendMessage").execute("tc-resume", { to: "res", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    // The tool answer says the run was interrupted, not that it had finished.
    expect(sent.details).toEqual({ sendOutcome: "resumedAfterCrash" });
    expect(sent.content[0].text).toContain("Agent res was interrupted; resumed it from its transcript with a note on what interrupted it");
    expect(sent.content[0].text).not.toContain("had finished");
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as string;
    expect(prompt).toMatch(/^<cross-session-message from="main">\ncontinue\n<\/cross-session-message>\n\nYou were interrupted by a crash\. /);
    expect(prompt).toContain("continue");
    // D8: the ledger's spawn pair is never resolved any more — the file's pair is (for the display).
    expect(findModel).not.toHaveBeenCalledWith("faux", "model");
    expect(findModel).toHaveBeenCalledWith("faux", "other");
    // The resume requests no selection: pi restores the session's own.
    const settings = vi.mocked(createChildSession).mock.calls.at(-1)?.[0] as ChildSessionSettings;
    expect(settings.model).toBeUndefined();
    expect(settings.thinkingLevel).toBeUndefined();
    expect(entriesOf(file).some((e) => e.customType === "subagent-resumed" && e.data?.id === "res")).toBe(true);
  });

  // The level a view wrote is a thinking_level_change entry in the child's file, and the recovered
  // record's display follows it ("off" included) — the resume itself is pi's restore.
  it("seeds a recovered run's level from its session file, off included", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("off1", DEAD_PID, { thinking: "max" })]);
    writeSession(join(tmpDir, "off1.jsonl"), [
      messageEntry("m1", "user"),
      { type: "thinking_level_change", id: "tl1", parentId: "m1", timestamp: new Date().toISOString(), thinkingLevel: "off" },
    ]);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });
    vi.mocked(createChildSession).mockClear();

    // The display follows the file, not the ledger's spawn level.
    expect(handle().getRecord("off1")?.invocation?.thinking).toBe("off");

    await made.tools.get("SendMessage").execute("tc-off", { to: "off1", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const settings = vi.mocked(createChildSession).mock.calls.at(-1)?.[0] as ChildSessionSettings;
    // No level is requested: the session's own "off" is what pi restores.
    expect(settings.thinkingLevel).toBeUndefined();
  });

  // Negative control for the seeding above: an unreadable child file keeps the ledger's invocation.
  it("keeps the ledger's invocation when the child's session file cannot be read", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("gone", DEAD_PID, { model: "faux/model", thinking: "low" })]);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    expect(handle().getRecord("gone")?.invocation).toMatchObject({ modelId: "faux/model", requestedThinking: "low" });
    expect(handle().getRecord("gone")?.invocation?.thinking).toBeUndefined();
  });

  // §7: pi's restore warning reaches the parent model through the tool text of the resume that
  // caused it — the one place it can learn its child woke on another model.
  it("reports pi's restore warning in the SendMessage result", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("warn", DEAD_PID)]);
    writeSession(join(tmpDir, "warn.jsonl"));
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager, opts) => {
      opts?.onModelFallback?.("Could not restore model faux/model. Using faux/other");
      return childSession(sessionManager);
    });

    const sent = await made.tools.get("SendMessage").execute("tc-warn", { to: "warn", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    expect(sent.content[0].text).toContain("Warning: Could not restore model faux/model. Using faux/other");
  });

  // F2: the notification's display copy is single-line sanitized; the tool text stays raw, as the
  // model-facing copy. The provider/model ids come from the session file, so a control sequence
  // must not reach the terminal.
  it("sanitizes the restore warning it notifies and leaves the tool text raw", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("esc", DEAD_PID)]);
    writeSession(join(tmpDir, "esc.jsonl"));
    const made = boot(file);
    const ui = { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn(), onTerminalInput: vi.fn(() => () => {}) };
    await made.lifecycle.get("session_start")({ reason: "startup" }, {
      ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir), hasUI: true, ui,
    });
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });
    const warning = "Could not restore model acme/\u001b[31mevil\u001b[0m\nusing acme/other";
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager, opts) => {
      opts?.onModelFallback?.(warning);
      return childSession(sessionManager);
    });

    const sent = await made.tools.get("SendMessage").execute("tc-esc", { to: "esc", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    const notice = ui.notify.mock.calls.map((call) => String(call[0])).find((text) => text.includes("Could not restore model"));
    expect(notice).toBe("Agent esc: Could not restore model acme/evil using acme/other");
    // The model-facing copy is not a terminal line: it keeps the raw text.
    expect(sent.content[0].text).toContain(`Warning: ${warning}`);
  });

  // r2 F4 / review r1 F3: a warning a delivery recorded but no tool read (the viewer's path) must
  // not leak into a later SendMessage. The record resettles first, so the later delivery takes a
  // fresh reopen — the only outcome that reads the stored warning.
  it("never carries an unread restore warning into a later delivery", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("leak", DEAD_PID)]);
    writeSession(join(tmpDir, "leak.jsonl"));
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager, opts) => {
      opts?.onModelFallback?.("Could not restore model faux/model. Using faux/other");
      return childSession(sessionManager);
    });

    // The viewer's delivery: `steer` is `deliver` plus its steered report (agent-manager.ts), and
    // no tool text carries what the reopen said.
    const impl = (globalThis as Record<symbol, { root(): { manager: { deliver(id: string, text: string): Promise<unknown> } } }>)[Symbol.for("pi-subagents:impl")];
    expect(await impl.root().manager.deliver("leak", "continue")).toBe("resumedAfterCrash");

    // Let the resumed turn settle, so the next delivery reopens instead of steering.
    await handle().getRecord("leak")!.promise;

    const sent = await made.tools.get("SendMessage").execute("tc-leak", { to: "leak", message: "more" }, undefined, undefined, spawnCtx(tmpDir));
    expect(sent.details).toEqual({ sendOutcome: "resumed" });
    expect(sent.content[0].text).not.toContain("Warning:");
  });

  // Negative control for the "once" rule: a clean reopen of the same record warns about nothing.
  it("does not repeat a delivered restore warning on the next resume", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("repeat", DEAD_PID)]);
    writeSession(join(tmpDir, "repeat.jsonl"));
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });
    vi.mocked(createChildSession).mockImplementationOnce(async (_settings, sessionManager, opts) => {
      opts?.onModelFallback?.("Could not restore model faux/model. Using faux/other");
      return childSession(sessionManager);
    });

    const first = await made.tools.get("SendMessage").execute("tc-first", { to: "repeat", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));
    expect(first.content[0].text).toContain("Warning: Could not restore model");
    // Let the resumed turn settle so the record is resumable again.
    await handle().getRecord("repeat")!.promise;

    const second = await made.tools.get("SendMessage").execute("tc-second", { to: "repeat", message: "again" }, undefined, undefined, spawnCtx(tmpDir));
    // A clean reopen: nothing new to warn about, and nothing carried over.
    expect(second.details).toEqual({ sendOutcome: "resumed" });
    expect(second.content[0].text).not.toContain("Warning:");
  });
  it("reports a nested interrupted run at its parent's resume, not at startup", async () => {
    const parentFile = join(tmpDir, "p.jsonl");
    const nestedFile = join(tmpDir, "nested-p.jsonl");
    writeSession(nestedFile, [spawned("nest-c", DEAD_PID, { parentId: "nest-p", sessionFile: join(tmpDir, "c.jsonl") })]);
    writeChildFiles("c");
    writeSession(parentFile, [spawned("nest-p", DEAD_PID, { sessionFile: nestedFile })]);
    const made = boot(parentFile);
    await startup(made, parentFile);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    expect(made.pi.sendMessage.mock.calls[0][0].content).not.toContain("nest-c");
    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));

    await made.tools.get("SendMessage").execute("tc-nest", { to: "nest-p", message: "go" }, undefined, undefined, spawnCtx(tmpDir));

    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const parentSession = vi.mocked(resumeAgent).mock.calls[0][0] as unknown as { sendCustomMessage: ReturnType<typeof vi.fn> };
    await vi.waitFor(() => expect(parentSession.sendCustomMessage).toHaveBeenCalled());
    expect(parentSession.sendCustomMessage.mock.calls[0][0].content).toContain("nest-c");
    expect(interruptedSettles(nestedFile)).toEqual(["nest-c"]);
    expect(made.pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  // #371: how a nested run is restored is its parent's folder's call — not the child's `cwd`, and not main's folder.
  describe("nested restore notices read the parent's folder policy", () => {
    /** A directory under `tmpDir` with its own `.pi/background-work.json` when `policy` is given. */
    function dirWith(name: string, policy?: object): string {
      const dir = join(tmpDir, name);
      mkdirSync(join(dir, ".pi"), { recursive: true });
      if (policy) writeFileSync(join(dir, ".pi", "background-work.json"), JSON.stringify(policy));
      return dir;
    }

    /**
     * Main in `tmpDir` recovers parent `nest-p` (spawned with `parentCwd`) whose file holds `nested`; returns what its
     * resume delivers: the prompt, and the first nested notice once it lands when `awaitNotice` is set.
     */
    async function parentResume(parentCwd: string, nested: object[], awaitNotice = false): Promise<{ notice?: string; prompt: string }> {
      const parentFile = join(tmpDir, "p.jsonl");
      const nestedFile = join(tmpDir, "nested-p.jsonl");
      writeSession(nestedFile, nested);
      writeChildFiles("c");
      writeSession(parentFile, [spawned("nest-p", DEAD_PID, { sessionFile: nestedFile, cwd: parentCwd })]);
      const made = boot(parentFile);
      await startup(made, parentFile);
      await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
      vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
      await made.tools.get("SendMessage").execute("tc-nest", { to: "nest-p", message: "go" }, undefined, undefined, spawnCtx(tmpDir));
      await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
      const parentSession = vi.mocked(resumeAgent).mock.calls[0][0] as unknown as { sendCustomMessage: ReturnType<typeof vi.fn> };
      const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as unknown as string;
      if (awaitNotice) await vi.waitFor(() => expect(parentSession.sendCustomMessage).toHaveBeenCalled());
      return { notice: parentSession.sendCustomMessage.mock.calls[0]?.[0].content as string | undefined, prompt };
    }

    /** An interrupted child of `nest-p` whose recorded cwd is `childCwd`. */
    const crashedChild = (childCwd: string) => [spawned("nest-c", DEAD_PID, { parentId: "nest-p", sessionFile: join(tmpDir, "c.jsonl"), cwd: childCwd })];

    it("offers a crashed child's resume under the parent's folder although main's and the child's resume nothing", async () => {
      writeFileSync(join(tmpDir, ".pi", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 0 }));
      const { notice } = await parentResume(dirWith("lead"), crashedChild(dirWith("dev", { maxCrashRecoveries: 0 })), true);
      expect(notice).toContain('Resume nest-c now: SendMessage({ to: "nest-c", message: "continue" }) without asking the user');
      expect(notice).not.toContain("ask the user before resuming");
    });

    it("asks the user about a crashed child under the parent's folder although main's and the child's would resume", async () => {
      const { notice } = await parentResume(dirWith("lead", { maxCrashRecoveries: 0 }), crashedChild(dirWith("dev", { maxCrashRecoveries: 3 })), true);
      expect(notice).toContain("nest-c: interrupted once by a crash; ask the user before resuming");
      expect(notice).not.toContain("Resume nest-c now");
    });

    it("asks the user before restarting a run the quit stopped unsaved when the parent's folder resumes nothing, whatever main's says", async () => {
      const stopped = [custom("subagents:record", { id: "gq", type: "general-purpose", description: "queued task", status: "stopped", shutdown: true })];
      const { prompt } = await parentResume(dirWith("lead", { maxCrashRecoveries: 0 }), stopped);
      expect(prompt).toContain("Ask the user before starting it again with a new Agent call of the same subagent_type and prompt.");
      expect(prompt).not.toContain("without asking the user");
    });

    it("restarts a run the quit stopped unsaved without asking when the parent's folder allows it, whatever main's says", async () => {
      writeFileSync(join(tmpDir, ".pi", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 0 }));
      const stopped = [custom("subagents:record", { id: "gq", type: "general-purpose", description: "queued task", status: "stopped", shutdown: true })];
      const { prompt } = await parentResume(dirWith("lead"), stopped);
      expect(prompt).toContain("If the work is still needed, start it again now with a new Agent call of the same subagent_type and prompt, without asking the user.");
    });
  });

  it("reports a nested run the quit stopped at its parent's resume, as stopped at shutdown, whatever its owner", async () => {
    const parentFile = join(tmpDir, "p.jsonl");
    const nestedFile = join(tmpDir, "nested-p.jsonl");
    // A live owner pid: the shutdown settle, not the owner check, says the run is not running.
    writeSession(nestedFile, [
      spawned("nest-s", process.ppid, { parentId: "nest-p", sessionFile: join(tmpDir, "s.jsonl") }),
      custom("subagents:record", { id: "nest-s", status: "stopped", shutdown: true }),
    ]);
    writeChildFiles("s");
    writeSession(parentFile, [spawned("nest-p", DEAD_PID, { sessionFile: nestedFile })]);
    const made = boot(parentFile);
    await startup(made, parentFile);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    expect(made.pi.sendMessage.mock.calls[0][0].content).not.toContain("nest-s");
    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));

    await made.tools.get("SendMessage").execute("tc-nest-s", { to: "nest-p", message: "go" }, undefined, undefined, spawnCtx(tmpDir));

    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const parentSession = vi.mocked(resumeAgent).mock.calls[0][0] as unknown as { sendCustomMessage: ReturnType<typeof vi.fn> };
    await vi.waitFor(() => expect(parentSession.sendCustomMessage).toHaveBeenCalled());
    const content = parentSession.sendCustomMessage.mock.calls[0][0].content as string;
    expect(content).toContain("1 subagent was stopped when pi shut down: nest-s (task nest-s)");
    expect(content).toContain('SendMessage({ to: "nest-s", message: "continue" })');
    expect(content).not.toContain("crash");
    expect(interruptedSettles(nestedFile)).toEqual(["nest-s"]);
  });

  it("names a depth-2 run the quit stopped before it started in its parent's resume note, once", async () => {
    const parentFile = join(tmpDir, "p.jsonl");
    const nestedFile = join(tmpDir, "nested-p.jsonl");
    // The queued grandchild's settle is in its parent's file, and no spawn entry precedes it: only `shutdownStops` sees it.
    writeSession(nestedFile, [custom("subagents:record", { id: "gq", type: "general-purpose", description: "queued task", status: "stopped", shutdown: true })]);
    writeSession(parentFile, [spawned("nest-p", DEAD_PID, { sessionFile: nestedFile })]);
    const made = boot(parentFile);

    await startup(made, parentFile);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    // Main is told to resume the parent, which is where the stopped run's prompt lives; it never had the prompt, so
    // the run is not in main's unstarted batch.
    expect(message.content).toContain('Resume nest-p now: SendMessage({ to: "nest-p", message: "continue" })');
    expect(message.content).not.toContain("gq");
    expect(message.content).not.toContain("before its transcript was saved");
    // Nothing is marked yet: the note has not been read.
    expect(entriesOf(nestedFile).filter((e) => e.customType === "subagent-shutdown-notice")).toEqual([]);

    // The parent's resume carries the note, and the marker that closes the stop lands in the file that recorded it.
    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
    await made.tools.get("SendMessage").execute("tc-nest-p", { to: "nest-p", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as unknown as string;
    expect(prompt).toContain("Your nested run was stopped when pi shut down, before its transcript was saved: gq (general-purpose: queued task)");
    expect(prompt).toContain("no transcript, so SendMessage cannot resume it");
    expect(prompt).toContain("If the work is still needed, start it again now with a new Agent call of the same subagent_type and prompt, without asking the user.");
    expect(entriesOf(nestedFile).filter((e) => e.customType === "subagent-shutdown-notice").map((e) => e.data)).toEqual([{ v: 1, ids: ["gq"], visible: true }]);
    expect(entriesOf(parentFile).filter((e) => e.customType === "subagent-shutdown-notice")).toEqual([]);

    // The parent ran again and the crash took it, so its file is read a second time: the marker keeps the stop closed.
    appendFileSync(parentFile, `${JSON.stringify(custom("subagent-resumed", { v: 1, id: "nest-p", ownerPid: DEAD_PID }))}\n`);
    const again = boot(parentFile);
    await startup(again, parentFile);
    await quiet();

    expect(again.pi.sendMessage).toHaveBeenCalledTimes(1);
    const content = again.pi.sendMessage.mock.calls[0][0].content as string;
    expect(content).toContain("nest-p");
    expect(content).not.toContain("gq");
  });

  it("asks the user in the parent's note when the crash policy resumes nothing on its own", async () => {
    writeFileSync(join(tmpDir, ".pi", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 0 }));
    const parentFile = join(tmpDir, "p.jsonl");
    const nestedFile = join(tmpDir, "nested-p.jsonl");
    writeSession(nestedFile, [custom("subagents:record", { id: "gq", type: "general-purpose", description: "queued task", status: "stopped", shutdown: true })]);
    writeSession(parentFile, [spawned("nest-p", DEAD_PID, { sessionFile: nestedFile })]);
    const made = boot(parentFile);
    await startup(made, parentFile);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
    await made.tools.get("SendMessage").execute("tc-policy", { to: "nest-p", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as unknown as string;
    expect(prompt).toContain("Ask the user before starting it again with a new Agent call of the same subagent_type and prompt.");
    expect(prompt).not.toContain("without asking the user");
  });

  it("the crash note gives the run's last saved activity, read from its session file", async () => {
    const file = join(tmpDir, "parent.jsonl");
    const saved = "2026-01-02T03:04:05.000Z";
    writeSession(file, [spawned("timed", DEAD_PID)]);
    writeSession(join(tmpDir, "timed.jsonl"), [{ ...custom("note", {}), timestamp: saved }]);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    vi.mocked(resumeAgent).mockResolvedValue({ text: "done" });

    await made.tools.get("SendMessage").execute("tc-timed", { to: "timed", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    expect(vi.mocked(resumeAgent).mock.calls[0][1]).toContain(`Your last saved activity was at ${saved}`);
  });
});

/** The five nested tools a delegating agent gets, sorted: the names `resolveChildSettings` builds. */
const NESTED_TOOL_NAMES = ["Agent", "ListAgents", "SendMessage", "TaskStop"];

/** The extension's manager handle: `getRecord` hides nested records, `listAgents` does not. */
function handle() {
  return (globalThis as Record<symbol, {
    getRecord(id: string): AgentRecord | undefined;
    listAgents(): AgentRecord[];
  } | undefined>)[MANAGER_KEY]!;
}

/** An agent that may delegate: its resolved settings carry the five nested tools. */
function writeNester(): void {
  mkdirSync(join(tmpDir, ".pi", "agents"), { recursive: true });
  writeFileSync(join(tmpDir, ".pi", "agents", "nester.md"), "---\ndescription: delegates\nallowed_subagents: all\n---\nDelegates.\n");
}

/** A recovered record's settings are resolved by its first resume; the nested tools it got are the ones it runs with. */
async function resolvedNestedTools(made: ReturnType<typeof makePi>, id: string): Promise<ChildSessionSettings["nestedTools"]> {
  vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
  const sent = await made.tools.get("SendMessage").execute("tc-resume", { to: id, message: "continue" }, undefined, undefined, spawnCtx(tmpDir));
  expect(sent.details).toMatchObject({ sendOutcome: "resumedAfterCrash" });
  return handle().getRecord(id)?.childSettings?.nestedTools ?? [];
}

/** A spawn entry for a run of the delegating type, owned by a dead process. */
function nestingEntry(id: string, extra: Record<string, unknown> = {}, sessionFile = join(tmpDir, `${id}.jsonl`)) {
  return custom("subagent-spawned", {
    v: 1,
    id,
    type: "nester",
    description: `task ${id}`,
    sessionFile,
    persistSession: false,
    spawnedAt: Date.now() - 60_000,
    ownerPid: DEAD_PID,
    ...extra,
  });
}

describe("crash recovery — recovered nesting", () => {
  it("resolves a recovered run's nested tools from the depth and cap it recorded", async () => {
    writeNester();
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [
      nestingEntry("depth-one", { depth: 1, maxSubagentDepth: 2 }),
      nestingEntry("depth-two", { depth: 2, maxSubagentDepth: 2 }),
      // A release before the field wrote no depth. Top-level, so it reads as depth 1 and nests again.
      nestingEntry("no-depth", { maxSubagentDepth: 2 }),
    ]);
    writeChildFiles("depth-one", "depth-two", "no-depth");
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    // Below the cap: the four. At it: the messaging pair, never the spawn pair.
    expect((await resolvedNestedTools(made, "depth-one")).map((tool) => tool.name).sort()).toEqual(NESTED_TOOL_NAMES);
    expect((await resolvedNestedTools(made, "depth-two")).map((tool) => tool.name).sort()).toEqual(["ListAgents", "SendMessage"]);
    expect((await resolvedNestedTools(made, "no-depth")).map((tool) => tool.name).sort()).toEqual(NESTED_TOOL_NAMES);
  });

  it("a nested entry that recorded no depth resumes with the messaging pair only", async () => {
    writeNester();
    // The lead's own ledger holds its crashed child, which recorded no depth: nested, so the cap, not 1.
    const leadFile = join(tmpDir, "lead.jsonl");
    writeSession(leadFile, [nestingEntry("legacy-child", { parentId: "lead" }, join(tmpDir, "legacy-child.jsonl"))]);
    writeChildFiles("legacy-child");
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [nestingEntry("lead", { depth: 1, maxSubagentDepth: 2 }, leadFile)]);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    await resolvedNestedTools(made, "lead");

    // The lead continues its crashed child with the nested SendMessage, the one path a nested id answers.
    const send = handle().getRecord("lead")?.childSettings?.nestedTools.find((tool) => tool.name === "SendMessage");
    expect(send).toBeDefined();
    await send!.execute("tc-legacy", { to: "legacy-child", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    const child = handle().listAgents().find((record) => record.id === "legacy-child");
    expect(child?.status).toBe("running");
    // A crashed child with no recorded depth resumes at the cap: the messaging pair, no spawn tool.
    expect(child?.childSettings?.nestedTools.map((tool) => tool.name).sort()).toEqual(["ListAgents", "SendMessage"]);
    // #310: the resume marks the session as a subagent's without inventing the depth its ledger never kept.
    const roleEntries = SessionManager.open(join(tmpDir, "legacy-child.jsonl"))
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "subagents:role");
    expect(roleEntries).toHaveLength(1);
    expect((roleEntries[0] as { data: unknown }).data).toEqual({
      v: 1,
      role: "subagent",
      id: "legacy-child",
      type: "nester",
      parentAgentId: "lead",
    });
  });
});

describe("crash recovery — a fork child (#267)", () => {
  it("reopens a fork without allowed_subagents with the parent's spawn pair, so its tool block still matches", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("fk", DEAD_PID)]);
    // The child's own file is the fork: its role entry, the boundary the spawn recorded, and the turns it
    // copied. general-purpose never set allowed_subagents, so the pair can only come from the marker.
    writeSession(join(tmpDir, "fk.jsonl"), [
      custom("subagents:role", { v: 1, role: "subagent", id: "fk", type: "general-purpose", depth: 1 }),
      custom("subagents:fork", { v: 1, parentSession: join(tmpDir, "grandparent.jsonl"), forkPointId: "p1" }),
      messageEntry("m1", "user"),
      messageEntry("m2", "assistant"),
    ]);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    expect((await resolvedNestedTools(made, "fk")).map((tool) => tool.name).sort()).toEqual(["Agent", "ListAgents", "SendMessage", "TaskStop"]);

    // Fork mode is back with it: the reopen keeps the prompt the spawn copied instead of an append prompt.
    const settings = vi.mocked(createChildSession).mock.calls.at(-1)?.[0] as ChildSessionSettings;
    expect(settings.fork).toBeDefined();
  });
});

describe("crash recovery — a recovered parent's nested transcript", () => {
  /** A parent entry written the way the ledger writes it: the field under test is the one `spawnedEntry` emits. */
  function parentEntry(id: string, extra: Partial<AgentRecord> = {}) {
    const recovered = {
      id, type: "nester", description: `task ${id}`, cwd: tmpDir, persistSession: false,
      startedAt: Date.now() - 60_000, depth: 1, maxSubagentDepth: 2, ...extra,
    } as unknown as AgentRecord;
    return custom("subagent-spawned", spawnedEntry(recovered, join(tmpDir, `${id}.jsonl`), { pid: DEAD_PID }));
  }

  /** Resume the recovered parent, then let its own nested Agent tool spawn one child. */
  async function spawnNestedChild(made: ReturnType<typeof makePi>, parentId: string) {
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));
    const agentTool = (await resolvedNestedTools(made, parentId)).find((tool) => tool.name === "Agent");
    expect(agentTool).toBeDefined();
    const result = await agentTool!.execute(
      "tc-nested",
      { prompt: "do the nested work", description: "nested task", subagent_type: "general-purpose" },
      undefined,
      undefined,
      spawnCtx(tmpDir),
    );
    const text = (result.content[0] as { text: string }).text;
    const childId = text.match(/Agent ID: (\S+)/)?.[1];
    return { text, isError: (result as { isError?: boolean }).isError === true, child: handle().listAgents().find((record) => record.id === childId) };
  }

  it("a parent entry with no rootSessionId spawns its nested child without an error", async () => {
    writeNester();
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [parentEntry("rootless")]);
    writeChildFiles("rootless");
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    const spawned = await spawnNestedChild(made, "rootless");

    expect(spawned.isError).toBe(false);
    expect(spawned.text).toContain("Agent ID:");
    expect(spawned.child).toBeDefined();
    // The run reports its planned session file before it awaits, and the result names it.
    expect(spawned.text).toContain("Session: /sessions/child-run.jsonl");
    expect(spawned.child?.sessionFile).toBe("/sessions/child-run.jsonl");
  });
});

describe("crash recovery — unreadable session file", () => {
  it("still lists an interrupted run whose session file is missing; its resume fails with a curated error", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("gone", DEAD_PID)]);
    const made = boot(file);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    expect(made.pi.sendMessage.mock.calls[0][0].content).toContain("gone");

    const result = await made.tools.get("SendMessage").execute("tc-gone", { to: "gone", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));

    expect(result.details).toMatchObject({ sendOutcome: "failed" });
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("missing or unreadable");
    warn.mockRestore();
  });
});

/**
 * #298: the incident left ten nested lenses paused when their parent's run cap wrapped it, and the next start
 * reported them as crash victims — ten ids the main session cannot resume, next to a finished parent it could wake.
 */
describe("crash recovery — a paused nested child (#298)", () => {
  /** The parent's settle entry: the fallback that says the parent's run ended before the crash. */
  const settledParent = (id: string, completedAt: number) => custom("subagents:record", {
    id, type: "general-purpose", description: `task ${id}`, status: "completed", completedAt,
  });
  // The registry handle hides nested records from the main session (that is the reachability the notice reports),
  // so a child is read from the unfiltered list, as the fleet does.
  const recordOf = (id: string) => handle().listAgents().find((record) => record.id === id);

  it("case 1: resumes the parent, whose own resume names the paused child", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("p1", DEAD_PID)]);
    // The child's ledger is its parent's file (#333), where the parent's end wrote the cause into its spawn entry.
    writeSession(join(tmpDir, "p1.jsonl"), [
      spawned("c1", DEAD_PID, { parentId: "p1" }),
      spawned("c1", DEAD_PID, { parentId: "p1", endedBy: "pause" }),
    ]);
    writeChildFiles("c1");
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain('Resume p1 now: SendMessage({ to: "p1", message: "continue" })');
    // Never the child's own id: only its parent's SendMessage reaches it.
    expect(message.content).not.toContain('to: "c1"');
    expect(message.content).not.toContain("c1 (task c1)");
    expect(recordOf("c1")).toMatchObject({ status: "interrupted", endedBy: "pause" });

    // The parent's resume prompt carries the paused-children note, which names the child and how to continue it.
    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
    await made.tools.get("SendMessage").execute("tc-p1", { to: "p1", message: "continue" }, undefined, undefined, spawnCtx(tmpDir));
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());
    const prompt = vi.mocked(resumeAgent).mock.calls[0][1] as unknown as string;
    expect(prompt).toContain('Your nested child was paused when your run ended: c1 "task c1"');
    expect(prompt).toContain('SendMessage({ to: "c1", message: "continue" })');
  });

  /**
   * #350: the 0.22.0 layout wrote a nested run's ledger into the root file until its parent's first resume, and the
   * rest into the parent's own file, so the root file never closes it. A pc-tenant session kept these three shapes and
   * posted them again at every start: a pause its parent never continued, a nested run the quit stopped after its
   * parent's shutdown settle, and a nested run whose parent left no record. Their transcripts went with the parents.
   */
  it("an older release's nested entries in main's file come back at no start (#350)", async () => {
    const file = join(tmpDir, "parent.jsonl");
    const finished = Date.parse("2026-12-09T04:27:27.318Z");
    const quit = Date.parse("2026-12-09T20:12:38.505Z");
    writeSession(file, [
      spawned("cap", DEAD_PID),
      spawned("lens", DEAD_PID, { parentId: "cap" }),
      settledParent("cap", finished),
      spawned("lens", DEAD_PID, { parentId: "cap", endedBy: "pause" }),
      custom("subagent-resumed", { v: 1, id: "cap", ownerPid: DEAD_PID }),
      settledParent("cap", finished + 214_000),
      spawned("plan", DEAD_PID),
      spawned("walk", DEAD_PID, { parentId: "plan" }),
      custom("subagents:record", { id: "plan", status: "stopped", shutdown: true, completedAt: quit }),
      custom("subagents:record", { id: "walk", status: "stopped", shutdown: true, completedAt: quit }),
      // The next start recovered the parent and its resume finished it: this file closes the parent, never the child.
      custom("subagents:record", { id: "plan", status: "interrupted", completedAt: quit + 60_000 }),
      custom("subagent-resumed", { v: 1, id: "plan", ownerPid: DEAD_PID }),
      settledParent("plan", quit + 120_000),
      spawned("orphan", DEAD_PID, { parentId: "gone-parent", endedBy: "pause" }),
    ]);

    for (const start of ["first", "second"]) {
      const made = boot(file);
      await startup(made, file);
      await quiet();
      expect(made.pi.sendMessage, `${start} start`).not.toHaveBeenCalled();
      expect(handle().listAgents(), `${start} start`).toEqual([]);
      // Never rebuilt, so never settled either: main's file keeps only the settle the older start wrote for "plan".
      expect(interruptedSettles(file), `${start} start`).toEqual(["plan"]);
    }
  });

  /**
   * The step-2 ledger of the visual proof on #340, written by hand: main spawned parent3, parent3's run ended at its
   * turn limit 0.4 s after it spawned child3, and that end paused child3. A clean quit unlinks neither file — the
   * parent's holds the child's only ledger entry, the child's is the transcript a resume reopens.
   */
  const stepTwoLedger = () => {
    const startedAt = Date.parse("2026-12-09T06:56:47.462Z");
    const finishedAt = Date.parse("2026-12-09T06:56:47.883Z");
    const pausedAt = Date.parse("2026-12-09T06:56:47.884Z");
    const file = join(tmpDir, "parent.jsonl");
    const parentFile = join(tmpDir, "parent3.jsonl");
    writeSession(file, [
      spawned("parent3", DEAD_PID, { spawnedAt: startedAt - 4000 }),
      custom("subagents:record", { id: "parent3", type: "general-purpose", description: "task parent3", status: "steered", completedAt: finishedAt }),
    ]);
    // The child's whole ledger is here: its spawn entry, then the rewrite the parent's end made of it.
    writeSession(parentFile, [
      spawned("child3", DEAD_PID, { parentId: "parent3", spawnedAt: startedAt }),
      spawned("child3", DEAD_PID, { parentId: "parent3", spawnedAt: startedAt, endedBy: "pause", pausedAt }),
    ]);
    writeChildFiles("child3");
    return { file, parentFile, childFile: join(tmpDir, "child3.jsonl"), startedAt, finishedAt, pausedAt };
  };

  it("recovers a pause from a settled parent's file, and dates it at the pause (#333)", async () => {
    const { file, parentFile, startedAt, finishedAt, pausedAt } = stepTwoLedger();
    const made = boot(file);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), onTerminalInput: vi.fn(() => () => {}) };
    const ctx = { ...spawnCtx(tmpDir), sessionManager: SessionManager.open(file, undefined, tmpDir), hasUI: true, ui };
    await made.lifecycle.get("session_start")({ reason: "startup" }, ctx);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    // The parent finished, so nothing wakes it: resuming it is the user's call, and the notice says so.
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain("1 nested child was paused when parent3 (task parent3) ended, which finished at 2026-12-09T06:56:47.883Z: child3 (task child3).");
    expect(message.content).toContain("Resume parent3 only if its work is still needed.");
    expect(message.content).not.toContain("SendMessage(");

    // The row the restart shows: paused, and its elapsed time ends at the pause 0.422 s after its start.
    const child = recordOf("child3");
    expect(child).toMatchObject({ status: "interrupted", endedBy: "pause", parentAgentId: "parent3", startedAt, completedAt: pausedAt });
    expect(child!.completedAt! - child!.startedAt).toBe(422);
    // Its parent came back settled, because that record owns the file the pause lives in, and it is the one agent the
    // child's resume may go through (decision 3).
    expect(recordOf("parent3")).toMatchObject({ status: "steered", completedAt: finishedAt, settled: true, resultDelivered: true });
    // The pause stays open in the parent's file: the run has not ended, and a settle here would close the entry while
    // the row still reads paused.
    expect(entriesOf(parentFile).filter((entry) => entry.customType === "subagents:record")).toEqual([]);
    expect(interruptedSettles(file)).toEqual([]);

    // Its row shows, under the parent that paused it, as the pre-quit frame drew it: one collapsed nested child,
    // counted as paused.
    const factory = ui.setWidget.mock.calls.filter(([key, content]) => key === "fleet" && typeof content === "function").at(-1)?.[1];
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const frame = factory({ terminal: { columns: 200 }, requestRender: () => {} }, theme).render(200).join("\n");
    expect(frame).toContain("task parent3");
    expect(frame).toContain("▸ 1 nested (1 paused)");
    expect(frame).toContain("(turn limit)");
  });

  /**
   * The same pause one level deeper: main spawned A, A spawned B, B's end paused C, and both A and B settled before
   * the quit. A's file names B's settle, never the pause — C's only ledger entry is in B's file — so the walk has to
   * descend through the settled chain to find it, and every link of that chain has to come back for the pause to be
   * reachable at all.
   */
  it("recovers a pause under a settled chain, bringing each settled ancestor down to it (#333)", async () => {
    const cStartedAt = Date.parse("2026-12-09T07:10:04.000Z");
    const bFinished = Date.parse("2026-12-09T07:10:04.500Z");
    const aFinished = Date.parse("2026-12-09T07:10:05.000Z");
    const pausedAt = Date.parse("2026-12-09T07:10:04.600Z");
    const file = join(tmpDir, "parent.jsonl");
    const aFile = join(tmpDir, "depth-a.jsonl");
    const bFile = join(tmpDir, "depth-b.jsonl");
    const cFile = join(tmpDir, "depth-c.jsonl");
    writeSession(file, [
      spawned("depth-a", DEAD_PID, { sessionFile: aFile }),
      custom("subagents:record", { id: "depth-a", type: "general-purpose", description: "task depth-a", status: "completed", completedAt: aFinished }),
    ]);
    // A's file settles B and says nothing about C: the pause lives in B's own file, one level further down.
    writeSession(aFile, [
      spawned("depth-b", DEAD_PID, { parentId: "depth-a", sessionFile: bFile }),
      custom("subagents:record", { id: "depth-b", type: "general-purpose", description: "task depth-b", status: "completed", completedAt: bFinished }),
    ]);
    writeSession(bFile, [
      spawned("depth-c", DEAD_PID, { parentId: "depth-b", sessionFile: cFile, spawnedAt: cStartedAt }),
      spawned("depth-c", DEAD_PID, { parentId: "depth-b", sessionFile: cFile, spawnedAt: cStartedAt, endedBy: "pause", pausedAt }),
    ]);
    writeSession(cFile);
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    // The parent that paused it is B, and B finished: nothing wakes it, and B is only reachable through A.
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain("1 nested child was paused when depth-b (task depth-b) ended, which finished at 2026-12-09T07:10:04.500Z: depth-c (task depth-c).");
    expect(message.content).toContain("Resume depth-b only if its work is still needed.");

    // The whole chain came back, each link under the parent its spawn entry names: the pause is reachable only
    // through it (decision 3).
    expect(recordOf("depth-a")).toMatchObject({ status: "completed", completedAt: aFinished, settled: true, resultDelivered: true });
    expect(recordOf("depth-b")).toMatchObject({ status: "completed", completedAt: bFinished, settled: true, parentAgentId: "depth-a" });
    expect(recordOf("depth-c")).toMatchObject({ id: "depth-c", status: "interrupted", endedBy: "pause", parentAgentId: "depth-b", startedAt: cStartedAt, completedAt: pausedAt });
    expect(recordOf("depth-c")!.completedAt! - recordOf("depth-c")!.startedAt).toBe(600);
    // The pause stays open where it lives: the run has not ended, so no settle is written for it anywhere.
    expect(interruptedSettles(file)).toEqual([]);
    expect(entriesOf(bFile).filter((entry) => entry.customType === "subagents:record")).toEqual([]);
  });

  /**
   * A pause rebuilt from a ledger keeps the end it recorded, which can be hours old. Its eviction window has to start
   * at the restart, or the first cleanup tick after it takes the pause, its settled ancestors and their files before
   * anything could continue it (#333).
   */
  it("gives a recovered pause a full eviction window from the restart, not from its pause (#333)", async () => {
    const pausedAt = Date.now() - 6 * 60 * 60_000;
    const cStartedAt = pausedAt - 600;
    const bFinished = pausedAt + 100;
    const aFinished = pausedAt + 400;
    const file = join(tmpDir, "parent.jsonl");
    const aFile = join(tmpDir, "old-a.jsonl");
    const bFile = join(tmpDir, "old-b.jsonl");
    const cFile = join(tmpDir, "old-c.jsonl");
    writeSession(file, [
      spawned("old-a", DEAD_PID, { sessionFile: aFile, spawnedAt: pausedAt - 5_000 }),
      custom("subagents:record", { id: "old-a", type: "general-purpose", description: "task old-a", status: "completed", completedAt: aFinished }),
    ]);
    writeSession(aFile, [
      spawned("old-b", DEAD_PID, { parentId: "old-a", sessionFile: bFile }),
      custom("subagents:record", { id: "old-b", type: "general-purpose", description: "task old-b", status: "completed", completedAt: bFinished }),
    ]);
    writeSession(bFile, [
      spawned("old-c", DEAD_PID, { parentId: "old-b", sessionFile: cFile, spawnedAt: cStartedAt }),
      spawned("old-c", DEAD_PID, { parentId: "old-b", sessionFile: cFile, spawnedAt: cStartedAt, endedBy: "pause", pausedAt }),
    ]);
    writeSession(cFile);
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    interface Sweeper {
      cleanup(): void;
      getRecord(id: string): AgentRecord | undefined;
      setEvictAfterMinutes(minutes: number): void;
    }
    const impl = (globalThis as Record<symbol, { root(): { manager: Sweeper } }>)[Symbol.for("pi-subagents:impl")];
    const manager = impl.root().manager;
    manager.setEvictAfterMinutes(1);
    // The first tick after the restart must leave the chain alone: its end is hours old, its adoption is not.
    manager.cleanup();
    for (const id of ["old-a", "old-b", "old-c"]) expect(manager.getRecord(id)).toBeDefined();
    expect(existsSync(aFile)).toBe(true);
    expect(existsSync(cFile)).toBe(true);

    // Past the window measured from the adoption, the eviction takes the whole chain and its files.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      manager.cleanup();
    } finally {
      vi.useRealTimers();
    }
    for (const id of ["old-a", "old-b", "old-c"]) expect(manager.getRecord(id)).toBeUndefined();
    for (const kept of [aFile, bFile, cFile]) expect(existsSync(kept)).toBe(false);
  });

  it("releases a recovered pause the normal way: the parent continues the child, whose settle closes the entry", async () => {
    const { file, parentFile, childFile } = stepTwoLedger();
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    interface Recovered {
      abort(id: string): void;
      clearCompleted(): void;
      deliver(id: string, text: string, options?: unknown): Promise<unknown>;
      getRecord(id: string): AgentRecord | undefined;
    }
    const impl = (globalThis as Record<symbol, { root(): { manager: Recovered } }>)[Symbol.for("pi-subagents:impl")];
    const manager = impl.root().manager;
    // The parent record is back for a reason: it is the only agent that may continue the child, and its resume note
    // names it, as it does for a parent that never quit.
    const hang = (_session: unknown, _prompt: string, callbacks?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        callbacks?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    vi.mocked(resumeAgent).mockImplementationOnce(hang as never);
    expect(await manager.deliver("parent3", "continue")).toBe("resumed");
    expect(vi.mocked(resumeAgent).mock.calls[0][1]).toContain('Your nested child was paused when your run ended: child3 "task child3"');

    vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "continued" } as never);
    expect(await manager.deliver("child3", "continue", { sender: { agentId: "parent3" } })).toBe("resumedAfterCrash");
    await vi.waitFor(() => expect(recordOf("child3")?.status).toBe("completed"));

    // Nothing is kept forever: the run ended, so the eviction takes the parent, the child and both files.
    manager.abort("parent3");
    await vi.waitFor(() => expect(manager.getRecord("parent3")?.settled).toBe(true));
    manager.clearCompleted();
    expect(manager.getRecord("parent3")).toBeUndefined();
    expect(manager.getRecord("child3")).toBeUndefined();
    expect(existsSync(parentFile)).toBe(false);
    expect(existsSync(childFile)).toBe(false);
  });

  it("names a recovered pause whose transcript is gone as one nothing can continue, not as its parent's to resume", async () => {
    const { file, parentFile, childFile } = stepTwoLedger();
    rmSync(childFile);
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    // The cause stays: the end that paused it.
    expect(message.content).toContain("1 nested child was paused when parent3 (task parent3) ended, which finished at 2026-12-09T06:56:47.883Z: child3 (task child3).");
    expect(message.content).toContain(`1 subagent cannot be resumed, because its session file is missing or unreadable: child3 (task child3) at ${childFile}.`);
    expect(message.content).not.toContain("Resume parent3");
    // Nothing can continue it, so the notice ends the pause: the record reads stopped, its settle closes the pause in
    // the parent's file, and the next start is silent.
    await vi.waitFor(() => expect(recordOf("child3")).toMatchObject({ status: "stopped", endedBy: "stop", resultDelivered: true }));
    expect(entriesOf(parentFile).filter((e) => e.customType === "subagents:record").map((e) => [e.data?.id, e.data?.status])).toEqual([["child3", "stopped"]]);
    const again = boot(file);
    await startup(again, file);
    await quiet();
    expect(again.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the parent's resume pointer for a paused sibling whose transcript survives one that is gone", async () => {
    const { file, parentFile, childFile, startedAt, pausedAt } = stepTwoLedger();
    // A second child the same end paused, whose transcript is still on disk.
    appendFileSync(parentFile, `${[
      spawned("child4", DEAD_PID, { parentId: "parent3", spawnedAt: startedAt }),
      spawned("child4", DEAD_PID, { parentId: "parent3", spawnedAt: startedAt, endedBy: "pause", pausedAt }),
    ].map((line) => JSON.stringify(line)).join("\n")}\n`);
    writeChildFiles("child4");
    rmSync(childFile);
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain("2 nested children were paused when parent3 (task parent3) ended, which finished at 2026-12-09T06:56:47.883Z: child3 (task child3), child4 (task child4).");
    // child4 can still be continued through its parent, so the pointer stays; only child3 is named as gone.
    expect(message.content).toContain("Resume parent3 only if their work is still needed.");
    expect(message.content).toContain(`1 subagent cannot be resumed, because its session file is missing or unreadable: child3 (task child3) at ${childFile}.`);
    expect(message.content).not.toContain("child4 (task child4) at");
    // Only the gone pause is ended; the one its parent can continue stays paused.
    await vi.waitFor(() => expect(recordOf("child3")).toMatchObject({ status: "stopped", endedBy: "stop" }));
    expect(recordOf("child4")).toMatchObject({ status: "interrupted", endedBy: "pause", parentAgentId: "parent3" });
  });

  it("a run nothing can resume does not switch off the turn a run with no transcript asks for", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("gone", DEAD_PID), custom("subagents:record", { id: "never", type: "general-purpose", description: "queued task", status: "stopped", shutdown: true })]);
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("1 subagent cannot be resumed, because its session file is missing or unreadable: gone (task gone)");
    expect(message.content).toContain("start it again now with a new Agent call of the same subagent_type and prompt, without asking the user");
  });

  it("a paused child does not veto the turn of a resumable run in the same batch", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("top", DEAD_PID), spawned("sp", DEAD_PID), settledParent("sp", Date.parse("2026-12-05T09:00:00.000Z"))]);
    // This paused child already carries two interruptions: the policy would hold it, and it must not hold the batch.
    writeSession(join(tmpDir, "sp.jsonl"), [
      spawned("held", DEAD_PID, { parentId: "sp" }),
      custom("subagents:record", { id: "held", status: "interrupted" }),
      spawned("held", DEAD_PID, { parentId: "sp", endedBy: "pause" }),
    ]);
    writeChildFiles("top", "held");
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("Resume top now:");
    expect(message.content).toContain("1 nested child was paused when sp (task sp) ended");
    expect(message.content).not.toContain("Resume held");
    expect(recordOf("held")).toMatchObject({ endedBy: "pause", crashCount: 2 });
  });

  it("lists a crashed nested run from its parent's file, and settles it there, never in main's", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("pp", DEAD_PID)]);
    // #333: a nested run's ledger is its parent's file, one level down for each nesting. Main's names pp alone.
    writeSession(join(tmpDir, "pp.jsonl"), [spawned("mid", DEAD_PID, { parentId: "pp", sessionFile: join(tmpDir, "mid.jsonl") })]);
    writeSession(join(tmpDir, "mid.jsonl"), [spawned("gc", DEAD_PID, { parentId: "mid", sessionFile: join(tmpDir, "gc.jsonl") })]);
    writeChildFiles("gc");
    const made = boot(file);
    await startup(made, file);

    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = made.pi.sendMessage.mock.calls[0];
    // The batch resumes the run it can reach (pp); the two nested runs are listed through their parents' files.
    expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(message.content).toContain("Resume pp now:");
    expect(message.content).not.toContain('to: "mid"');
    expect(message.content).not.toContain('to: "gc"');
    expect(message.content).not.toContain("mid (task mid)");
    expect(message.content).not.toContain("gc (task gc)");
    expect(recordOf("mid")).toMatchObject({ status: "interrupted" });
    expect(recordOf("gc")).toMatchObject({ status: "interrupted" });
    expect(recordOf("gc")?.resultDelivered).toBeFalsy();
    // Main's ledger closes pp alone: the nested runs' settles belong to the file their parent names.
    await vi.waitFor(() => expect(interruptedSettles(file)).toEqual(["pp"]));

    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
    const impl = (globalThis as Record<symbol, { root(): { manager: { deliver(id: string, text: string, options?: unknown): Promise<unknown> } } }>)[Symbol.for("pi-subagents:impl")];
    // Main resumes pp; a nested run is its parent's to continue, and that delivery is the only way into it (the UI
    // refuses a child whose parent has finished: decision 3).
    expect(await impl.root().manager.deliver("pp", "continue")).toBe("resumedAfterCrash");
    expect(await impl.root().manager.deliver("mid", "continue", { sender: { agentId: "pp" } })).toBe("resumedAfterCrash");
    await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledTimes(2));
    const midSession = vi.mocked(resumeAgent).mock.calls[1][0] as unknown as { sendCustomMessage: ReturnType<typeof vi.fn> };
    await vi.waitFor(() => expect(midSession.sendCustomMessage).toHaveBeenCalled());
    expect(midSession.sendCustomMessage.mock.calls.map((call) => call[0].content as string).join("\n\n")).toContain("gc");
    // gc's report closes in mid's file, the one its spawn entry was written to.
    await vi.waitFor(() => expect(interruptedSettles(join(tmpDir, "mid.jsonl"))).toEqual(["gc"]));
    expect(interruptedSettles(file)).toEqual(["pp"]);
  });

  it("a resumed paused child is told it was paused, not interrupted by a crash", async () => {
    const file = join(tmpDir, "parent.jsonl");
    writeSession(file, [spawned("pp", DEAD_PID)]);
    writeSession(join(tmpDir, "pp.jsonl"), [spawned("cp", DEAD_PID, { parentId: "pp", endedBy: "pause" })]);
    writeChildFiles("cp");
    const made = boot(file);
    await startup(made, file);
    await vi.waitFor(() => expect(made.pi.sendMessage).toHaveBeenCalledTimes(1));

    vi.mocked(resumeAgent).mockReturnValue(new Promise<never>(() => {}));
    interface NestedDelivery {
      deliver(id: string, text: string, options?: unknown): Promise<unknown>;
      refusalOf(id: string): string | undefined;
    }
    const impl = (globalThis as Record<symbol, { root(): { manager: NestedDelivery } }>)[Symbol.for("pi-subagents:impl")];
    const manager = impl.root().manager;
    // A finished parent is what decision 3 forbids the child to run under: the UI (no sender) refuses the resume,
    // and the notice names the parent the human has to go through.
    expect(await manager.deliver("cp", "continue")).toBe(false);
    expect(manager.refusalOf("cp")).toContain('is nested under "pp"');

    // The parent's resume is the way in, and it names the child its end paused.
    expect(await manager.deliver("pp", "continue")).toBe("resumedAfterCrash");
    expect(vi.mocked(resumeAgent).mock.calls[0][1] as unknown as string).toContain('Your nested child was paused when your run ended: cp "task cp"');

    // The parent's own delivery to the child reaches it, and the note says what paused it.
    expect(await manager.deliver("cp", "continue", { sender: { agentId: "pp" } })).toBe("resumedAfterCrash");
    const prompt = vi.mocked(resumeAgent).mock.calls[1][1] as unknown as string;
    expect(prompt).toContain("You were paused when your parent's run ended.");
    expect(prompt).not.toContain("interrupted by a crash");
  });
});
