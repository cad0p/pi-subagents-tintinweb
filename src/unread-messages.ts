/**
 * unread-messages.ts — what other agents wrote to the main session while it worked, until a request has it.
 *
 * pi holds such a message in the running turn's queue. Esc puts the owner's own queued texts back into the editor and
 * drops the rest of that queue without a word, so what nobody has read at the end of the run goes into the transcript
 * then, without a turn: the next one reads it. Pi Roam does the same (cad0p/pc-tenant patch 0208). The state is this
 * process's: of its sessions only the main one has a queue a person can clear.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Message = Parameters<ExtensionAPI["sendMessage"]>[0] & { details: object };

const unread = new Map<string, Message>();
let main: ExtensionContext | undefined;

/** The main session starts with `ctx`, and with nothing unread. */
export function startUnread(ctx: ExtensionContext): void {
  main = ctx;
  unread.clear();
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

/** The main session's run ended: what it left unread goes into the transcript, without a turn. */
export function keepUnread(pi: ExtensionAPI, ctx: ExtensionContext, aborted: boolean): void {
  // Only the terminal's Esc clears the queue: in the same call it puts the owner's own texts back into the editor and
  // drops the rest, this message among them. Every other end of a run — the model finishing, a failed request, a run
  // that throws — leaves a queued message in pi's queue, and the next prompt reads it from there: appending it here
  // as well would show it twice. `aborted` is the one signal that says the queue was cleared.
  if (ctx.mode !== "tui" || !aborted) return;
  const left = [...unread.values()];
  unread.clear();
  for (const message of left) pi.sendMessage(message, { triggerTurn: false });
}
