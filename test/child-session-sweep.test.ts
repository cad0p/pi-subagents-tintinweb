/**
 * child-session-sweep.test.ts — a child build that throws withdraws the route a leaked load claimed while it was in
 * flight.
 *
 * `createChildSession` wraps the build so the throw path gets the retraction a `session_start` would have given it
 * (agent-runner.ts). The construction's own loads cannot leak: they run in the open token and read CHILD at the
 * factory, so they publish nothing. A sibling's load that outlived its construction reads ROOT, and a spawn that
 * fails at `createAgentSession` (pi's "Invalid tools option", `core/sdk.js`) never reaches a session_start that
 * would take the claim back — the sweep is the only thing that does.
 *
 * The unit test in child-context-leak.test.ts calls `retractConstructionPublicationsSince` itself, so it stays green
 * with the wrapper's catch deleted. This one drives the real `createChildSession` over the real resource loader and
 * session manager, and only `createAgentSession` is mocked, because the assertion is about the route the wrapper
 * leaves behind, not about pi's agent loop.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createAgentSession } = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession };
});

import { createChildSession, resolveChildSettings } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { runInChildSessionContext } from "../src/child-context.js";
import { IMPL_KEY, livePublications, MANAGER_KEY, publishImpl, type RootRoute, routedRoot } from "../src/impl-route.js";
import type { NestedAgentManager } from "../src/nested-tools.js";
import type { AgentConfig } from "../src/types.js";

/** detectEnv only needs pi.exec (it reports non-git); the parent declares no active tools. */
const pi = {
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  getActiveTools: () => [] as string[],
} as unknown as ExtensionAPI;

const slot = globalThis as unknown as Record<symbol, unknown>;

/**
 * Runs `publish` in a construction that has already ended — the async context of a load that outlived its build, so
 * the factory read ROOT (child-context.ts) and the publication carries a construction that is a leak.
 */
async function leakedPublish(publish: () => void): Promise<void> {
  let fire!: () => void;
  const armed = new Promise<void>((resolve) => {
    fire = resolve;
  });
  let published!: Promise<void>;
  await runInChildSessionContext(async () => {
    published = armed.then(() => publish());
  });
  fire();
  await published;
}

let tmp: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pi-child-sweep-"));
  prevCwd = process.cwd();
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = tmp;
  process.chdir(tmp);
  createAgentSession.mockReset();
  registerAgents(
    new Map([
      [
        "sweep",
        {
          name: "sweep",
          description: "sweep",
          builtinToolNames: ["read"],
          extensions: false,
          skills: false,
          systemPrompt: "You are sweep.",
          promptMode: "replace",
        } as AgentConfig,
      ],
    ]),
  );
  delete slot[IMPL_KEY];
  delete slot[MANAGER_KEY];
  delete slot[Symbol.for("pi-subagents:root-publications")];
  delete slot[Symbol.for("pi-subagents:publish-waiters")];
});

afterEach(() => {
  registerAgents(new Map());
  process.chdir(prevCwd);
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(tmp, { recursive: true, force: true });
  delete slot[IMPL_KEY];
  delete slot[MANAGER_KEY];
  delete slot[Symbol.for("pi-subagents:root-publications")];
  delete slot[Symbol.for("pi-subagents:publish-waiters")];
});

/** The parent's context: the handles resolveChildSettings reads, and a real in-memory session. */
function parentContext(): ExtensionContext {
  return {
    cwd: tmp,
    model: undefined,
    modelRegistry: { find: () => undefined, getAvailable: () => [], getAll: () => [] },
    getSystemPrompt: () => "parent prompt",
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(tmp),
  } as unknown as ExtensionContext;
}

describe("child session construction", () => {
  it("withdraws the route a sibling's leaked load claimed while the build was in flight", async () => {
    const rootPi = { name: "root-pi" };
    const rootManager = { label: "root-manager" };
    const rootRoute: RootRoute = {
      manager: rootManager as unknown as NestedAgentManager,
      pi: rootPi as unknown as RootRoute["pi"],
    };
    // The root activation's publication: no construction, so a sweep leaves it alone.
    const rootPublication = publishImpl(() => rootRoute, () => undefined, {}, rootManager);

    const leakedManager = { label: "leaked-manager" };
    const leakedRoute: RootRoute = {
      manager: leakedManager as unknown as NestedAgentManager,
      pi: { name: "leaked-pi" } as unknown as RootRoute["pi"],
    };
    let claimedDuringBuild: unknown;
    createAgentSession.mockImplementation(async () => {
      // A sibling spawn's leaked load claims both keys while this build is in flight...
      await leakedPublish(() => publishImpl(() => leakedRoute, () => undefined, {}, leakedManager));
      claimedDuringBuild = slot[MANAGER_KEY];
      // ...and this build ends before any session_start could take the claim back.
      throw new Error('Invalid tools option: "nope" (test)');
    });

    const settings = await resolveChildSettings(parentContext(), "sweep", { pi });
    await expect(createChildSession(settings, SessionManager.inMemory(tmp), { agentId: "sweep-child" })).rejects.toThrow(
      "Invalid tools option",
    );

    // The leak really was the process route while the build ran, so the assertions below are not vacuous.
    expect(claimedDuringBuild).toBe(leakedManager);
    // The wrapper withdrew it: the root's publication is the only one left and both keys name it again.
    expect(livePublications()).toEqual([rootPublication]);
    expect(slot[MANAGER_KEY]).toBe(rootManager);
    expect(routedRoot(rootRoute).pi).toBe(rootPi);
    expect(routedRoot(rootRoute).manager).toBe(rootManager);
  });
});
