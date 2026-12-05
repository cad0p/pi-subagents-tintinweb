/**
 * ledger.ts — the custom entries a child writes into its spawner's session so a
 * crash can be recovered from the parent's session file. Entries are never sent
 * to the model (`pi.appendEntry`). Readers ignore unknown fields and versions
 * above their own.
 */

import { existsSync, statSync } from "node:fs";
import { type SessionEntry, type SessionHeader, SessionManager } from "@earendil-works/pi-coding-agent";
import { type OwnerHost, type OwnerStamp, ownerAlive } from "./owner-identity.js";
import { type AgentRecord, type EffectiveThinkingLevel, THINKING_LEVELS } from "./types.js";
import { type LifetimeUsage, readLifetimeUsage } from "./usage.js";

export const LEDGER_VERSION = 1;

/** Written once the child's session file exists. Carries the spawn inputs a recovery re-derives from. */
export interface SpawnedLedgerEntry {
  v: number;
  id: string;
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
   * Absent on an entry from an older release; the parent's own settle entry is then the fallback (see `pausedCause`).
   */
  endedBy?: "pause";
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
    depth: record.depth,
    maxSubagentDepth: record.maxSubagentDepth,
    rootCwd: record.rootCwd,
    rootSessionId: record.rootSessionId,
    spawnedAt: record.startedAt,
    ownerPid: owner.pid,
    bootId: owner.bootId,
    ownerStartTime: owner.startTime,
    // A pause is the only end that writes no settle entry: the manager rewrites this entry with the cause, and a
    // ledger without it still recovers the pause from the parent's settle (`pausedCause`).
    ...(record.endedBy === "pause" ? { endedBy: "pause" as const } : {}),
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
 * The record a crashed or shutdown-stopped run becomes: settled as interrupted, its session file kept for a
 * resume. `worktree` is the state its latest settle wrote. No settle at all means a first run that never
 * kept a branch; `"unknown"` is a settle an older release wrote with no state, which leaves `worktreeResult`
 * unset so a resume refuses instead of guessing.
 */
function interruptedRecord(spawned: SpawnedLedgerEntry, crashCount: number, now: number, crashedAt: number | undefined, shutdown: boolean, worktree: SettledWorktree | "unknown" | undefined): AgentRecord {
  return {
    id: spawned.id, type: spawned.type, description: spawned.description,
    status: "interrupted", toolUses: 0, lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 }, compactionCount: 0,
    startedAt: spawned.spawnedAt, completedAt: now, interruptedAt: now, crashedAt,
    sessionFile: spawned.sessionFile, persistSession: spawned.persistSession,
    parentAgentId: spawned.parentId, cwd: spawned.cwd,
    worktree: spawned.worktree && typeof worktree === "object" ? { ...spawned.worktree, baseSha: worktree.baseSha } : spawned.worktree,
    worktreeResult: worktree === "unknown" ? undefined : { hasChanges: worktree?.branch !== undefined, branch: worktree?.branch },
    runCwd: spawned.runCwd, configCwd: spawned.configCwd,
    // Absent on an entry from an older release: left undefined rather than defaulted, so no old entry gains a
    // capability it never had (`recoveredSettings` reads an absent depth as "at the cap" for a nested record).
    depth: spawned.depth, maxSubagentDepth: spawned.maxSubagentDepth,
    rootCwd: spawned.rootCwd, rootSessionId: spawned.rootSessionId,
    invocation: { modelId: spawned.model, requestedThinking: spawned.thinking },
    settled: true, crashCount, stoppedAtShutdown: shutdown || undefined,
  };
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
 * The entries a session wrote itself, without those a fork copied from its source. `/fork` and `pi --fork` copy the
 * source's entries with their timestamps under a new header that names the source as `parentSession`, so a copied
 * entry is no newer than that header. The runs a copied ledger entry names belong to the source session, which
 * recovers them on its own reopen: the fork must not recover them too, or two parents resume one child transcript.
 */
export function ownEntries(header: SessionHeader | null, entries: readonly SessionEntry[]): readonly SessionEntry[] {
  if (!header?.parentSession) return entries;
  const forkedAt = Date.parse(header.timestamp);
  if (Number.isNaN(forkedAt)) return entries;
  return entries.filter((entry) => !(Date.parse(entry.timestamp) <= forkedAt));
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
 * Why a recovered nested run was paused rather than killed by the crash (#298), or undefined when nothing says so.
 *
 * A pause writes no settle entry, so the cause is one of two ledger facts:
 * - this release rewrites the child's spawn entry with `endedBy: "pause"` when its parent's settle pauses it;
 * - a ledger from an older release has no such field, and the parent's own settle entry is the fallback: a child's
 *   spawn entry stays open only while it runs, and only its parent's end pauses a running child instead of settling
 *   it. The parent's end must come after the child's current run started, so a child that ran again after a pause and
 *   died in the crash is a crash victim, and a settle that only reports a recovery is not an end at all.
 *
 * The parent's end time and description ride along when the ledger has them; with no such entry the child was paused
 * but nothing in this ledger says when, and the notice reports it as unreachable instead.
 */
function pausedCause(
  run: { spawned: SpawnedLedgerEntry; since: number },
  ends: Map<string, { at: number; endedAt?: number; description?: string }>,
): { paused: boolean; end?: AgentRecord["pausedBy"] } {
  const parentId = run.spawned.parentId;
  if (parentId === undefined) return { paused: false };
  const end = ends.get(parentId);
  // The parent's end only speaks for this run when it came after the run started.
  const ended = end !== undefined && end.at > run.since;
  if (run.spawned.endedBy !== "pause" && !ended) return { paused: false };
  // The spawn entry names the cause but not the parent's end: the notice reports that child as unreachable.
  if (end === undefined || !ended) return { paused: true };
  return {
    paused: true,
    end: {
      parentId,
      ...(end.endedAt !== undefined ? { endedAt: end.endedAt } : {}),
      ...(end.description ? { description: end.description } : {}),
    },
  };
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
  /** An open run: the entry that started it, its owner, and where in the entry order that start sits. */
  const open = new Map<string, { spawned: SpawnedLedgerEntry; owner: OwnerStamp; shutdown?: boolean; since: number }>();
  /** Each id's latest settle worktree state; kept across `open.delete` so a later resume entry does not drop it. */
  const worktrees = new Map<string, SettledWorktree | "unknown">();
  /** Each id's latest settle: where it sits in the entry order, when the run ended, and what it called itself. */
  const ends = new Map<string, { at: number; endedAt?: number; description?: string }>();
  const streak = new Map<string, number>();
  /** Runs whose last settle is a shutdown stop: the interrupted settle that delivers their recovery is not a crash. */
  const stopped = new Set<string>();
  for (const [at, entry] of entries.entries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "subagent-spawned") {
      const spawned = readEntry<SpawnedLedgerEntry>(entry.data);
      if (!spawned) continue;
      open.set(spawned.id, { spawned, owner: ownerOf(spawned), since: at });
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
      // A settle that only reports a recovery (`interrupted`) is bookkeeping, not an end that could pause a child:
      // it must not overwrite the run's real end either.
      if (settle.status !== "interrupted") {
        ends.set(settle.id, { at, ...(typeof settle.completedAt === "number" ? { endedAt: settle.completedAt } : {}), ...(settle.description ? { description: settle.description } : {}) });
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
    // A pause is recovered as one, not as a crash victim (#298): the record carries its cause so the notice can say
    // when its parent ended, and a resume of that parent names it.
    const pause = pausedCause(run, ends);
    if (pause.paused) {
      record.endedBy = "pause";
      if (pause.end) record.pausedBy = pause.end;
    }
    crashed.push(record);
  }
  return crashed;
}
