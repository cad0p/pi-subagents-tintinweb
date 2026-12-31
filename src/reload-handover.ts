/**
 * reload-handover.ts — Passes running subagents from the activation that shuts
 * down on `/reload` to the one that starts after it.
 *
 * pi invalidates the old `pi`/`ctx` at reload, so the hand-over carries only
 * pi's own `AgentSession`s and plain DTOs. A run that is still going keeps its
 * record in the old manager (its closures touch no dead pi object); the old
 * activation reports its completions and usage through `ReloadHandover.emit`,
 * which buffers them until the new activation calls `attach`.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { DeliverOptions, SpawnOptions } from "./agent-manager.js";
import { freeName } from "./agent-name.js";
import { teardownChildSession } from "./agent-runner.js";
import type { AgentRecord, DeliverOutcome, SubagentType } from "./types.js";
import type { AgentActivity } from "./ui/agent-display.js";
import type { LifetimeUsage } from "./usage.js";

/**
 * Permanent global key. A hand-over a reader takes carries three permanent groups; a later publisher may add
 * members, never drop one of these:
 * - the methods `take`, `takeNudged`, `idleItems`, `removeItem`, `keepItems`, `attach`, `detach` and `stop`;
 * - a `draining` object carrying `runningCount`, `abortAll`, `dispose` and `ownAgents` (its `deliver` is optional,
 *   and so is the `deliverTakesSender` flag that says that `deliver` takes the sender);
 * - an `activity` `Map` of the draining runs' live activity.
 * A reader of any release takes a hand-over that carries them, whatever its version, and ignores members it does not
 * know; a hand-over that lacks them stays published for a reader that knows it. A field added after the first release
 * may be absent from an older hand-over: read it through an accessor that tolerates absence (`slotHoldersOf`,
 * `takeNudgeEntries`), never directly. Absence of an added field is never a reason to reject a hand-over.
 *
 * Spend does not cross this boundary as a pooled aggregate: the draining activation appends its reads' growth as
 * `kind: "subagent"` usage entries (#272), batched per agent and flushed before the hand-over (#335), so a successor
 * books the `usage` events it is given afterwards and nothing else. A hand-over published by a release before #272
 * carries an aggregate this reader ignores.
 *
 * A direct call on a member an older hand-over lacks is not a late failure but an immediate one: it throws inside the
 * adoption, and the hand-over it threw on has already left the store, so nothing adopts it and nothing stops it.
 *
 * The members are permanent, their signatures are not: `stop`'s `replay` sink is this release's addition, and a
 * hand-over published by an older release carries that release's `stop`, which takes no argument (`stop.length` is 0
 * there) and drops the `usage` events it never delivered. A reader of this release that stops such a hand-over loses
 * that delta silently, and this release does not take the route that would keep it: it stops an older hand-over as it
 * always has and accepts the loss as a documented limitation, not a guard to write. A reader that must have the delta
 * does not call `stop` on such a hand-over: it `attach`es a listener for its `usage` events, disposes its idle items
 * itself through `teardownChildSession`, aborts the runs (`draining.abortAll`), and disposes the pool only once every
 * record it still owns reads `settled` — `draining.ownAgents().every((r) => r.settled !== false)`. `abortAll` emits
 * nothing itself: it aborts each run's signal, and that run's messages reach `onUsage` afterwards, once
 * `session.abort()` has awaited the session's idle state — a promise that resolves at the tail of the session's
 * settle emission, after the last `message_end` was handed to subscribers. Disposing before that point drops exactly
 * the delta this paragraph is about, which is the loss #164 was filed for: `dispose()` removes the records, and
 * removing one detaches its lifecycle, which is the subscription those events ride. Three plausible predicates are
 * wrong: a record's `status`, because `abortAll` writes `stopped` in its own frame; `runningCount()`, because a pool
 * that handed its runs over reports 0; and `ownAgents()` alone, because `dispose()` empties it synchronously.
 * A detached hand-over buffers into `pending`, which nothing reads when `stop` is skipped, so detach last, once the
 * pool is gone and nothing can arrive. `stop` may detach first because its sink takes every later `usage` too, not
 * only what `pending` holds. Ending at the idle items, before `draining.abortAll`, leaves the pool, its runs and
 * their slots alive.
 */
export const HANDOVER_KEY = Symbol.for("pi-subagents:reload-handover");

/** Layout version this release publishes. Readers feature-detect the members they call; they never gate on this number. See HANDOVER_KEY. */
export const HANDOVER_VERSION = 1;

/** A record as plain data: everything except the live run handles. */
export type AgentDto = Omit<
  AgentRecord,
  "abortController" | "promise" | "session" | "lifecycle" | "transition"
>;

/** One record of a moving subtree, with the session it owns. Parents come before children. */
export interface HandoverItem {
  dto: AgentDto;
  session?: AgentSession;
}

/** Spawn options that are data. Callbacks and the abort signal belong to the activation that spawns. */
export type SpawnData = Omit<
  SpawnOptions,
  "signal" | "onToolActivity" | "onTextDelta" | "onSessionCreated" | "onTurnEnd" | "onUsage" | "onCompaction"
>;

/** A queued top-level spawn, re-spawned by the new activation under the same id. */
export interface QueuedSpec {
  id: string;
  type: SubagentType;
  prompt: string;
  options: SpawnData;
}

export type HandoverEvent =
  | { kind: "settled"; items: HandoverItem[] }
  | { kind: "usage"; dto: AgentDto; usage: LifetimeUsage }
  | { kind: "slotFreed" };

/**
 * The draining part of the old manager, as far as the hand-over needs it. Permanent, as the members named in
 * HANDOVER_KEY: a reader feature-detects these, it never gates on the hand-over's version.
 */
export interface DrainingPool {
  runningCount(): number;
  abortAll(): number;
  dispose(): void;
  /** This pool's own records only: older pools it was handed over from are listed by their own entries. */
  ownAgents(): AgentRecord[];
  /**
   * True on a pool whose `deliver` takes the sender. A pool published before that argument reads `from` as nothing, so a
   * framed message handed to it would land as a plain user turn. Optional: absent means the older signature.
   */
  deliverTakesSender?: boolean;
  /** True on a pool whose `deliver` takes a sender of another pi session (#566): an older one throws on it. */
  deliverTakesPeer?: boolean;
  /** Input for a record this pool owns. Optional: a pool from an older activation has none and takes only a running session's steer. */
  deliver?(id: string, text: string, options?: DeliverOptions): Promise<DeliverOutcome>;
}

/** Disposes the sessions of the given items: a hand-over that is stopped holds no one to adopt them. */
function disposeItems(items: HandoverItem[]): void {
  for (const item of items) if (item.session) void teardownChildSession(item.session);
}

/** A completion nudge still pending at hand-over. `target` is the owning parent of a nested child, so a reload never routes its result to the main session. */
export interface NudgeEntry {
  id: string;
  target?: string;
}

export class ReloadHandover {
  readonly version = HANDOVER_VERSION;
  private pending: HandoverEvent[] = [];
  private listener?: (event: HandoverEvent) => void;
  private items: HandoverItem[];
  private queued: QueuedSpec[];
  private nudged: NudgeEntry[];
  private stopped = false;
  /** Set by `stop`: the one consumer left for a `usage` event no activation will adopt. */
  private replay?: (dto: AgentDto, usage: LifetimeUsage) => void;

  constructor(
    items: HandoverItem[],
    queued: QueuedSpec[],
    nudged: NudgeEntry[],
    readonly draining: DrainingPool,
    /** The draining runs' live activity at hand-over, so their rows keep the running tool and counts. */
    readonly activity: ReadonlyMap<string, AgentActivity> = new Map(),
    /** The pool slots held at the hand-over. The old manager shares this set, so its releases reach it until adoption; after that they reach only the live root (`adoptableSlots`). */
    readonly slotHolders: Set<string> = new Set(),
  ) {
    this.items = items;
    this.queued = queued;
    this.nudged = nudged;
  }

  /** Hands out the queued specs; each is returned once. Idle items and nudges wait for their own accessors. */
  take(): { queued: QueuedSpec[] } {
    const taken = { queued: this.queued };
    this.queued = [];
    return taken;
  }

  /** Hands out the pending nudges; each is returned once. */
  takeNudged(): NudgeEntry[] {
    const taken = this.nudged;
    this.nudged = [];
    return taken;
  }

  /** The idle items, each held until the new activation adopts it. */
  idleItems(): HandoverItem[] {
    return [...this.items];
  }

  /** Drops an item once it is adopted. */
  removeItem(item: HandoverItem): void {
    this.items = this.items.filter((held) => held !== item);
  }

  /** Puts back items whose adoption a shutdown cut short. A stopped hand-over disposes them instead. */
  keepItems(items: HandoverItem[]): void {
    if (this.stopped) disposeItems(items);
    else this.items = [...this.items, ...items];
  }

  /**
   * Delivers an event now, or buffers it while no activation is attached. A stopped hand-over disposes what it is
   * given; its `usage` events go to the sink `stop` was given, the only consumer they have left.
   */
  emit(event: HandoverEvent): void {
    if (this.stopped) {
      if (event.kind === "settled") disposeItems(event.items);
      else if (event.kind === "usage") this.replay?.(event.dto, event.usage);
    } else if (this.listener) this.listener(event);
    else this.pending.push(event);
  }

  /** Replays buffered events in order, then delivers new ones to `listener`. */
  attach(listener: (event: HandoverEvent) => void): void {
    this.listener = listener;
    for (const event of this.pending.splice(0)) listener(event);
  }

  /** Stops delivery to the activation that is shutting down; later events buffer again. */
  detach(): void {
    this.listener = undefined;
  }

  /**
   * Ends the hand-over for good: no activation will adopt what it holds. Disposes the sessions it holds and any it is
   * given later.
   *
   * `replay` receives every `usage` event this hand-over never delivered: the ones buffered here, in order, and every
   * one `emit` is given afterwards. A stopped hand-over is never adopted, so that sink is the only reader the spend
   * has left — pass the consumer a live `usage` event goes through. The parameter is optional because it is not part
   * of the contract: a hand-over published by an older release carries that release's `stop`, which ignores it and
   * drops the events (see HANDOVER_KEY). Nothing on this side recovers that delta for it.
   */
  stop(replay?: (dto: AgentDto, usage: LifetimeUsage) => void): void {
    this.detach();
    this.stopped = true;
    this.replay = replay;
    const held = [...this.items];
    for (const event of this.pending.splice(0)) {
      if (event.kind === "settled") held.push(...event.items);
      else if (event.kind === "usage") replay?.(event.dto, event.usage);
    }
    this.items = [];
    disposeItems(held);
  }
}

/** Spawn options without the callbacks and signal, which belong to the activation that spawns. */
export function toSpawnData(options: SpawnOptions): SpawnData {
  const { signal: _signal, onToolActivity: _tool, onTextDelta: _text, onSessionCreated: _session, onTurnEnd: _turn, onUsage: _usage, onCompaction: _compaction, ...data } = options;
  return data;
}

/** Plain copy of a record for hand-over. */
export function toDto(record: AgentRecord): AgentDto {
  const { abortController: _abort, promise: _promise, session: _session, lifecycle: _lifecycle, transition: _transition, ...dto } = record;
  return dto;
}

/** Record for a new manager: the live handles are created here, the session is the one handed over. */
export function fromDto(dto: AgentDto): AgentRecord {
  return { ...dto, abortController: new AbortController(), promise: Promise.resolve(dto.result ?? "") };
}

/**
 * Whether a record from an older activation's hand-over, which carries no `resultDelivered`, is delivered. It is
 * delivered when its result was consumed, or when it settled, was announced, and its nudge is not still pending in
 * this hand-over (a nudge that is not pending was already sent). A missing flag never means announced.
 */
export function legacyDelivered(
  record: Pick<AgentRecord, "id" | "resultConsumed" | "settled" | "notified">,
  pendingNudges: ReadonlySet<string>,
): boolean {
  return record.resultConsumed === true || (record.settled === true && record.notified === true && !pendingNudges.has(record.id));
}

/**
 * Error record for a queued spec the new activation cannot start (e.g. its cwd is gone), so the failure is
 * reported. The spec's name is kept only when it is still free: a name taken while the spec waited must not
 * produce a second holder, so the record starts unnamed and its error says why.
 */
export function failedSpecDto(spec: QueuedSpec, err: unknown, records: readonly AgentRecord[]): AgentDto {
  const now = Date.now();
  const name = spec.options.name;
  const kept = name !== undefined && freeName(name, records, spec.id) ? name : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return {
    id: spec.id,
    ...(kept !== undefined ? { name: kept } : {}),
    type: spec.type,
    description: spec.options.description,
    status: "error",
    error: name === undefined || kept !== undefined
      ? message
      : `${message} (name "${name}" was taken by another agent; this run has no name)`,
    toolUses: 0,
    startedAt: now,
    completedAt: now,
    turnCount: 0,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 },
    compactionCount: 0,
  };
}

type HandoverStore = Map<string, ReloadHandover[]>;

/** Lives on globalThis: extension modules are re-imported on reload, a module-level Map would be lost. */
function store(): HandoverStore {
  const g = globalThis as typeof globalThis & { [HANDOVER_KEY]?: HandoverStore };
  g[HANDOVER_KEY] ??= new Map();
  return g[HANDOVER_KEY];
}

/** Publishes the handovers of a reloading session. Replaces what was published before. */
export function publishHandovers(sessionId: string, list: ReloadHandover[]): void {
  if (list.length > 0) store().set(sessionId, list);
  else store().delete(sessionId);
}

/** Members a reader calls on a hand-over. Permanent: a later layout may add members, never drop these. */
const HANDOVER_METHODS = ["take", "takeNudged", "idleItems", "removeItem", "keepItems", "attach", "detach", "stop"];
/** Members a reader calls on the draining pool of a hand-over. Permanent, as HANDOVER_METHODS. */
const POOL_METHODS = ["runningCount", "abortAll", "dispose", "ownAgents"];

function hasMethods(target: object, names: string[]): boolean {
  const members = target as Record<string, unknown>;
  return names.every((name) => name in target && typeof members[name] === "function");
}

/** A hand-over this release reads: it carries every member the reader calls, whatever its version. */
function isReadableHandover(value: unknown): value is ReloadHandover {
  if (typeof value !== "object" || value === null) return false;
  return (
    hasMethods(value, HANDOVER_METHODS) &&
    "draining" in value &&
    typeof value.draining === "object" &&
    value.draining !== null &&
    hasMethods(value.draining, POOL_METHODS) &&
    "activity" in value &&
    value.activity instanceof Map
  );
}

/**
 * The slots a hand-over's draining runs hold. Fields are read through these accessors, never directly: a hand-over
 * published by an older release lacks what was added after it (`slotHolders` came with the slot gate, #107).
 */
export function slotHoldersOf(handover: ReloadHandover): Set<string> {
  return (handover as { slotHolders?: Set<string> }).slotHolders ?? new Set();
}

/**
 * The slots a reloaded root takes over: the newest hand-over's, whose root was the live one and had taken over every
 * older one's. An older set is frozen since that root went live, because releases reach only the live root (#383).
 *
 * Every set also loses the runs that hold no slot. A release before #383 took over the frozen sets too, so it hands
 * finished runs on as holders, and its draining roots admit a nested spawn against their own set.
 */
export function adoptableSlots(handovers: ReloadHandover[]): Set<string> {
  const holding = new Set(
    handovers
      .flatMap((h) => h.draining.ownAgents())
      .filter((r) => r.settled === false && r.transition === undefined && r.waiting === undefined)
      .map((r) => r.id),
  );
  const sets = handovers.map(slotHoldersOf);
  for (const slots of sets) for (const id of slots) if (!holding.has(id)) slots.delete(id);
  return sets.at(-1) ?? new Set();
}

/** The pending nudges as entries: releases before nested delivery handed plain ids over. */
export function takeNudgeEntries(handover: ReloadHandover): NudgeEntry[] {
  return (handover.takeNudged() as (NudgeEntry | string)[]).map((nudge) => (typeof nudge === "string" ? { id: nudge } : nudge));
}

/** Takes the handovers this release reads; each is returned once. Any other hand-over stays published for a reader that knows it. */
export function takeHandovers(sessionId: string): ReloadHandover[] {
  const list = store().get(sessionId) ?? [];
  const unreadable = list.filter((h) => !isReadableHandover(h));
  if (unreadable.length > 0) store().set(sessionId, unreadable);
  else store().delete(sessionId);
  return list.filter(isReadableHandover);
}

/** Takes the handovers published under any other session id: the session that published them has been replaced. */
export function takeStrandedHandovers(sessionId: string): ReloadHandover[] {
  return [...store().keys()].filter((id) => id !== sessionId).flatMap((id) => takeHandovers(id));
}
