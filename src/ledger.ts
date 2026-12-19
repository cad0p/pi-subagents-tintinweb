/**
 * ledger.ts — the custom entries a child writes into its spawner's session so a
 * crash can be recovered from the parent's session file. Entries are never sent
 * to the model (`pi.appendEntry`). Readers ignore unknown fields and versions
 * above their own.
 */

import { existsSync, statSync } from "node:fs";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { type OwnerHost, type OwnerStamp, ownerAlive } from "./owner-identity.js";
import { type AgentRecord, type EffectiveThinkingLevel, THINKING_LEVELS } from "./types.js";
import { type LifetimeUsage, readLifetimeUsage } from "./usage.js";

export const LEDGER_VERSION = 1;

/** Written once the child's session file exists. Carries the spawn inputs a recovery re-derives from. */
export interface SpawnedLedgerEntry {
  v: number;
  id: string;
  /** Readable address given at spawn. Additive and feature-detected by absence: an entry from an older
   *  release restores an unnamed record. */
  name?: string;
  type: string;
  description: string;
  sessionFile: string;
  parentId?: string;
  cwd?: string;
  worktree?: AgentRecord["worktree"];
  persistSession: boolean;
  model?: string;
  thinking?: EffectiveThinkingLevel;
  runCwd?: string;
  configCwd?: string;
  /** Additive (#360): where a `cwd` run's relative `extensions:` resolved, and the trust-checked target it runs in. */
  typeRoot?: string;
  cwdRoot?: string;
  /** The record's nesting depth, branch cap and branch root: what a recovered parent needs to nest again. Additive
   *  and feature-detected by absence — an entry from an older release restores none of them. */
  depth?: number;
  maxSubagentDepth?: number;
  rootCwd?: string;
  rootSessionId?: string;
  /**
   * Legacy: written by releases that had an `isolated` flag. Nothing reads it
   * any more, and new entries omit it — the field stays optional so a ledger
   * entry from an older session still parses instead of being dropped.
   */
  isolated?: boolean;
  spawnedAt: number;
  ownerPid: number;
  bootId?: string;
  ownerStartTime?: string;
  /**
   * The one end that leaves this entry open, written by rewriting it: a parent's settle paused the run, and a pause
   * writes no settle entry, so this is the cause a recovery reads instead of assuming the crash killed it (#298).
   * Absent on an entry from an older release; the parent's own settle entry is then the fallback (see `replayLedger`).
   */
  endedBy?: "pause";
  /**
   * When the pause happened, written by the same rewrite. A recovery dates the paused run here, so its row's
   * elapsed time ends at the pause and not at the replay (#333). Absent on an entry from an older release, and
   * on a pause the manager could not date; the parent's settle entry is then the fallback (`replayLedger`).
   */
  pausedAt?: number;
}

/**
 * The file's format stamp, and the one claim that survives #272: the seeds a pre-#272 file needs.
 * Spend is otherwise booked as `kind: "subagent"` usage entries when a read sees it, so recovery
 * compares a child's walked total against those entries rather than against this entry. It never
 * carries pi usage itself, so pi's `getSessionStats()` ignores it.
 *
 * It has its own version, separate from `LEDGER_VERSION`: spawn and record entries keep v1 so an
 * older build can still read them, while v1 accounted entries (marker-era claims, removal claims)
 * are ignored entirely — their shape means nothing to a build that books at read time.
 */
export const ACCOUNTED_ENTRY = "subagents:usage-accounted";

/** The accounted entry's layout. A v1 entry was a marker-era claim and is not read. */
export const ACCOUNTED_VERSION = 2;

/** One accounted total: a child's own cumulative session total, written when a legacy file is stamped. */
export interface AccountedTotal {
  total: LifetimeUsage;
}

/** The accounted entry's payload: latest entry per id wins. */
export interface AccountedEntry {
  v: number;
  agents: Record<string, AccountedTotal>;
}

/** Written at every resume of a child, by the process that resumed it. */
export interface ResumedLedgerEntry {
  v: number;
  id: string;
  ownerPid: number;
  bootId?: string;
  ownerStartTime?: string;
}

export function spawnedEntry(record: AgentRecord, sessionFile: string, owner: OwnerStamp): SpawnedLedgerEntry {
  return {
    v: LEDGER_VERSION,
    id: record.id,
    name: record.name,
    type: record.type,
    description: record.description,
    sessionFile,
    parentId: record.parentAgentId,
    cwd: record.cwd,
    worktree: record.worktree,
    persistSession: record.persistSession === true,
    model: record.invocation?.modelId,
    thinking: record.childSettings?.thinkingLevel,
    runCwd: record.childSettings?.effectiveCwd,
    configCwd: record.childSettings?.configCwd,
    ...(record.childSettings && record.childSettings.typeRoot !== record.childSettings.configCwd ? { typeRoot: record.childSettings.typeRoot } : {}),
    ...(record.cwdRoot !== undefined ? { cwdRoot: record.cwdRoot } : {}),
    depth: record.depth,
    maxSubagentDepth: record.maxSubagentDepth,
    rootCwd: record.rootCwd,
    rootSessionId: record.rootSessionId,
    spawnedAt: record.startedAt,
    ownerPid: owner.pid,
    bootId: owner.bootId,
    ownerStartTime: owner.startTime,
    // A pause is the only end that writes no settle entry: the manager rewrites this entry with the cause and the
    // moment, and a ledger without them still recovers the pause from the parent's settle (`replayLedger`).
    ...(record.endedBy === "pause" ? { endedBy: "pause" as const, pausedAt: record.completedAt } : {}),
  };
}

export function resumedEntry(id: string, owner: OwnerStamp): ResumedLedgerEntry {
  return { v: LEDGER_VERSION, id, ownerPid: owner.pid, bootId: owner.bootId, ownerStartTime: owner.startTime };
}

/** Opens a child's session file to resume or replay it; undefined when it is missing, empty, or not a session. */
export function openChildSession(sessionFile: string, cwd?: string): SessionManager | undefined {
  if (!existsSync(sessionFile) || statSync(sessionFile).size === 0) return undefined;
  try {
    return SessionManager.open(sessionFile, undefined, cwd);
  } catch {
    return undefined;
  }
}

/** When a session file last saved anything; the crash came after it. Undefined when the file cannot be read. */
export function lastActivityOf(sessionFile: string): number | undefined {
  const last = openChildSession(sessionFile)?.getEntries().at(-1);
  const at = last ? Date.parse(last.timestamp) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** What a child's session file says it last ran on. Precisely what a resume restores (#264). */
export interface SessionSelection {
  model?: { provider: string; modelId: string };
  thinkingLevel?: EffectiveThinkingLevel;
}

/**
 * The model and level a child's session file last recorded, for a replayed record's display.
 *
 * Deliberately an approximation: `buildSessionContext()` reports the last `model_change` or
 * assistant message (`core/session-manager.js:146-160`), while pi restores a session through
 * `getBranchSelection` (`core/virtual-models.js:29-43`), where a virtual `model_change` outranks
 * a later physical response. pi does not export it (`index.js:33`). The difference is
 * display-only — the resume itself is pi's own restore.
 */
export function sessionSelection(sessionFile: string): SessionSelection | undefined {
  const context = openChildSession(sessionFile)?.buildSessionContext();
  if (!context) return undefined;
  const thinkingLevel = THINKING_LEVELS.find((level) => level === context.thinkingLevel);
  return {
    model: context.model ?? undefined,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

/** The worktree state a settle wrote: the branch it kept (absent when nothing changed) and the checkout's HEAD. */
export interface SettledWorktree {
  branch?: string;
  baseSha: string;
}

/** The `subagents:record` fields a replay reads. */
interface SettleLedgerEntry {
  id: string;
  status: string;
  type?: string;
  description?: string;
  /** When the run ended. A paused child's recovery reads it as the time its parent ended (#298). */
  completedAt?: number;
  /** A settle `abortAll` wrote at shutdown: the run was cut short by the quit, and is recovered like a crashed one. */
  shutdown?: boolean;
  /** The run's worktree at its settle. Absent on a worktree record settled by a release that wrote no state. */
  worktree?: SettledWorktree;
}

/** A run a shutdown stopped before its spawn entry (queued, or still creating its session file): no transcript to resume from. */
export interface ShutdownStop {
  id: string;
  type?: string;
  description?: string;
}

/** Written after the shutdown-stop notice: the ids it named, so a later reopen stays quiet. */
export const SHUTDOWN_NOTICE_ENTRY = "subagent-shutdown-notice";

/** Where a record's ledger entries go: the session file of the pi that spawned it. */
export interface LedgerWriter {
  appendEntry(customType: string, data?: unknown): void;
}

export interface ReplayOptions {
  host: OwnerHost;
  /** True when this process still holds the run live (the same-process rule). */
  isLiveHere: (id: string) => boolean;
  /** When the run's session file last saved anything (its crash time); undefined when unreadable. */
  lastActivity: (sessionFile: string) => number | undefined;
  now: number;
  /**
   * The end of the run whose file this is, when a settled parent's file is replayed: a pause's cause is written into
   * the file that spawned that parent, never into its own, so a child's rewrite here cannot carry it (#333).
   */
  parentEnd?: AgentRecord["pausedBy"];
}

/** Parses an entry; a malformed one, or one from a later ledger version, is ignored. */
function readEntry<T extends { id: string; v?: number }>(data: unknown): T | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const entry = data as T;
  if (typeof entry.id !== "string") return undefined;
  if (isNewerLedgerEntry(data)) return undefined;
  return entry;
}

function ownerOf(entry: { ownerPid: number; bootId?: string; ownerStartTime?: string }): OwnerStamp {
  return { pid: entry.ownerPid, bootId: entry.bootId, startTime: entry.ownerStartTime };
}

/** A run's owner is live while it is alive; this pid counts only for a run this process still holds (F4). */
function ownerLive(owner: OwnerStamp, id: string, options: ReplayOptions): boolean {
  if (!ownerAlive(owner, options.host)) return false;
  return owner.pid !== process.pid || options.isLiveHere(id);
}

/**
 * The fields a record rebuilt from a spawn entry shares: which run it is, where it ran, and what it ran on.
 * `worktree` is the state the run's latest settle wrote. No settle at all means a first run that never kept a
 * branch; `"unknown"` is a settle an older release wrote with no state, which leaves `worktreeResult` unset so a
 * resume refuses instead of guessing.
 */
function recoveredRecord(spawned: SpawnedLedgerEntry, worktree: SettledWorktree | "unknown" | undefined) {
  return {
    id: spawned.id, name: spawned.name, type: spawned.type, description: spawned.description,
    toolUses: 0, lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 }, compactionCount: 0,
    startedAt: spawned.spawnedAt,
    sessionFile: spawned.sessionFile, persistSession: spawned.persistSession,
    parentAgentId: spawned.parentId, cwd: spawned.cwd,
    worktree: spawned.worktree && typeof worktree === "object" ? { ...spawned.worktree, baseSha: worktree.baseSha } : spawned.worktree,
    worktreeResult: worktree === "unknown" ? undefined : { hasChanges: worktree?.branch !== undefined, branch: worktree?.branch },
    runCwd: spawned.runCwd, configCwd: spawned.configCwd, typeRoot: spawned.typeRoot, cwdRoot: spawned.cwdRoot,
    // Absent on an entry from an older release: left undefined rather than defaulted, so no old entry gains a
    // capability it never had (`recoveredSettings` reads an absent depth as "at the cap" for a nested record).
    depth: spawned.depth, maxSubagentDepth: spawned.maxSubagentDepth,
    rootCwd: spawned.rootCwd, rootSessionId: spawned.rootSessionId,
    invocation: { modelId: spawned.model, requestedThinking: spawned.thinking },
    settled: true as const,
  };
}

/** The record a crashed or shutdown-stopped run becomes: settled as interrupted, its session file kept for a resume. */
function interruptedRecord(spawned: SpawnedLedgerEntry, crashCount: number, now: number, crashedAt: number | undefined, shutdown: boolean, worktree: SettledWorktree | "unknown" | undefined): AgentRecord {
  return { ...recoveredRecord(spawned, worktree), status: "interrupted", completedAt: now, interruptedAt: now, crashedAt, crashCount, stoppedAtShutdown: shutdown || undefined };
}

/** The statuses a settle ends a run with: `interrupted` reports a recovery and closes nothing, and a run in flight has not settled. */
const SETTLED_STATUSES = ["completed", "steered", "aborted", "stopped", "error"] as const;

/** A run a settle closed: the spawn entry that started it, and the status, time and worktree state it ended with. */
export interface ClosedRun {
  spawned: SpawnedLedgerEntry;
  status: (typeof SETTLED_STATUSES)[number];
  completedAt?: number;
  worktree: SettledWorktree | "unknown";
}

/**
 * The runs a session's ledger opened and a settle closed, latest entry per id — the ones `replayLedger` drops. A
 * settled parent's session file is kept while it still holds a paused descendant's ledger, and that file is reachable
 * only from the spawn entry here (#333).
 */
export function settledRuns(entries: readonly SessionEntry[]): Map<string, ClosedRun> {
  const spawns = spawnsOf(entries);
  const open = new Set<string>();
  const closed = new Map<string, ClosedRun>();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "subagent-spawned" || entry.customType === "subagent-resumed") {
      const started = readEntry<{ id: string }>(entry.data);
      if (!started) continue;
      open.add(started.id);
      closed.delete(started.id);
      continue;
    }
    if (entry.customType !== "subagents:record") continue;
    const settle = readEntry<SettleLedgerEntry>(entry.data);
    if (!settle || !open.delete(settle.id)) continue;
    const spawned = spawns.get(settle.id);
    const status = SETTLED_STATUSES.find((ended) => ended === settle.status);
    if (!spawned || !status) continue;
    closed.set(settle.id, { spawned, status, completedAt: settle.completedAt, worktree: settle.worktree ?? "unknown" });
  }
  return closed;
}

/**
 * The record a settled run comes back as when its session file still owes a paused descendant (#333). It is settled
 * and its report went out before the quit: the record is here because it owns that file, and because the pause can
 * only be continued through it.
 */
export function settledRecord(run: ClosedRun): AgentRecord {
  return { ...recoveredRecord(run.spawned, run.worktree), status: run.status, completedAt: run.completedAt, resultDelivered: true, resultConsumed: true, notified: true };
}

/**
 * Whether a ledger entry was written by a later release. One predicate for every reader: the same marker must be
 * ignored by the state replay and by the renderer, or a downgrade reports the same stop twice.
 */
export function isNewerLedgerEntry(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const { v } = data as { v?: number };
  return v !== undefined && v > LEDGER_VERSION;
}

/** The ids a shutdown-notice marker named; a malformed marker, or one from a later version, names none. */
function readNoticeIds(data: unknown): string[] {
  if (typeof data !== "object" || data === null) return [];
  const notice = data as { v?: number; ids?: unknown };
  if (isNewerLedgerEntry(data)) return [];
  if (!Array.isArray(notice.ids)) return [];
  return notice.ids.filter((id): id is string => typeof id === "string");
}

/** What a session's accounted entries say: the latest seed per id, and whether the file carries a stamp at all. */
export interface AccountedRead {
  claims: Map<string, AccountedTotal>;
  /** A v2 entry of this type was written by this build, whatever it claimed. An empty stamp counts. */
  stamped: boolean;
}

/**
 * The accounted entries a session wrote, latest per id. Only this build's version is read: a v1
 * entry is a marker-era claim whose totals this release already booked at read time, so reading it
 * as a seed would skip the same spend twice. A malformed entry claims nothing.
 *
 * The stamp and the claims are reported separately: an entry with no agents claims nothing, but it
 * still marks the file as this build's, which is what keeps the legacy rule from reading every
 * missing claim as spend to book.
 */
export function readAccounted(entries: readonly SessionEntry[]): AccountedRead {
  const claims = new Map<string, AccountedTotal>();
  let stamped = false;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== ACCOUNTED_ENTRY) continue;
    const data = entry.data as { v?: unknown; agents?: unknown } | undefined;
    if (data?.v !== ACCOUNTED_VERSION) continue;
    const agents = data.agents;
    if (typeof agents !== "object" || agents === null) continue;
    stamped = true;
    for (const [id, claim] of Object.entries(agents as Record<string, unknown>)) {
      if (typeof claim !== "object" || claim === null) continue;
      const parsed = readLifetimeUsage((claim as { total?: unknown }).total);
      if (parsed) claims.set(id, { total: parsed });
    }
  }
  return { claims, stamped };
}

/** Every spawn a session's ledger names, latest entry per id: settled runs included, which a replay drops. */
export function spawnsOf(entries: readonly SessionEntry[]): Map<string, SpawnedLedgerEntry> {
  const spawns = new Map<string, SpawnedLedgerEntry>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "subagent-spawned") continue;
    const spawned = readEntry<SpawnedLedgerEntry>(entry.data);
    if (spawned) spawns.set(spawned.id, spawned);
  }
  return spawns;
}

/**
 * The runs a shutdown stopped before their spawn entry, that no notice has named yet. A run with a spawn entry has
 * a transcript, and `replayLedger` recovers it; one stopped while queued or still starting has neither, so this scan
 * is the only record that the id is unaddressable. A later notice has already told the model.
 */
export function shutdownStops(entries: readonly SessionEntry[]): ShutdownStop[] {
  const state = new Map<string, { shutdown: boolean; type?: string; description?: string }>();
  const noticed = new Set<string>();
  const started = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "subagent-spawned" || entry.customType === "subagent-resumed") {
      const opened = readEntry<{ id: string }>(entry.data);
      if (opened) started.add(opened.id);
    } else if (entry.customType === "subagents:record") {
      const settle = readEntry<SettleLedgerEntry>(entry.data);
      if (!settle) continue;
      state.set(settle.id, settle.shutdown === true ? { shutdown: true, type: settle.type, description: settle.description } : { shutdown: false });
      if (settle.shutdown === true) noticed.delete(settle.id);
    } else if (entry.customType === SHUTDOWN_NOTICE_ENTRY) {
      for (const id of readNoticeIds(entry.data)) noticed.add(id);
    }
  }
  return [...state]
    .filter(([id, run]) => run.shutdown && !noticed.has(id) && !started.has(id))
    .map(([id, run]) => ({ id, type: run.type, description: run.description }));
}

/**
 * Replays a parent session's ledger. A run has crashed when its last spawn or
 * resume has no settle after it and its last owner is dead. A run whose last
 * settle is a shutdown stop is recovered the same way, whatever its owner: the
 * settle says it is not running. A settle with status `interrupted` closes the
 * run (its report was delivered) and extends the streak that the crash-loop
 * guard counts, except the one that delivers a shutdown stop's recovery: a
 * deliberate quit is not a crash, so it ends the streak instead.
 */
export function replayLedger(entries: readonly SessionEntry[], options: ReplayOptions): AgentRecord[] {
  const spawns = spawnsOf(entries);
  /** An open run: the entry that started it, its owner, where that start sits, and the parent end that paused it. */
  const open = new Map<string, { spawned: SpawnedLedgerEntry; owner: OwnerStamp; shutdown?: boolean; since: number; pauseEnd?: AgentRecord["pausedBy"] }>();
  /** Each id's latest settle worktree state; kept across `open.delete` so a later resume entry does not drop it. */
  const worktrees = new Map<string, SettledWorktree | "unknown">();
  const streak = new Map<string, number>();
  /** Runs whose last settle is a shutdown stop: the interrupted settle that delivers their recovery is not a crash. */
  const stopped = new Set<string>();
  for (const [at, entry] of entries.entries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "subagent-spawned") {
      const spawned = readEntry<SpawnedLedgerEntry>(entry.data);
      if (!spawned) continue;
      const prior = open.get(spawned.id);
      // A pause rewrites the spawn entry it left open: the cause changes, the run does not start again, and the end
      // the parent's settle already stamped stays. Any other spawn entry starts a new run here.
      open.set(spawned.id, {
        spawned,
        owner: ownerOf(spawned),
        ...(prior?.shutdown ? { shutdown: true } : {}),
        since: prior !== undefined && spawned.endedBy === "pause" ? prior.since : at,
        ...(prior?.pauseEnd ? { pauseEnd: prior.pauseEnd } : {}),
      });
    } else if (entry.customType === "subagent-resumed") {
      const resumed = readEntry<ResumedLedgerEntry>(entry.data);
      const spawned = resumed && spawns.get(resumed.id);
      if (resumed && spawned) {
        // A resume clears the pause cause: this run started after the pause, so its end is its own (#298).
        open.set(resumed.id, { spawned: { ...spawned, endedBy: undefined }, owner: ownerOf(resumed), since: at });
        stopped.delete(resumed.id);
      }
    } else if (entry.customType === "subagents:record") {
      const settle = readEntry<SettleLedgerEntry>(entry.data);
      if (!settle) continue;
      const run = open.get(settle.id);
      open.delete(settle.id);
      worktrees.set(settle.id, settle.worktree ?? "unknown");
      // A settle that only reports a recovery (`interrupted`) is bookkeeping, not an end: it cannot have paused a
      // child, and it must not overwrite the end that did. Every other end stamps the children still open under this
      // run, which is the fallback a ledger without the pause cause reads (#298): a child's spawn entry stays open
      // only while it runs, and only a pause leaves a child open across its parent's end. The first end after the
      // child started is the one that paused it, so a later wrap of the parent does not move that time.
      if (settle.status !== "interrupted") {
        for (const child of open.values()) {
          if (child.spawned.parentId !== settle.id || child.since >= at || child.pauseEnd) continue;
          child.pauseEnd = {
            parentId: settle.id,
            ...(typeof settle.completedAt === "number" ? { endedAt: settle.completedAt } : {}),
            ...(settle.description ? { description: settle.description } : {}),
          };
        }
      }
      const recoveredStop = stopped.delete(settle.id) && settle.status === "interrupted";
      // A run with no spawn entry has no transcript: `shutdownStops` names it instead.
      if (settle.shutdown === true && run) {
        open.set(settle.id, { ...run, shutdown: true });
        stopped.add(settle.id);
      }
      streak.set(settle.id, settle.status === "interrupted" && !recoveredStop ? (streak.get(settle.id) ?? 0) + 1 : 0);
    } else if (entry.customType === SHUTDOWN_NOTICE_ENTRY) {
      // An older release reported these shutdown stops with a notice instead of recovering them: they stay closed.
      for (const id of readNoticeIds(entry.data)) {
        if (open.get(id)?.shutdown) open.delete(id);
      }
    }
  }
  const crashed: AgentRecord[] = [];
  for (const [id, run] of open) {
    if (!run.shutdown && ownerLive(run.owner, id, options)) continue;
    const record = interruptedRecord(run.spawned, (streak.get(id) ?? 0) + 1, options.now, options.lastActivity(run.spawned.sessionFile), run.shutdown === true, worktrees.get(id));
    // A pause is recovered as one, not as a crash victim (#298): its cause is the spawn entry this release rewrote,
    // or the parent end the replay stamped while the child was still open. A resume clears both. Its elapsed time
    // ends at that pause, not at the replay (#333): the rewrite carries the moment, and a ledger written without it
    // reads the end its parent's settle stamped.
    if (run.spawned.endedBy === "pause" || run.pauseEnd !== undefined) {
      // The cause: the parent end this file recorded, or the one the caller passes for a settled parent's file, whose
      // own end went into the file that spawned it (#333).
      const pausedBy = run.pauseEnd ?? options.parentEnd;
      record.endedBy = "pause";
      if (pausedBy) record.pausedBy = pausedBy;
      const pausedAt = run.pauseEnd?.endedAt ?? (typeof run.spawned.pausedAt === "number" ? run.spawned.pausedAt : pausedBy?.endedAt);
      if (pausedAt !== undefined) record.completedAt = pausedAt;
    }
    crashed.push(record);
  }
  return crashed;
}
