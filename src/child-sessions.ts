/**
 * child-sessions.ts — the process-level fact that a session is one this process built as a subagent's.
 *
 * The async-context read in child-context.ts answers a different question: whether a load is running inside a
 * construction. It is a hint about the current async context, and it reads ROOT for a load that runs inside a
 * *finished* construction — which is how a subagent session's activation can be mistaken for the main session's
 * and claim the process root route. This is the fact that settles the role later: a session this process built as
 * a child is a child whatever context its extensions loaded in, and a transcript that merely records a role is not
 * one (a main session that resumes a subagent transcript was not built as a child here).
 *
 * Keyed by the SessionManager instance the session is built from, because that is the identity a `session_start`
 * context carries. Process-wide under a Symbol.for key: a child in another cwd loads a fresh module instance, and a
 * module-local set would be empty exactly where the role is read. Weak, so an instance the process lets go of takes
 * its entry with it; `releaseChildSession` removes it at teardown while the instance is still around.
 */

import type { ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";

/** What a `session_start` context exposes of the session manager: the identity the role is read from. */
type SessionManagerView = ExtensionContext["sessionManager"];

const CHILD_SESSIONS_KEY = Symbol.for("pi-subagents:child-sessions");

/** The process-wide set of sessions this process is building as subagent sessions. */
function childSessions(): WeakSet<object> {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[CHILD_SESSIONS_KEY];
  if (existing instanceof WeakSet) return existing as WeakSet<object>;
  const created = new WeakSet<object>();
  holder[CHILD_SESSIONS_KEY] = created;
  return created;
}

/** Records a child session before its extensions bind, so its activation can tell what it is at `session_start`. */
export function registerChildSession(sessionManager: SessionManager): void {
  childSessions().add(sessionManager);
}

/** Drops the record when the child session is disposed. */
export function releaseChildSession(sessionManager: SessionManager): void {
  childSessions().delete(sessionManager);
}

/** Whether this process built `sessionManager` as a subagent session. */
export function isChildSession(sessionManager: SessionManagerView | undefined): boolean {
  return sessionManager !== undefined && childSessions().has(sessionManager);
}
