/**
 * Where a fork of a chat starts, and the fork itself: for the Agent tool (scripts/build-durable.mjs puts it in Pi Roam's
 * own source) and for a host's own job (chat-fork.ts). The rule is the CLI's too (shared/fork-rule.ts, src/fork.ts).
 */
import { AgentDoc, type ConversationId, configure, type EntryId, type EntryRecord, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { closedCall, replyStays } from "../shared/fork-rule.js";

export type Message = {
  role: string;
  toolCallId?: string;
  stopReason?: string;
  timestamp?: number;
  content?: string | { type: string; id?: string; name?: string }[];
};
export const messagesOf = (entry: EntryRecord) => (entry.model ?? []) as unknown as Message[];

/** A request cut off half-way is left out of every later one, with its calls. */
export const cutOff = ({ role, stopReason }: Message) => role === "assistant" && (stopReason === "aborted" || stopReason === "error");

export const callsOf = ({ role, content }: Message) =>
  role === "assistant" && Array.isArray(content) ? content.filter((part) => part.type === "toolCall") : [];

const PAGE = 50;

/** A conversation's entries up to `from`, newest first. */
export async function* back(tx: Tx, conversationId: ConversationId, from?: EntryId): AsyncGenerator<EntryRecord> {
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId, ...(from === undefined ? {} : { maxEntryId: from }) }, PAGE, cursor);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}

/** Where a fork starts: the entry, and the reply there whose calls the chat itself still makes. */
export type Cut = { at?: EntryId; open?: Message };

/** The cut for a fork that doesn't need `reply`: the entry before it, or `reply` itself when it must stay. */
export async function cutBefore(tx: Tx, chat: ConversationId, reply: EntryId): Promise<Cut> {
  const stays = replyStays();
  let open: Message | undefined;
  let before: EntryId | undefined;
  for await (const entry of back(tx, chat, reply)) {
    if (entry.id === reply) {
      open = messagesOf(entry).find((message) => message.role === "assistant" && !cutOff(message));
      continue;
    }
    before ??= entry.id;
    for (const message of [...messagesOf(entry)].reverse()) {
      const answer = cutOff(message) ? undefined : stays(message.role);
      if (answer !== undefined) return answer && open !== undefined ? { at: reply, open } : { at: before };
    }
  }
  return before === undefined ? {} : { at: before };
}

/**
 * Where the Agent tool's fork starts: before its caller's turn. None in the chat's first turn. A turn starts with the
 * message that asks for it, and with a reply when it goes on by itself, as after a rewind: `replyStays` is for that one.
 */
export async function forkPoint(tx: Tx, caller: ConversationId): Promise<Cut> {
  const first = (await tx.doc(LiveDoc, caller)).run?.first;
  return first === undefined ? {} : cutBefore(tx, caller, first);
}

/** Forks `chat` at `at` and closes the calls of the reply `open` there. It reads nothing: a commit's first write ends its reads. */
export async function forkAt(tx: Tx, chat: ConversationId, at: EntryId, options: Parameters<Tx["forkConversation"]>[2], open?: Message) {
  const made = await tx.forkConversation(chat, at, options);
  for (const { id = "", name = "" } of open === undefined ? [] : callsOf(open))
    await tx.appendEntry(made.id, { kind: "pc.subagents.closed-call", model: [closedCall({ id, name }, open?.timestamp ?? 0)] });
  return made;
}

/**
 * `forkAt` for a copy that goes on as its chat does (chat-profile.ts, `keepsChatModels`). A fork has the model and the
 * level its chat had at the entry `at`; the person may have picked others since, and the account he left must not read
 * the chat once more. In the same commit, so the copy is never there on the old one.
 */
export async function forkNow(...[tx, chat, at, options, open]: Parameters<typeof forkAt>) {
  const now = await modelNow(tx, chat);
  const made = await forkAt(tx, chat, at, options, open);
  await configure(tx, made.id, now);
  return made;
}

/** Puts `fork`, made by `forkAt` and not asked anything yet, on the model and the level `chat` has now. */
export async function moveToNow(tx: Tx, chat: ConversationId, fork: ConversationId): Promise<void> {
  await configure(tx, fork, await modelNow(tx, chat));
}

async function modelNow(tx: Tx, chat: ConversationId) {
  const { model, thinkingLevel } = await tx.doc(AgentDoc, chat);
  return { model: model === undefined ? null : { ...model }, thinkingLevel: thinkingLevel ?? null };
}
