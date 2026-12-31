/**
 * message-frame.ts — the one shape an agent-to-agent message carries.
 *
 * A message another agent sends is not the owner's text: it reaches the
 * recipient as a custom message whose content is a <cross-session-message>
 * frame naming the sender, Claude Code's shape. The frame is the content
 * itself, not only metadata: pi renders a custom message to the model as a
 * user-role block of that content, and the session file keeps the frame as
 * written. The module imports nothing from the manager so a cross-process
 * delivery (#306) can reuse it verbatim.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { safeTruncate, toSingleLine } from "./shared/text-safety.js";

/** Custom message type of a framed message between agents. */
export const AGENT_MESSAGE_TYPE = "pi-subagents-message";

/** The sender value of the main session: the one session whose id no tool prints. */
export const MAIN_SENDER = "main";

/** Longest sender value the frame attribute carries. */
const MAX_FROM = 64;

/** Every character a sender value may not keep. */
const DISALLOWED_FROM_CHARS = /[^A-Za-z0-9_-]/gu;

/** An opening or closing frame tag in a body, which must not form a tag of its own. */
const FRAME_TAG = /<\/?cross-session-message/gi;

/**
 * Hand a subagent's message to the main session as a framed custom message. `triggerTurn` starts a turn in
 * the main session; without it the message is queued and delivered at its next boundary. pi's `sendMessage`
 * is `void` and reports a failed send only to its own error channel, so no outcome is observable here.
 */
export function sendToMain(pi: ExtensionAPI, from: string, text: string, triggerTurn: boolean, fromId?: string): void {
  pi.sendMessage(
    { customType: AGENT_MESSAGE_TYPE, content: crossSessionFrame(from, text, { id: fromId }), display: true, details: { from } },
    { triggerTurn, deliverAs: "steer" },
  );
}

/** Who wrote a message that came from another pi session: that session, and the agent of it that wrote, if one did. */
export interface PeerOrigin {
  session: string;
  agent?: string;
  /** That agent's short id: with it, `from-session` is the address an answer reaches the agent at. */
  agentId?: string;
}

/** Every character a session id may not keep: pi's own id alphabet, and only that. */
const DISALLOWED_SESSION_CHARS = /[^A-Za-z0-9._-]/gu;

/** Longest session id the attribute carries. */
const MAX_SESSION = 64;

/**
 * Render one agent message: the sender in an attribute, the body untouched
 * between one newline on each side. The sender is reduced to
 * `[A-Za-z0-9_-]{1,64}` so a quote, a newline or a control byte can neither
 * close the attribute nor forge a second one; a value that reduces to nothing
 * reads `unknown` rather than an empty attribute. A body that contains the
 * frame's own tag has its `<` escaped, so it cannot open or close a frame.
 *
 * An in-process frame from an agent carries `from-id`, the sender's short id, so a
 * search for the id finds its messages next to its spawn and its notification
 * (#356); `from` is written unless it repeats the id, so an unnamed agent, whose
 * `from` is its short id, is named by `from-id` alone. A cross-process frame adds
 * `from-session` (the sender's full session id, which is stable across renames and
 * unique by construction) and, when a subagent sent it, `from-agent`; `from-session` then ends in "/" and that
 * agent's short id, so an answer to `session:` and that value goes to the agent itself (#566). A message for an agent
 * of this session that the main session got in its place names it: `for-finished-agent`, or `for-agent` while the
 * session parks what comes in.
 */
export function crossSessionFrame(
  from: string,
  text: string,
  sender?: { id?: string | PeerOrigin } | (PeerOrigin & { forAgent?: { name: string; finished: boolean } }),
): string {
  const normalised = safeTruncate(toSingleLine(from).replace(DISALLOWED_FROM_CHARS, "-"), MAX_FROM);
  const value = normalised.length > 0 ? normalised : "unknown";
  const origin = sender === undefined || "session" in sender ? sender : sender.id;
  const peer = typeof origin === "object" ? origin : undefined;
  const attribute = (raw: string | undefined) => raw === undefined ? "" : safeTruncate(raw.replace(DISALLOWED_FROM_CHARS, "-"), MAX_FROM);
  const id = attribute(typeof origin === "string" ? origin : undefined);
  const session = peer === undefined ? "" : safeTruncate(peer.session.replace(DISALLOWED_SESSION_CHARS, "-"), MAX_SESSION);
  const agent = attribute(peer?.agent);
  const agentId = attribute(peer?.agentId);
  const forAgent = sender !== undefined && "session" in sender ? sender.forAgent : undefined;
  const attributes =
    (id.length > 0 && id === value ? "" : ` from="${value}"`) +
    (id.length > 0 ? ` from-id="${id}"` : "") +
    (session.length > 0 ? ` from-session="${session}${agentId.length > 0 ? `/${agentId}` : ""}"` : "") +
    (agent.length > 0 ? ` from-agent="${agent}"` : "") +
    (forAgent === undefined ? "" : ` for-${forAgent.finished ? "finished-" : ""}agent="${attribute(forAgent.name)}"`);
  const body = text.replace(FRAME_TAG, (tag) => `&lt;${tag.slice(1)}`);
  return `<cross-session-message${attributes}>\n${body}\n</cross-session-message>`;
}

/** A frame as `crossSessionFrame` writes it: the attributes in their fixed order and charsets, then the body. */
const FRAME = /^<cross-session-message(?: from="([A-Za-z0-9_-]{1,64})")?(?: from-id="([A-Za-z0-9_-]{1,64})")?(?: from-session="[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9_-]{1,64})?")?(?: from-agent="[A-Za-z0-9_-]{1,64}")?(?: for-(?:finished-)?agent="([A-Za-z0-9_-]{1,64})")?>\n([\s\S]*)\n<\/cross-session-message>$/;

/**
 * Read back a frame `crossSessionFrame` wrote: the sender a transcript names (`worker · 4d602738` for a named agent,
 * the one value otherwise), the agent it was for when the main session got it in its place, and the body between the
 * tags, as framed (a frame tag in the body stays escaped). Anything
 * else, a frame with neither `from` nor `from-id` and one whose attributes are out of shape included, reads as undefined.
 */
export function readCrossSessionFrame(content: string): { sender: string; forAgent?: string; body: string } | undefined {
  const match = FRAME.exec(content);
  const [, from, id, forAgent, body] = match ?? [];
  const sender = from !== undefined && id !== undefined ? `${from} · ${id}` : (from ?? id);
  return sender === undefined || body === undefined ? undefined : { sender, ...(forAgent === undefined ? {} : { forAgent }), body };
}
