/**
 * impl-route.ts — Lets closures built by an earlier activation run the live code.
 *
 * pi reloads a child by calling the factories and bindings it was built with, and
 * those come from the module that created the child. Only the root activation
 * publishes its implementation on globalThis; the routed functions below look it up
 * on every call, so a child reloaded by the new code runs the new scope gate and
 * reaches the live root.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { NestedCallGate, ToolActivity } from "./agent-runner.js";
import { childConstruction } from "./child-context.js";
import type { NestedAgentManager } from "./nested-tools.js";

type ActivitySink = (activity: ToolActivity) => void;

/**
 * How a slot request ends: the run has a slot, its abort fired first, or the root that answered is draining and
 * the caller must ask the live root again.
 */
export type SlotOutcome = "granted" | "aborted" | "reroute";

/**
 * Permanent global key. The v1 members of `ImplV1` (scopeBlockReason, activityOf, root) are permanent
 * and may only be added to. A reader of any release accepts the value on this key whatever its version,
 * as long as those members are functions, and ignores fields it does not know. Without them it keeps its own code.
 */
export const IMPL_KEY = Symbol.for("pi-subagents:impl");

/** Layout version this release publishes. Readers do not gate on it; see IMPL_KEY. */
const IMPL_VERSION = 1;

/**
 * The manager registry a root publishes for cross-package callers. It travels with the impl: one activation claims
 * both, and a claim that turns out not to be the root's gives both back (see `retractImpl`).
 */
export const MANAGER_KEY = Symbol.for("pi-subagents:manager");

/** The process-wide ordered set of live publications; see `publishImpl`. */
const PUBLICATIONS_KEY = Symbol.for("pi-subagents:root-publications");

/**
 * The waiters parked for the next publish, process-wide for the same reason the keys are: a worktree spawn leaves
 * pi's extension cache on the worktree, so the next root `/reload` re-imports this graph — a gated run that waited
 * in the copy that answered `reroute` must be woken by the successor's publication in the new one.
 */
const PUBLISH_WAITERS_KEY = Symbol.for("pi-subagents:publish-waiters");

/** What nested children reach through the live root: its manager and its pi. */
export interface RootRoute {
  manager: NestedAgentManager;
  pi: ExtensionAPI;
}

/** The implementation the root activation publishes. */
export interface ImplV1 {
  version: 1;
  scopeBlockReason(gate: NestedCallGate, toolName: string): string | undefined;
  /** The live activity sink of a child by id, or undefined when the child has no record here. */
  activityOf(agentId: string): ActivitySink | undefined;
  root(): RootRoute;
  /** Optional: readers feature-detect it, and a root without it leaves a gated run uncounted. */
  acquireSlot?(agentId: string, signal: AbortSignal): Promise<SlotOutcome>;
  /** Optional, idempotent per id. */
  releaseSlot?(agentId: string): void;
}

type ImplHolder = typeof globalThis & {
  [IMPL_KEY]?: unknown;
  [MANAGER_KEY]?: unknown;
  [PUBLICATIONS_KEY]?: unknown;
  [PUBLISH_WAITERS_KEY]?: unknown;
};

/**
 * One activation's publication: the impl nested closures call and the manager registry cross-package callers read.
 * `retractImpl` takes both back — the route a load claimed by mistake (see `publishImpl`) must not be the one
 * nested tools keep.
 */
export interface ImplPublication {
  impl: ImplV1;
  manager: unknown;
  /** The child construction the publishing load ran in, if any: such a publication is a leak, never a root's claim. */
  construction: object | undefined;
}

/**
 * The live publications of the process, oldest first, and what the keys held before the first of them. Retraction
 * removes its own entry and the newest survivor takes the keys, so a retraction that is not the last one published
 * cannot put back a publication a later one superseded. Process-wide for the same reason the keys are: a child in
 * another cwd loads a fresh module instance but publishes into the same process.
 */
interface RootRegistry {
  entries: ImplPublication[];
  below: { impl: unknown; manager: unknown };
}

/** The registry of live publications, or undefined before the first one. */
function rootRegistry(): RootRegistry | undefined {
  const value = (globalThis as ImplHolder)[PUBLICATIONS_KEY];
  if (typeof value !== "object" || value === null) return undefined;
  const registry = value as Partial<RootRegistry>;
  return Array.isArray(registry.entries) && typeof registry.below === "object" ? (registry as RootRegistry) : undefined;
}

/** Writes one process-wide key, deleting it when the value is undefined. */
function setRootValue(key: symbol, value: unknown): void {
  const holder = globalThis as Record<symbol, unknown>;
  if (value === undefined) delete holder[key];
  else holder[key] = value;
}

function scopeBlockReason(gate: NestedCallGate, toolName: string): string | undefined {
  return gate.allows?.(toolName) === false ? `Tool "${toolName}" is not available to this subagent.` : undefined;
}

/**
 * Called by the root activation. Child activations never publish.
 *
 * The root, not the activation, is the publisher: a session's activation is the one whose `session_start` proves it,
 * which is why a publication can be recalled (`retractImpl`). The factory runs before that proof, and a load that
 * runs inside a finished subagent construction reads as root (child-context.ts), so it can reach this function
 * without being the root at all.
 */
export function publishImpl(
  root: () => RootRoute,
  activityOf: (agentId: string) => ActivitySink | undefined,
  slots: Pick<ImplV1, "acquireSlot" | "releaseSlot">,
  manager: unknown,
): ImplPublication {
  const impl: ImplV1 = { version: IMPL_VERSION, scopeBlockReason, activityOf, root, ...slots };
  const publication: ImplPublication = { impl, manager, construction: childConstruction() };
  const holder = globalThis as ImplHolder;
  const live = rootRegistry();
  if (live === undefined) {
    holder[PUBLICATIONS_KEY] = {
      entries: [publication],
      below: { impl: holder[IMPL_KEY], manager: holder[MANAGER_KEY] },
    } satisfies RootRegistry;
  } else {
    live.entries.push(publication);
  }
  holder[IMPL_KEY] = impl;
  holder[MANAGER_KEY] = manager;
  wakePublishWaiters();
  return publication;
}

/**
 * Retires a publication whose activation is being replaced: it leaves the ordered set, so a later retraction cannot
 * restore it, but the keys keep naming it until a successor publishes — the reload window the factory-time claim
 * exists for. Returns whether this publication was still in the set.
 */
export function retireImpl(publication: ImplPublication): boolean {
  const registry = rootRegistry();
  const index = registry?.entries.indexOf(publication) ?? -1;
  if (registry === undefined || index < 0) return false;
  registry.entries.splice(index, 1);
  return true;
}

/**
 * Takes a publication back: its entry leaves the ordered set, the newest survivor takes both keys (or what the first
 * publication replaced when none is left), and a slot waiter asks again instead of sleeping on a route that is gone.
 * Removing by identity is what makes the order irrelevant — two leaked loads retract in any order and the root is
 * what remains. Returns whether this publication was still in the set.
 */
export function retractImpl(publication: ImplPublication): boolean {
  const registry = rootRegistry();
  const index = registry?.entries.indexOf(publication) ?? -1;
  if (registry === undefined || index < 0) return false;
  // The values this set wrote: a key outside this list belongs to another publisher and is left alone, as the root
  // shutdown always did. Read before the removal, so every live publication is recognised.
  const published = [
    registry.below.impl,
    registry.below.manager,
    ...registry.entries.flatMap((entry) => [entry.impl, entry.manager]),
  ];
  registry.entries.splice(index, 1);
  const holder = globalThis as ImplHolder;
  const newest = registry.entries[registry.entries.length - 1];
  const impl = newest === undefined ? registry.below.impl : newest.impl;
  const manager = newest === undefined ? registry.below.manager : newest.manager;
  if (published.includes(holder[IMPL_KEY])) setRootValue(IMPL_KEY, impl);
  if (published.includes(holder[MANAGER_KEY])) setRootValue(MANAGER_KEY, manager);
  if (registry.entries.length === 0) delete holder[PUBLICATIONS_KEY];
  wakePublishWaiters();
  return true;
}

/** The publications live right now, for a child construction that must undo what its load claimed if it throws. */
export function livePublications(): readonly ImplPublication[] {
  return [...(rootRegistry()?.entries ?? [])];
}

/**
 * Retracts every publication added since `before` that carries a construction. A construction that throws before its
 * session starts never gets the `session_start` retraction; the only publications such a build can leave are leaks,
 * because a load of its own runs in the open token and reads CHILD at the factory, so it publishes nothing. A
 * sibling's load that outlived its construction reads ROOT and publishes with its own empty manager, and a root
 * activation's publication has no construction and is left alone.
 */
export function retractConstructionPublicationsSince(before: readonly ImplPublication[]): void {
  const registry = rootRegistry();
  if (registry === undefined) return;
  for (const publication of [...registry.entries]) {
    if (!before.includes(publication) && publication.construction !== undefined) retractImpl(publication);
  }
}

/** The waiters parked for the next publish, created on first use: every module copy resolves the same set. */
function publishWaiters(): Set<() => void> {
  const holder = globalThis as ImplHolder;
  const existing = holder[PUBLISH_WAITERS_KEY];
  if (existing instanceof Set) return existing as Set<() => void>;
  const created = new Set<() => void>();
  holder[PUBLISH_WAITERS_KEY] = created;
  return created;
}

/** Wakes every caller waiting for a route: one was published, or taken back, in any module copy. */
function wakePublishWaiters(): void {
  for (const wake of [...publishWaiters()]) wake();
}

/** The members every reader calls. Feature-detected, so a newer layout that keeps them is read too. */
type LiveImpl = Pick<ImplV1, "scopeBlockReason" | "activityOf" | "root" | "acquireSlot" | "releaseSlot">;

function isLiveImpl(value: unknown): value is LiveImpl {
  return (
    typeof value === "object" &&
    value !== null &&
    "scopeBlockReason" in value &&
    typeof value.scopeBlockReason === "function" &&
    "activityOf" in value &&
    typeof value.activityOf === "function" &&
    "root" in value &&
    typeof value.root === "function"
  );
}

function liveImpl(): LiveImpl | undefined {
  const published: unknown = (globalThis as ImplHolder)[IMPL_KEY];
  return isLiveImpl(published) ? published : undefined;
}

let degradeLogged = false;

/** Resolves at the next publish, or when the signal aborts. */
function nextPublish(signal: AbortSignal): Promise<void> {
  return new Promise((wake) => {
    const waiters = publishWaiters();
    const done = () => {
      waiters.delete(done);
      signal.removeEventListener("abort", done);
      wake();
    };
    waiters.add(done);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Takes a slot for one run from the live root. A root without a slot pair (an older release) passes the run
 * uncounted and logs once. After a reroute the caller waits for the next publish before asking again, so a waiter
 * of a draining root reaches the new root once it is live.
 */
export async function routedAcquireSlot(agentId: string, signal: AbortSignal): Promise<SlotOutcome> {
  let asked: unknown;
  // A route that was retracted after this call saw one is not the same as a process that never had one: the
  // successor publishes next, so wait for it instead of passing the run uncounted.
  let waited = false;
  for (;;) {
    if (signal.aborted) return "aborted";
    const impl = liveImpl();
    if (impl === undefined && waited) {
      await nextPublish(signal);
      continue;
    }
    if (typeof impl?.acquireSlot !== "function") {
      if (!degradeLogged) console.warn("[pi-subagents] no live slot pool; a gated run continues without a slot");
      degradeLogged = true;
      return "granted";
    }
    if (impl === asked) {
      waited = true;
      await nextPublish(signal);
      continue;
    }
    const outcome = await impl.acquireSlot(agentId, signal);
    if (outcome !== "reroute") return outcome;
    asked = impl;
  }
}

/** Gives a run's slot back to the live root, or to the caller's own pool when the live root has no slot pair. */
export function routedReleaseSlot(agentId: string, fallback: (agentId: string) => void): void {
  const impl = liveImpl();
  if (typeof impl?.releaseSlot === "function") impl.releaseSlot(agentId);
  else fallback(agentId);
}

/** Scope rule for one tool call of a child. The local rule runs when no root has published. */
export function routedScopeBlockReason(gate: NestedCallGate, toolName: string): string | undefined {
  const impl = liveImpl();
  return impl ? impl.scopeBlockReason(gate, toolName) : scopeBlockReason(gate, toolName);
}

/** Reports a failed extension binding of a child to its live activity sink, else to the caller's. */
export function routedExtensionError(extensionPath: string, agentId: string | undefined, onToolActivity?: ActivitySink): void {
  const live = agentId === undefined ? undefined : liveImpl()?.activityOf(agentId);
  (live ?? onToolActivity)?.({ type: "end", toolName: `extension-error:${extensionPath}` });
}

/** Routes a child's tool event to its live activity sink, else to the caller's. */
export function routedToolActivity(agentId: string | undefined, activity: ToolActivity, fallback: ActivitySink): void {
  const live = agentId === undefined ? undefined : liveImpl()?.activityOf(agentId);
  (live ?? fallback)(activity);
}

/** The live root's manager and pi, or the caller's own when no root has published. */
export function routedRoot(fallback: RootRoute): RootRoute {
  return liveImpl()?.root() ?? fallback;
}

/**
 * The manager that owns a parent: the live root when it owns the parent outright, else the one that created it.
 * A parent that a draining activation still holds stays with that activation, so its children are aborted,
 * moved and resumed with it.
 */
export function routedManagerFor(fallback: RootRoute, parentAgentId: string): NestedAgentManager {
  const root = routedRoot(fallback).manager;
  return root.getRecord(parentAgentId) && !root.isDraining(parentAgentId) ? root : fallback.manager;
}
