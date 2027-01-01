/**
 * unread-messages.ts — what other agents wrote to the main session while it worked, until a request has it.
 *
 * pi holds such a message in the running turn's queue. Something that empties that queue without the model seeing it —
 * the terminal's Esc, an RPC client's clear — drops it, so what was dropped goes into the transcript at the end of that
 * run, without a turn: the next one reads it. Pi Roam does the same (cad0p/pc-tenant patch 0208). The state is this
 * process's: of its sessions only the main one has a queue a person can clear.
 */

import { randomUUID } from "node:crypto";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Message = Parameters<ExtensionAPI["sendMessage"]>[0] & { details: object };

const unread = new Map<string, Message>();
/** The ids of those the queue was emptied of: only these are gone, and only these go into the transcript. */
const dropped = new Set<string>();
let main: ExtensionContext | undefined;
/** The main session itself: the agents this process also runs have queues, but no person to clear one. */
let mainId: string | undefined;

/**
 * Watch pi empty the main session's queue, once per process: Esc does it inside the terminal's own code, before the run
 * ends, and tells nobody. Everything of ours still waiting there at that moment is what it took, so those ids are the
 * ones to keep. A message that arrives while the run is already ending is not among them: it stays in the queue and the
 * next turn reads it there, so it is never written twice. Only the main session counts: the agents this process runs
 * have queues of their own, and no person to clear one.
 */
export function watchQueueClears(): void {
  const shared = globalThis as { [WRAPPED_KEY]?: boolean };
  if (shared[WRAPPED_KEY] === true) return;
  const prototype = AgentSession.prototype as unknown as { clearQueue?: (...args: unknown[]) => unknown };
  const clearing = prototype.clearQueue;
  if (typeof clearing !== "function") return;
  prototype.clearQueue = function (this: unknown, ...args: unknown[]): unknown {
    if (mainId !== undefined && sessionIdOf(this) === mainId) for (const id of unread.keys()) dropped.add(id);
    return clearing.apply(this, args);
  };
  shared[WRAPPED_KEY] = true;
}

/** The mark that says this process already wraps pi's queue clear. */
const WRAPPED_KEY = Symbol.for("pi-subagents.queue-clears.v1");

/** The id of a session pi holds, for the one check the wrap makes; `undefined` where the shape is not pi's any more. */
function sessionIdOf(session: unknown): string | undefined {
  const manager = (session as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager;
  return typeof manager?.getSessionId === "function" ? manager.getSessionId() : undefined;
}

/** The main session starts with `ctx`, and with nothing unread. */
export function startUnread(ctx: ExtensionContext): void {
  watchQueueClears();
  main = ctx;
  mainId = sessionIdOf(ctx);
  unread.clear();
  dropped.clear();
}

/** Steers `message` into the main session, or starts its turn; true: the session works, and has yet to read it. */
export function steerMain(pi: ExtensionAPI, message: Message): boolean {
  const waits = main?.isIdle() === false;
  const id = randomUUID();
  const sent = waits ? { ...message, details: { ...message.details, unread: id } } : message;
  if (waits) unread.set(id, sent);
  pi.sendMessage(sent, { triggerTurn: true, deliverAs: "steer" });
  return waits;
}

/** The main session's turn took a message with these `details`. */
export function noteRead(details: unknown): void {
  const id = (details as { unread?: unknown } | undefined)?.unread;
  if (typeof id === "string") unread.delete(id);
}

/** The main session's run ended: what the queue lost goes into the transcript, without a turn. */
export function keepUnread(pi: ExtensionAPI): void {
  const lost = [...unread].filter(([id]) => dropped.has(id)).map(([, message]) => message);
  unread.clear();
  dropped.clear();
  for (const message of lost) pi.sendMessage(message, { triggerTurn: false });
}
