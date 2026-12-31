/**
 * A context created while a subagent session is constructed must not read as a child after the construction ends.
 * AsyncLocalStorage hands the store to every timer and promise created inside `run()`; with a boolean store, a root
 * activation driven from such a timer skipped the parent tools silently.
 *
 * The mirror image is the expensive one: the same read reports ROOT for a load that runs inside a finished
 * construction, so a SUBAGENT session's activation can take the process-wide root route (the manager registry and
 * `IMPL_KEY`) with its own empty manager and its own `pi`. Nested tools resolve that route per call, so every other
 * child would then list an empty roster and — once pi invalidates the leaked activation's runner — fail every
 * `SendMessage` to main with "This extension ctx is stale after session replacement or reload". The fact that
 * settles the role is the process's own record of the sessions it built as children (child-sessions.ts), read at
 * `session_start`: a transcript that merely records a role is not a child, and a session this process built as one
 * is, whatever context its extensions loaded in.
 *
 * Retraction is by identity: the live publications are an ordered set, so the two leaked loads below give back the
 * route in either start order instead of restoring the one that published last.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  childSessionTools,
  inChildSessionContext,
  runInChildSessionContext,
  takeLeakedChildContextRead,
} from "../src/child-context.js";
import { registerChildSession } from "../src/child-sessions.js";
import { IMPL_KEY, type ImplV1, livePublications, retractConstructionPublicationsSince } from "../src/impl-route.js";
import subagentsExtension from "../src/index.js";
import { activePeer } from "../src/peer-transport.js";
import { ROLE_ENTRY_TYPE } from "../src/session-role.js";
import { MANAGER_KEY, makePi, spawnCtx } from "./helpers/subagents-harness.js";

/** Resolves with `fn`'s value from a timer armed inside a child construction, after that construction ended. */
async function fromTimerArmedDuringConstruction<T>(fn: () => T): Promise<T> {
  let fire!: () => void;
  const armed = new Promise<void>((resolve) => {
    fire = resolve;
  });
  let result!: Promise<T>;
  await runInChildSessionContext(async () => {
    result = new Promise<T>((resolve) => {
      setTimeout(() => {
        void armed.then(() => resolve(fn()));
      }, 5);
    });
  });
  fire();
  return result;
}

/** What the route reads as: the root route the live publication names. */
function publishedRoot(): { pi: unknown; manager: unknown } {
  const published = (globalThis as unknown as Record<symbol, ImplV1 | undefined>)[IMPL_KEY];
  if (!published) throw new Error("no root route published on globalThis");
  return published.root();
}

/** The one entry a subagent session writes before its extensions bind (#310). */
const ROLE_ENTRY = {
  type: "custom",
  id: "role-1",
  parentId: null,
  timestamp: "2026-12-09T04:27:23.045Z",
  customType: ROLE_ENTRY_TYPE,
  data: { v: 1, role: "subagent", id: "5c27b4b9-a495-404", type: "general-purpose", depth: 2 },
};

/** The context of a child this process built: the session manager was registered before its extensions loaded. */
function childSessionCtx(cwd: string) {
  const ctx = spawnCtx(cwd);
  registerChildSession(ctx.sessionManager);
  ctx.sessionManager.getSessionId = () => "child-session";
  ctx.ui = { notify: () => {} };
  return ctx;
}

/** The context of a MAIN session that opened a subagent transcript: the file records a role, the process did not build it. */
function resumedTranscriptCtx(cwd: string) {
  const ctx = spawnCtx(cwd);
  ctx.sessionManager.getEntries = () => [ROLE_ENTRY];
  ctx.sessionManager.getSessionId = () => "child-transcript";
  ctx.ui = { notify: () => {} };
  return ctx;
}

/** A settings file for a start that needs the peer listener on, but not the scheduler. */
function peerSettings(dir: string): void {
  process.env.PI_AGENTS_DIR = join(dir, "peers");
  writeFileSync(join(dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
}

let tmp: string;
let prevCwd: string;
let prevAgentDir: string | undefined;
let prevPeerDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pi-child-context-"));
  // Hermetic start: no scheduler, no peer endpoint on the developer's runtime dir.
  mkdirSync(join(tmp, ".pi"), { recursive: true });
  writeFileSync(join(tmp, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, peerMessaging: false }));
  prevCwd = process.cwd();
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  prevPeerDir = process.env.PI_AGENTS_DIR;
  delete process.env.PI_AGENTS_DIR;
  process.env.PI_CODING_AGENT_DIR = tmp;
  process.chdir(tmp);
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  delete (globalThis as Record<symbol, unknown>)[IMPL_KEY];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:root-publications")];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:child-sessions")];
});

afterEach(() => {
  process.chdir(prevCwd);
  if (prevPeerDir === undefined) delete process.env.PI_AGENTS_DIR;
  else process.env.PI_AGENTS_DIR = prevPeerDir;
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(tmp, { recursive: true, force: true });
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  delete (globalThis as Record<symbol, unknown>)[IMPL_KEY];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:root-publications")];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:child-sessions")];
  takeLeakedChildContextRead();
});

describe("child-session context", () => {
  it("reads as a child during the construction, across awaits", async () => {
    const seen: boolean[] = [];
    await runInChildSessionContext(async () => {
      seen.push(inChildSessionContext());
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(inChildSessionContext());
    });
    expect(seen).toEqual([true, true]);
    expect(inChildSessionContext()).toBe(false);
  });

  it("reads as root in a timer armed during the construction that fires after it", async () => {
    expect(await fromTimerArmedDuringConstruction(() => inChildSessionContext())).toBe(false);
    expect(takeLeakedChildContextRead()).toContain("after its construction ended");
  });

  it("a root activation from that timer registers the parent tools", async () => {
    const root = makePi();
    await fromTimerArmedDuringConstruction(() => subagentsExtension(root.pi));
    expect([...root.tools.keys()]).toEqual(expect.arrayContaining(["Agent", "ListAgents", "SendMessage", "TaskStop"]));
  });

  it("a child activation registers no tool at all", async () => {
    const child = makePi();
    await runInChildSessionContext(async () => subagentsExtension(child.pi));
    expect(child.tools.has("Agent")).toBe(false);
    // One definition per tool: the four come from the nested set (#304), and the
    // checkpoint tool that used to live here is gone.
    expect(child.tools.size).toBe(0);
  });

  it("a worktree child's fresh module copy reads the construction as a child at the factory", async () => {
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    const rootPi = publishedRoot().pi;

    // A worktree-isolated child's loader uses the worktree as cwd, so pi clears the extension cache and re-imports
    // this graph: the factory below is a second module copy with its own state. The construction store is the
    // process's, so the fresh copy must still read CHILD and claim nothing.
    vi.resetModules();
    const fresh = await import("../src/index.js");
    const child = makePi();
    await runInChildSessionContext(async () => fresh.default(child.pi));

    expect(child.tools.size).toBe(0);
    expect(publishedRoot().pi).toBe(rootPi);
  });

  it("a failed construction withdraws the route its leaked load claimed", async () => {
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    const rootPi = publishedRoot().pi;
    const before = livePublications();

    // A load that runs inside a finished construction publishes outside its session_start: the publication carries
    // the closed construction. A construction that throws never gets that start, so its builder withdraws it.
    await fromTimerArmedDuringConstruction(() => subagentsExtension(makePi().pi));
    expect(publishedRoot().pi).not.toBe(rootPi);

    retractConstructionPublicationsSince(before);
    expect(publishedRoot().pi).toBe(rootPi);
  });

  it("a subagent session loaded from a finished construction gives the process route back at its start", async () => {
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    const rootManager = (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const rootPi = publishedRoot().pi;

    // A subagent session's load that runs in a finished construction's async context: the read says root, so the
    // factory takes the route with this activation's empty manager and its own pi.
    const child = makePi();
    await fromTimerArmedDuringConstruction(() => subagentsExtension(child.pi));
    expect(publishedRoot().pi).toBe(child.pi);

    // Its start is where the process's own record of the session is a fact: a child gives the route back.
    await child.lifecycle.get("session_start")({ reason: "startup" }, childSessionCtx(tmp));

    expect((globalThis as Record<symbol, unknown>)[MANAGER_KEY]).toBe(rootManager);
    expect(publishedRoot().pi).toBe(rootPi);

    // And the route the give-back restored is the live one: pi invalidating the leaked activation's runner (its
    // session was disposed) can no longer reach every other child's SendMessage.
    const dead = () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    child.pi.sendMessage = dead;
    // The route a nested SendMessage hands the sender's frame to (#306) is still the live root's.
    expect(() =>
      (publishedRoot().pi as { sendMessage(message: unknown, options?: unknown): void }).sendMessage({}, {}),
    ).not.toThrow();
  });

  it("a main session that resumes a subagent transcript stays the root", async () => {
    peerSettings(tmp);
    const root = makePi();
    subagentsExtension(root.pi);
    const ctx = resumedTranscriptCtx(tmp);
    await root.lifecycle.get("session_start")({ reason: "startup" }, ctx);

    // The transcript's role entry describes a child; this process's session is the main one.
    expect((globalThis as Record<symbol, unknown>)[MANAGER_KEY]).toBeDefined();
    expect(publishedRoot().pi).toBe(root.pi);
    await vi.waitFor(() => expect(activePeer()?.sessionId).toBe("child-transcript"));
  });

  it("a child transcript and back keeps the root (#345 switchSession)", async () => {
    peerSettings(tmp);
    const root = makePi();
    subagentsExtension(root.pi);
    const rootCtx = spawnCtx(tmp);
    await root.lifecycle.get("session_start")({ reason: "startup" }, rootCtx);
    const rootManager = (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const bound = activePeer();

    // pi's /resume replaces the session and emits session_start again: the resumed file is a child transcript, but
    // this process did not build it as a child, so the activation is still the root's.
    await root.lifecycle.get("session_start")({ reason: "resume" }, resumedTranscriptCtx(tmp));
    expect((globalThis as Record<symbol, unknown>)[MANAGER_KEY]).toBe(rootManager);
    expect(publishedRoot().pi).toBe(root.pi);
    expect(activePeer()?.socket).toBe(bound?.socket);

    await root.lifecycle.get("session_start")({ reason: "resume" }, spawnCtx(tmp));
    expect((globalThis as Record<symbol, unknown>)[MANAGER_KEY]).toBe(rootManager);
    expect(publishedRoot().pi).toBe(root.pi);
  });

  it("two leaked loads give the route and the registry back in either start order", async () => {
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    const rootManager = (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const rootPi = publishedRoot().pi;

    // Two child sessions load from finished constructions concurrently, as two spawns in the same cwd can: each
    // factory publishes over the last, so neither start is the LIFO end of the set. The set is what makes the
    // retraction order irrelevant: a fresh pair per order, because a retracted activation stays retracted.
    const leakedPair = async () => {
      const first = makePi();
      await fromTimerArmedDuringConstruction(() => subagentsExtension(first.pi));
      const second = makePi();
      await fromTimerArmedDuringConstruction(() => subagentsExtension(second.pi));
      expect(publishedRoot().pi).toBe(second.pi);
      return [first, second] as const;
    };

    for (const order of ["first then second", "second then first"]) {
      const [first, second] = await leakedPair();
      const [a, b] = order === "first then second" ? [first, second] : [second, first];
      await a.lifecycle.get("session_start")({ reason: "startup" }, childSessionCtx(tmp));
      // Identity retraction drops a's own entry: the other leaked publication is the newest survivor.
      expect(publishedRoot().pi).toBe(b.pi);
      await b.lifecycle.get("session_start")({ reason: "startup" }, childSessionCtx(tmp));
      expect((globalThis as Record<symbol, unknown>)[MANAGER_KEY]).toBe(rootManager);
      expect(publishedRoot().pi).toBe(rootPi);
    }
  });

  it("a subagent session's start binds no peer endpoint, so the root's sender state survives its disposal (#342)", async () => {
    // The same-cwd child shares this activation's module instance (pi's extension cache is keyed by cwd), so a leaked
    // load's endpoint lives in the root's transport state: binding one, and stopping it at the child's dispose, is what
    // cleared the root's sender state and refused main's own sends with "no endpoint is bound".
    peerSettings(tmp);
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    await vi.waitFor(() => expect(activePeer()?.sessionId).toBe("parent-session"));
    const bound = activePeer();

    const child = makePi();
    await fromTimerArmedDuringConstruction(() => subagentsExtension(child.pi));
    const childCtx = childSessionCtx(tmp);
    await child.lifecycle.get("session_start")({ reason: "startup" }, childCtx);
    // A bind is a probe plus a listen: give a listener that was started the time to land, so the count below is not
    // read before a second endpoint appears.
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The child's session ends the way a paused child's does: its runner is invalidated and it shuts down.
    await child.lifecycle.get("session_shutdown")({ reason: "quit" }, childCtx);

    expect(activePeer()?.sessionId).toBe("parent-session");
    expect(activePeer()?.socket).toBe(bound?.socket);
    // One endpoint file: the root's. A child's would be a second, and its stop would be the one that cleared the state.
    expect(readdirSync(join(tmp, "peers")).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });
});

describe("a child activation registers the child's nested tools", () => {
  const nested = (name: string) => ({
    name,
    label: name,
    description: `nested ${name}`,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [], details: undefined }),
  });

  it("hands a construction's nested tools to a load inside it, and none outside or after it", async () => {
    const tools = [nested("Agent")];
    expect(childSessionTools()).toEqual([]);
    const seen = await runInChildSessionContext(async () => childSessionTools(), tools as never);
    expect(seen).toEqual(tools);
    expect(await fromTimerArmedDuringConstruction(() => childSessionTools())).toEqual([]);
  });

  it("registers them in its own place, and none of the parent-facing tools", async () => {
    const tools = [nested("Agent"), nested("SendMessage")];
    const { pi, tools: registered } = makePi();
    await runInChildSessionContext(() => subagentsExtension(pi), tools as never);
    expect([...registered.keys()]).toEqual(["Agent", "SendMessage"]);
    expect(registered.get("Agent")).toBe(tools[0]);
    expect(registered.get("SendMessage")).toBe(tools[1]);
  });

  it("a root activation registers the parent-facing tools, never a construction's", () => {
    const { pi, tools: registered } = makePi();
    subagentsExtension(pi);
    expect(registered.get("Agent")?.description).not.toBe("nested Agent");
    expect([...registered.keys()]).toEqual(expect.arrayContaining(["Agent", "ListAgents", "SendMessage", "TaskStop"]));
  });
});
