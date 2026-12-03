/**
 * usage-recovery.ts — the startup walk that supplies every surviving child's spend to recovery.
 *
 * A session file with no live `AgentSession` has no `getSessionStats()`, so recovery reads the
 * entries itself (`sessionFileUsage`) and follows each child's own spawn entries down the tree.
 * What the file already booked is read separately (`readAccounted`, `bookedSubagentUsage`); this
 * module only decides which totals exist, and whether the file predates the stamp at all.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type AccountedTotal, openChildSession, type SpawnedLedgerEntry, spawnsOf } from "./ledger.js";
import { type LifetimeUsage, sessionFileUsage } from "./usage.js";

/** Opens a child's session entries by file; a missing or unreadable file returns undefined. */
export type ChildEntriesReader = (sessionFile: string) => readonly SessionEntry[] | undefined;

const readChildEntries: ChildEntriesReader = (sessionFile) => openChildSession(sessionFile)?.getEntries();

/**
 * Every surviving child's own cumulative total, found by following each spawn's session file.
 *
 * The walk reads files, nothing else: a child file that is gone has no spend left to book, because
 * a removal only unlinks a file whose run's spend was already booked as usage entries. A child's own
 * spawn entries are followed too, so a nested run is recovered from its own file rather than from
 * its parent's total.
 */
export function walkUsageTotals(
  spawns: ReadonlyMap<string, SpawnedLedgerEntry>,
  readEntries: ChildEntriesReader = readChildEntries,
): Map<string, LifetimeUsage> {
  const totals = new Map<string, LifetimeUsage>();
  const queue = [...spawns.values()];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const spawn = queue.shift();
    if (!spawn || visited.has(spawn.id)) continue;
    visited.add(spawn.id);
    const entries = readEntries(spawn.sessionFile);
    if (!entries) continue;
    totals.set(spawn.id, sessionFileUsage(entries));
    queue.push(...spawnsOf(entries).values());
  }
  return totals;
}

/**
 * Whether a session file was written before this build claimed its children's spend: it has spawns
 * and no accounted entry at all. The stamp is what keeps the rule from firing twice — an empty stamp
 * is still a stamp, so a fork or a file whose children have no claim yet is not legacy. Counting
 * claims instead would read every stamped file with no claim as pre-marker and seed its children's
 * whole lifetime as booked.
 */
export function isLegacyUsageFile(spawns: ReadonlyMap<string, unknown>, stamped: boolean): boolean {
  return spawns.size > 0 && !stamped;
}

/** The stamp a legacy file gets: every spawn's total, so a quit before the next read cannot make a later start book it. */
export function legacySeeds(totals: ReadonlyMap<string, LifetimeUsage>): Record<string, AccountedTotal> {
  const seeds: Record<string, AccountedTotal> = {};
  for (const [id, total] of totals) seeds[id] = { total };
  return seeds;
}
