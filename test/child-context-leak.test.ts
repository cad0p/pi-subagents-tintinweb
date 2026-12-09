/**
 * A context created while a subagent session is constructed must not read as a child after the construction ends.
 * AsyncLocalStorage hands the store to every timer and promise created inside `run()`; with a boolean store, a root
 * activation driven from such a timer skipped the parent tools silently.
 *
 * The mirror image is the expensive one: the same read reports ROOT for a load that runs inside a finished
 * construction, so a SUBAGENT session's activation can take the process-wide root route (the manager registry and
 * `IMPL_KEY`) with its own empty manager and its own `pi`. Nested tools resolve that route per call, so every other
 * child would then list an empty roster and — once pi invalidates the leaked activation's runner — fail every
 * `SendMessage` to main with "This extension ctx is stale after session replacement or reload". The session's own
 * role entry is the fact that settles it, and it is written before the child's extensions bind.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inChildSessionContext,
  runInChildSessionContext,
  takeLeakedChildContextRead,
} from "../src/child-context.js";
import { IMPL_KEY, type ImplV1 } from "../src/impl-route.js";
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

/** A context whose session file records a subagent role, with the UI and the settings a start needs. */
function childSessionCtx(cwd: string) {
  const ctx = spawnCtx(cwd);
  ctx.sessionManager.getEntries = () => [ROLE_ENTRY];
  ctx.ui = { notify: () => {} };
  return ctx;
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

    // Its start is where the session's own role is a fact: a subagent gives the route back.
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

  it("a subagent session's start binds no peer endpoint, so the root's sender state survives its disposal (#342)", async () => {
    // The same-cwd child shares this activation's module instance (pi's extension cache is keyed by cwd), so a leaked
    // load's endpoint lives in the root's transport state: binding one, and stopping it at the child's dispose, is what
    // cleared the root's sender state and refused main's own sends with "no endpoint is bound".
    process.env.PI_AGENTS_DIR = join(tmp, "peers");
    writeFileSync(join(tmp, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    const root = makePi();
    subagentsExtension(root.pi);
    await root.lifecycle.get("session_start")({ reason: "startup" }, spawnCtx(tmp));
    await vi.waitFor(() => expect(activePeer()?.sessionId).toBe("parent-session"));
    const bound = activePeer();

    const child = makePi();
    await fromTimerArmedDuringConstruction(() => subagentsExtension(child.pi));
    const childCtx = childSessionCtx(tmp);
    childCtx.sessionManager.getSessionId = () => "child-session";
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
