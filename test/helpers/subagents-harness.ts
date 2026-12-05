/**
 * subagents-harness.ts — shared test helpers for the subagents suites:
 * checkpoint-tool, get-subagent-result, checkpoint-e2e, background-lifecycle,
 * turn-gated-notification, status-note-wiring, and instruction-rendering.
 *
 * `makePi` builds the mock `ExtensionAPI` each suite registers the extension
 * against and captures what registration produced: `tools` (registerTool),
 * `lifecycle` (on), `commands` (registerCommand), and `busHandlers` (the
 * `pi.events.on` subscriptions, keyed by event name). Suites inspect those
 * maps to invoke handlers and commands directly and to assert what the
 * extension registered; the tool-only suites read `tools` alone.
 * `makeRootAndChild`, `textOf`, `agentIdOf`, `childCtx`, and `spawnCtx` are the
 * remaining shared shapes, so a change to the mock or the agent-id parsing
 * lands in one place.
 *
 * Per-suite `beforeEach`/`afterEach` stay in the suites themselves — the
 * temp-dir prefixes differ and the `setupAgent` helpers diverge on spawn
 * semantics, so they are not extracted.
 */
import { vi } from "vitest";
import { runInChildSessionContext } from "../../src/child-context.js";
import subagentsExtension from "../../src/index.js";
import { fakeModelRegistry } from "./model-registry.js";

/** Symbol under which `src/index.ts` publishes the manager handle on
 *  `globalThis` for cross-package RPC. The test suites read/write it directly
 *  to set up and tear down the singleton. */
export const MANAGER_KEY = Symbol.for("pi-subagents:manager");

/** Build the mock `ExtensionAPI` (`pi`) the extension registers against.
 *  Returns the pi mock plus the maps the suites inspect after registration:
 *  `tools` (registerTool), `lifecycle` (on), `commands` (registerCommand), and
 *  `busHandlers` (`pi.events.on` handlers, keyed by event name). */
export function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const busHandlers = new Map<string, (raw: any) => unknown>();
  const pi = {
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn((name: string, opts: any) => commands.set(name, opts)),
    registerShortcut: vi.fn((key: string, opts: any) => shortcuts.set(key, opts)),
    registerEntryRenderer: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: {
      emit: vi.fn(),
      on: vi.fn((event: string, handler: (raw: any) => unknown) => {
        busHandlers.set(event, handler);
        return vi.fn();
      }),
    },
    appendEntry: vi.fn(),
    appendUsage: vi.fn(),
    sendMessage: vi.fn(),
    getThinkingLevel: vi.fn(() => "medium"),
    setThinkingLevel: vi.fn(),
    setModel: vi.fn(async () => true),
  } as any;
  return { pi, tools, lifecycle, commands, shortcuts, busHandlers };
}

/** Simulate the production two-activation topology: the root session's
 *  activation runs first and claims the manager registry (its manager owns
 *  the agent records and the parent-facing tools), then a subagent session's
 *  activation runs with the registry already claimed — the child branch that
 *  registers the subagent-facing `checkpoint` tool. `checkpoint` resolves its
 *  record against the root manager via the global registry, exactly as in
 *  production — a single-activation harness would mask a regression there. */
export function makeRootAndChild() {
  const root = makePi();
  subagentsExtension(root.pi);
  const child = makePi();
  runInChildSessionContext(() => subagentsExtension(child.pi));
  return { root, child };
}

/** Pull the text payload out of a tool's `execute` return value. */
export const textOf = (r: any): string => r.content[0].text;

/** Resolves once the finish check has settled the record: a quiet tick after its run. */
export function settledRecord(id: string): Promise<string> | undefined {
  const manager = (globalThis as Record<symbol, { getRecord(id: string): { promise?: Promise<string> } | undefined } | undefined>)[MANAGER_KEY];
  return manager?.getRecord(id)?.promise;
}

/** Extract the Agent ID from a background-spawn tool result, asserting it's present. */
export function agentIdOf(spawn: any): string {
  const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
  if (!id) throw new Error("background spawn should surface an agent id");
  return id;
}

/** Build the `ExtensionContext` a child subagent passes to the `checkpoint`
 *  tool — only `sessionManager.getSessionId()` is read, and the suites pin
 *  the child's session ID on the record directly. */
export function childCtx(sessionId: string) {
  return {
    sessionManager: { getSessionId: vi.fn(() => sessionId) },
  } as any;
}

/** Give a stub child session the projection `streamToOutputFile` reads: one
 *  entry per message, an id per message object, as pi's session entries keep
 *  theirs across every projection rebuild. */
export function withStubProjection<
  T extends { messages: unknown[]; sessionManager: { buildSessionProjection?: unknown } },
>(session: T): T {
  let n = 0;
  const ids = new WeakMap<object, string>();
  session.sessionManager.buildSessionProjection = () => ({
    entries: session.messages.map((message) => {
      let id = ids.get(message as object);
      if (id === undefined) {
        id = `stub-entry-${++n}`;
        ids.set(message as object, id);
      }
      return { sourceEntry: { id }, messages: [message] };
    }),
  });
  return session;
}

/** Build the spawn `ExtensionContext` the `Agent` tool reads. Identical shape
 *  across the three suites; the only per-call variance is `cwd`, so it is the
 *  sole parameter. */
export function spawnCtx(cwd: string) {
  return {
    cwd,
    // Every value the manager snapshots at spawn (#287): a queued or deferred start reads them, never the ctx.
    sessionManager: {
      getSessionId: vi.fn(() => "parent-session"),
      getSessionFile: vi.fn(() => undefined as string | undefined),
      getSessionDir: vi.fn(() => cwd),
      getBranch: vi.fn(() => []),
      getHeader: vi.fn(() => null),
      getEntries: vi.fn(() => []),
    },
    // No `ui`: a tool-call ctx in this harness, as before (#287 needs only the session values above).
    isProjectTrusted: vi.fn(() => true),
    getSystemPrompt: vi.fn(() => "parent"),
    model: undefined,
    // A registry with a real `runtime`, so a pinned agent a suite spawns through this ctx reaches
    // pi's resolver. Empty catalog: the built-ins this harness spawns pin nothing.
    modelRegistry: fakeModelRegistry([]),
  } as any;
}
