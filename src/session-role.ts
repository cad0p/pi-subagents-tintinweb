/**
 * session-role.ts — the one entry that tells a consumer a session is a subagent (#310).
 *
 * The runner knows what a child is, but nothing about it reached the child's own session: the header's
 * `parentSession` is written by /fork and /clone too, and a reader that infers the role from its host
 * (`ctx.mode`, an argv scan) reads a host mode, not a role. So every child records itself once, as a
 * plain `custom` entry — pi keeps those out of the model's context, which is what keeps a child's
 * request byte-identical to the main session's (#304). Nothing here is shown, announced or prompted.
 *
 * The fork boundary's readers live here too (`readForkEntry`, `ownEntries`): both read the entry list a
 * fork copies, and neither belongs below a consumer that only formats what it finds there.
 */

import type { SessionEntry, SessionHeader, SessionManager } from "@earendil-works/pi-coding-agent";

/** The customType a subagent session records itself under. A consumer in another extension matches this string. */
export const ROLE_ENTRY_TYPE = "subagents:role";
/**
 * The customType a forked session records the fork boundary under (#267). A `custom` entry adds no
 * context message, so it changes no byte of the child's request; it is what the view, the output
 * transcript and a reopen read to know that the entries before it were copied from the parent.
 */
export const FORK_ENTRY_TYPE = "subagents:fork";
/** The payload's version, like the ledger's: a later shape is `v: 2`, not a new customType. */
export const ROLE_VERSION = 1;
/**
 * The role a child records. Its own value rather than a second customType, so a later kind of session
 * (a main-session marker) is a new role under the same entry type.
 */
const ROLE_SUBAGENT = "subagent";

/**
 * What a child session records about itself — only the fields that vary per agent: `writeRoleEntry`
 * stamps the version and the role. Readers take the LAST entry: a fork copies its parent's entry into the
 * child, the child's own follows, and last wins names the child.
 */
export interface SessionRole {
  /** The agent id. Absent on a direct `runAgent` call that passes none (a test, an SDK host). */
  id?: string;
  /** The readable name (#302). Absent on an unnamed agent and on one recovered from a ledger entry that predates names. */
  name?: string;
  type: string;
  /**
   * The agent's own depth: 1 top-level, 2 for a child of a child, and absent when a nested run's depth is
   * unknown — a record recovered from a ledger written before the field, which recovery treats as at the
   * branch cap (`recoveredSettings`) because that is its tool-gate policy, not a depth anyone knows.
   */
  depth?: number;
  /** The spawning agent's id; absent at the top level. An agent id, never a session: the parent's conversation is the header's `parentSession`. */
  parentAgentId?: string;
}

/**
 * Appends the role entry unless this agent's is already in the session: one per spawn, one per resumed
 * file. The check is any-match on the agent's own id, not last-wins: a fork copies its parent's entry and
 * appends its own, and either one may be the last entry of the file.
 */
export function writeRoleEntry(sessionManager: SessionManager, role: SessionRole): void {
  type Entry = { type?: unknown; customType?: unknown; data?: { id?: unknown } };
  // An id-less write always appends: its only caller starts on a manager this write is the first entry of.
  if (
    role.id !== undefined &&
    (sessionManager.getEntries() as ReadonlyArray<Entry | undefined>).some(
      (entry) => entry?.type === "custom" && entry.customType === ROLE_ENTRY_TYPE && entry.data?.id === role.id,
    )
  ) {
    return;
  }
  // A top-level agent is depth 1 by definition; a nested one whose depth is unknown says nothing rather
  // than invent 1, which the presence of `parentAgentId` would contradict (README, Session Persistence).
  const depth = role.depth ?? (role.parentAgentId === undefined ? 1 : undefined);
  sessionManager.appendCustomEntry(ROLE_ENTRY_TYPE, {
    v: ROLE_VERSION,
    role: ROLE_SUBAGENT,
    ...(role.id === undefined ? {} : { id: role.id }),
    ...(role.name === undefined ? {} : { name: role.name }),
    type: role.type,
    ...(depth === undefined ? {} : { depth }),
    ...(role.parentAgentId === undefined ? {} : { parentAgentId: role.parentAgentId }),
  });
}

/**
 * The role a session recorded, or undefined for a session that recorded none (a main session). The LAST entry wins,
 * as in `writeRoleEntry`: a fork copies its parent's entry into the child, and a child's own follows it.
 *
 * This is the fact the extension's role is settled on at `session_start`: the factory runs before a session exists,
 * so its async-context read cannot tell a subagent session from the main one (child-context.ts). A session's own
 * entries can.
 */
export function readRoleEntry(entries: readonly SessionEntry[]): SessionRole | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== ROLE_ENTRY_TYPE) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (data?.role !== ROLE_SUBAGENT) return undefined;
    return {
      type: typeof data.type === "string" ? data.type : "",
      ...(typeof data.id === "string" ? { id: data.id } : {}),
      ...(typeof data.name === "string" ? { name: data.name } : {}),
      ...(typeof data.depth === "number" ? { depth: data.depth } : {}),
      ...(typeof data.parentAgentId === "string" ? { parentAgentId: data.parentAgentId } : {}),
    };
  }
  return undefined;
}

/** What a fork records about itself, once, right after its role entry. */
export interface ForkMarker {
  /** The parent's session file, which the fork's header already names as `parentSession`; kept for a reader of the entry alone. */
  parentSession: string;
  /** The entry the copy ends at, in the parent's ids (the copy keeps them). */
  forkPointId: string;
}

/** The payload's version, like the role entry's: a later shape is `v: 2`, not a new customType. */
export const FORK_VERSION = 1;

/** Records the fork boundary. */
export function writeForkEntry(sessionManager: SessionManager, marker: ForkMarker): void {
  sessionManager.appendCustomEntry(FORK_ENTRY_TYPE, { v: FORK_VERSION, ...marker });
}

/**
 * The fork boundary a session recorded, or undefined for a session that was not forked from another.
 * The last well-formed entry wins: a fork of a fork copies its parent's marker and appends its own, and
 * the child's own is the boundary its view and its output start after. A malformed payload is skipped
 * rather than ending the search, so one bad entry cannot turn a fork's reopen back into append mode.
 */
export function readForkEntry(entries: readonly SessionEntry[]): ForkMarker | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== FORK_ENTRY_TYPE) continue;
    const data = entry.data as { parentSession?: unknown; forkPointId?: unknown } | undefined;
    if (typeof data?.parentSession !== "string" || typeof data.forkPointId !== "string") continue;
    return { parentSession: data.parentSession, forkPointId: data.forkPointId };
  }
  return undefined;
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
