/**
 * surface.ts — the parts of the CLI's four tools that are only words and arithmetic: which agent an address names, how
 * a roster line reads, what a spawn answers, what a name may be. The engine in `engine.ts` decides what to do; this
 * file decides only what the model is told, so the sentences match the CLI's (`src/agent-access.ts`,
 * `src/agent-roster.ts`, `src/agent-name.ts`) without a second copy drifting.
 *
 * A `Record` here is one agent as this host knows it: its conversation, its name, who started it and what it is doing.
 */
import { matchesPattern, noMatchText, stopYourselfText } from "../shared/delivery-text.js";
import { safeTruncate } from "../shared/text-safety.js";
import { MIN_AGENT_ID_PREFIX, queuedInBackgroundText } from "../shared/tool-texts.js";

/** What an agent is doing, or how its last run ended: the CLI's statuses. */
export type RunState = "running" | "queued" | "completed" | "error" | "stopped";

/** One agent, as this host knows it. */
export type Record_ = {
  readonly conversation: string;
  readonly name: string;
  readonly parent?: string;
  readonly archived?: boolean;
  readonly run?: RunState;
  readonly type?: string;
  readonly description?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly tool?: string;
  readonly last?: string;
};

/** A name may never look like an id, nor take one of the special addresses (the CLI's `assertAgentName`). */
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(["main", "user", "system", "team-lead"]);

/** Why `name` cannot address an agent, or undefined when it can. The CLI's two sentences, word for word. */
export function nameRefusal(name: string): string | undefined {
  if (!NAME.test(name) || RESERVED.has(name.toLowerCase()))
    return `Agent name "${name}" is not valid: use 1-64 letters, digits, "_" or "-", and not "main", "user", "system" or "team-lead".`;
  if (/^\d{4,}$/.test(name) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name))
    return `Agent name "${name}" looks like an agent id. Pick a name a human can read.`;
  return undefined;
}

/** What an address resolved to, or the sentence refusing it. */
export type Addressed =
  | { readonly kind: "agent"; readonly record: Record_ }
  | { readonly kind: "main" }
  | { readonly kind: "parent"; readonly record: Record_ }
  | { readonly kind: "wildcard"; readonly records: readonly Record_[] }
  | { readonly kind: "session"; readonly query: string }
  /**
   * `message` is the agent's, `why` what a person reads on the message's card. `unknown`: no agent answers to it, so it
   * may be a chat.
   */
  | { readonly kind: "refused"; readonly message: string; readonly why: string; readonly unknown?: true };

const NOBODY = "There is no such agent.";
const TO_ITSELF = "The message was to the writer itself.";

/** The longest id prefix an address may use before it needs more characters. */
export const shortIdNote = "An id prefix needs at least 4 characters.";

/** The agents an address may name: the caller's own, and (for main) everything it can see. */
function addressable(me: string, records: readonly Record_[]) {
  return records.filter((record) => record.archived !== true && record.conversation !== me);
}

/**
 * Resolve a `SendMessage` `to` value locally, in the CLI's order: empty; a wildcard; `@parent`; `main`; a name; an
 * exact id; a unique id prefix of at least four characters; the caller itself. A `session:` address is not local: it
 * comes back as `session`, for the engine to deliver to another chat.
 */
export function resolveAddress(
  query: string,
  me: string,
  parent: string | undefined,
  records: readonly Record_[],
  doing: "delivered" | "stopped" = "delivered",
): Addressed {
  const asked = query.trim();
  if (asked === "") return { kind: "refused", message: 'The "to" field is empty; name an agent by name, id or wildcard.', why: "The message named nobody." };

  const forced = /^session:(.*)$/is.exec(asked);
  if (forced !== null) return { kind: "session", query: (forced[1] ?? "").trim() };

  const mine = addressable(me, records);

  if (asked.includes("*")) {
    const live = mine.filter((record) => record.run === "running" || record.run === "queued");
    const matched = live.filter((record) => matchesPattern(asked, record.name));
    if (matched.length === 0) return { kind: "refused", message: noMatchText(asked, live.map(labelOf)), why: "No such agent is working." };
    return { kind: "wildcard", records: matched };
  }

  if (asked.toLowerCase() === "@parent") {
    if (parent !== undefined) {
      const record = records.find((one) => one.conversation === parent);
      return record === undefined ? { kind: "main" } : { kind: "parent", record };
    }
    return { kind: "refused", message: 'The main session has no parent. Address an agent by name or id, or use "*".', why: TO_ITSELF };
  }

  if (asked.toLowerCase() === "main") {
    if (parent === undefined)
      return { kind: "refused", message: 'You are main; the message was not delivered. Address an agent by name or id, or use "*".', why: TO_ITSELF };
    return { kind: "main" };
  }

  const byName = mine.find((record) => record.name.toLowerCase() === asked.toLowerCase());
  if (byName !== undefined) return { kind: "agent", record: byName };
  const byId = mine.find((record) => record.conversation === asked);
  if (byId !== undefined) return { kind: "agent", record: byId };
  if (asked.length < MIN_AGENT_ID_PREFIX && /^\d+$/.test(asked)) return { kind: "refused", message: `${notFoundText(asked, doing)} ${shortIdNote}`, why: NOBODY, unknown: true };
  const prefixed = mine.filter((record) => record.conversation.startsWith(asked.toLowerCase()) || record.conversation.startsWith(asked));
  if (prefixed.length === 1) return { kind: "agent", record: prefixed[0]! };
  if (prefixed.length > 1)
    return {
      kind: "refused",
      message: `Agent id "${asked}" matches ${prefixed.length} agents: ${prefixed.map(labelOf).join(", ")}. Use more characters.`,
      why: "More than one agent has an id that starts so.",
    };

  const self = records.find((record) => record.conversation === me);
  if (self !== undefined && (self.name.toLowerCase() === asked.toLowerCase() || self.conversation === asked))
    return {
      kind: "refused",
      message:
        doing === "stopped"
          ? stopYourselfText(self.name || self.conversation)
          : `"${self.name || self.conversation}" is you; a message to yourself is not delivered.`,
      why: TO_ITSELF,
    };

  // An agent that had the name and is gone is still who was meant, not a chat with that title.
  const gone = records.some((record) => record.name.toLowerCase() === asked.toLowerCase());
  return { kind: "refused", message: notFoundText(asked, doing), why: NOBODY, ...(gone ? {} : { unknown: true as const }) };
}

/** The CLI's not-found sentence, for this host: no eviction, and no "start a new Agent" that only the CLI needs. */
export function notFoundText(query: string, doing: "delivered" | "stopped" = "delivered"): string {
  return `No agent "${query}" exists in this host: it was archived or removed, or the process that owned it exited. Nothing was ${doing}.`;
}

/** Whoever started a record, in a form the caller can copy into `to`. */
export function ownerOf(record: Record_, records: readonly Record_[]): string {
  const owner = records.find((one) => one.conversation === record.parent);
  return owner === undefined ? "main" : owner.name || owner.conversation;
}

/** How an answer names one agent: `name (type)`. */
export function agentLabelOf({ name, type, conversation }: Record_): string {
  if (type === undefined) return name || conversation;
  return name === "" ? type : `${name} (${type})`;
}

/** Whether a record is one `me` started, or one of those started. The chat itself started them all. */
export function startedBy(me: string, record: Record_, records: readonly Record_[]): boolean {
  if (!records.some((one) => one.conversation === me)) return true;
  for (let at: Record_ | undefined = record; at !== undefined; at = records.find((one) => one.conversation === at?.parent))
    if (at.parent === me) return true;
  return false;
}

/** `"name" (id)`, or the id when it has no name. */
export function labelOf(record: Pick<Record_, "conversation" | "name">): string {
  return record.name === "" ? record.conversation : `"${record.name}" (${record.conversation})`;
}

/** How long a record has been going, as the roster prints it: seconds, minutes and hours alike. */
export function elapsedText(record: Record_, now: number): string {
  const from = record.startedAt;
  if (from === undefined) return "-";
  const until = record.endedAt ?? now;
  const seconds = Math.max(0, Math.round((until - from) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** One roster line, the CLI's `rosterLine` word for word: the fields a person reads before interrupting anyone. */
export function rosterLine(record: Record_, records: readonly Record_[], now: number): string {
  return [
    `Name: ${record.name === "" ? "-" : record.name}`,
    `Id: ${record.conversation}`,
    `Owner: ${ownerOf(record, records)}`,
    `Type: ${record.type ?? "-"}`,
    `Status: ${record.run ?? "completed"}`,
    `Elapsed: ${elapsedText(record, now)}`,
    `Tool: ${record.tool ?? "-"}`,
    `Last: ${record.last ?? record.description ?? "-"}`,
  ].join(" | ");
}

/** The roster: newest first, one line each, or the CLI's empty line. */
export function rosterText(records: readonly Record_[], now: number): string {
  if (records.length === 0) return "No agents in this process.";
  return [...records]
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .map((record) => rosterLine(record, records, now))
    .join("\n");
}

/** What a spawn answers: the CLI's lines, with `Position` added only when the agent waits for a place. */
export function spawnResultText(args: {
  id: string;
  name?: string;
  type: string;
  description: string;
  nested: boolean;
  queued: boolean;
  maxConcurrent: number;
}): string {
  const lines = [
    args.nested
      ? `Nested agent ${args.queued ? "queued" : "started"} in background.`
      : `Agent ${args.queued ? "queued" : "started"} in background.`,
    `Agent ID: ${args.id}`,
    ...(args.name === undefined || args.name === "" ? [] : [`Name: ${args.name}`]),
    `Type: ${args.type}`,
    `Description: ${args.description}`,
  ];
  if (args.queued) lines.push(queuedInBackgroundText(args.maxConcurrent));
  lines.push(
    args.nested
      ? "Use ListAgents to see what is still running, or SendMessage to message one. Do not duplicate its work."
      : "Use ListAgents to see what is still running, or SendMessage to message one. Do not duplicate its work.",
  );
  return lines.join("\n");
}

/** Another chat of the person's, as the host lists it. */
export type OtherChat = { readonly id: string; readonly name: string };
/** The chats this one may write to; `more`: the host has further ones. */
export type ChatList = { readonly chats: readonly OtherChat[]; readonly more: boolean };

/** Whether `text` is a chat's whole id: the host then decides, without a look in the list. */
export const isChatId = (text: string): boolean => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text);

/** How many chats one answer names. */
export const CHATS_SHOWN = 50;
/**
 * A title is written by a person or a model: one line, without the bar between a line's fields and without the marks that
 * turn the reading direction, so that it can't look like another chat's line.
 */
export const chatTitle = ({ name }: OtherChat): string => {
  const line = name
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/\|/g, "/")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  return line.length > 120 ? line.slice(0, 119) + "…" : line;
};
const chatLine = (chat: OtherChat): string => "Name: " + (chatTitle(chat) || "-") + " | Session: " + chat.id;

const NO_CHAT = "The message named no chat.";

/**
 * Which chat `session:<name or id>` names: a whole id, or the one chat with that title, whatever its capitals, or with an
 * id that starts so (four characters at least). A chat whose title is the start of another's id doesn't catch what is
 * meant for that one: both are named. Nor is a chat taken from a list that isn't whole, where a second one may follow.
 * `list` is undefined where the host has none; the text then goes on as it was written.
 */
export function findChat(
  asked: string,
  list: ChatList | undefined,
):
  | { readonly kind: "chat"; readonly id: string; readonly name?: string }
  | { readonly kind: "refused"; readonly message: string; readonly why: string; readonly unknown?: true } {
  if (asked === "")
    return { kind: "refused", message: 'Name the chat after "session:", by its title or its id. Nothing was delivered.', why: NO_CHAT };
  if (list === undefined) return { kind: "chat", id: asked };
  const wanted = asked.toLowerCase();
  const found = list.chats.filter(
    (chat) =>
      chat.name.trim().toLowerCase() === wanted ||
      chatTitle(chat).toLowerCase() === wanted ||
      (asked.length >= MIN_AGENT_ID_PREFIX && chat.id.toLowerCase().startsWith(wanted)),
  );
  if (found.length === 1 && !list.more) return { kind: "chat", id: found[0]!.id, name: chatTitle(found[0]!) };
  if (found.length > 0)
    return {
      kind: "refused",
      message:
        `"${asked}" ${found.length === 1 ? "names this chat, and there may be another among those not read" : `names ${found.length} chats`}. ` +
        'Nothing was delivered. Use "session:<id>" with the one you mean:\n' +
        found.slice(0, CHATS_SHOWN).map(chatLine).join("\n"),
      why: "More than one chat may be meant.",
    };
  return {
    kind: "refused",
    message:
      `No chat you may write to is called "${asked}"${list.more ? " among the first " + list.chats.length : ""}. Nothing was delivered. ListAgents shows them.${untitledText(list.chats)}`,
    why: "No chat with that name takes messages from this one.",
    unknown: true,
  };
}

/** Pi Roam gives no title of a chat that somebody in this one may not open: such a chat can only be named by its id. */
function untitledText(chats: ChatList["chats"]): string {
  const count = chats.filter(({ name }) => name.trim() === "").length;
  return count === 0 ? "" : ` ${count === 1 ? "One of them has" : count + " of them have"} no title there, as when somebody in this chat may not open it: use "session:<id>" for such a chat.`;
}

/** A chat's whole id, and behind a "/" one of its agents: the address another chat's agent writes under. */
const chatAndAgent = (asked: string): { readonly id: string; readonly agent?: string } | undefined => {
  const [id = "", agent] = [asked.slice(0, 36), asked.slice(36)];
  if (!isChatId(id) || (agent !== "" && !/^\/\s*\S/.test(agent))) return undefined;
  return agent === "" ? { id } : { id, agent: agent.slice(1).trim() };
};

/** Whether `asked` starts with a chat's whole id, alone or with an agent of it: Roam decides, without a look in the list. */
export const isWholeAddress = (asked: string): boolean => chatAndAgent(asked) !== undefined;

/**
 * Whom `<chat>` or `<chat>/<agent>` names. A title may have a "/" of its own: the whole text is looked up as a chat first,
 * and only then as a chat and an agent of it. Which agents a chat has, only that chat knows: `agent` goes on as it was
 * written.
 */
export function findReceiver(
  asked: string,
  list: ChatList | undefined,
): Extract<ReturnType<typeof findChat>, { kind: "refused" }> | { readonly kind: "chat"; readonly id: string; readonly name?: string; readonly agent?: string } {
  const given = chatAndAgent(asked);
  if (given !== undefined) return { kind: "chat", ...given };
  const whole = findChat(asked, list);
  if (whole.kind === "chat" || whole.unknown !== true) return whole;
  const readings = [...asked.matchAll(/\//g)]
    .map(({ index }) => ({ chat: findChat(asked.slice(0, index).trim(), list), agent: asked.slice(index + 1).trim() }))
    .filter(({ chat, agent }) => agent !== "" && (chat.kind === "chat" || (chat.unknown !== true && chat.why !== NO_CHAT)));
  const [first] = readings;
  if (first === undefined) return whole;
  if (readings.length > 1)
    return {
      kind: "refused",
      message: `"${asked}" may be read in ${readings.length} ways, as a chat and an agent of it. Nothing was delivered. Use "session:<the chat's id>/<agent>".`,
      why: "More than one chat may be meant.",
    };
  return first.chat.kind === "chat" ? { ...first.chat, agent: first.agent } : first.chat;
}

/** The CLI's sentence for an address that is no agent and no chat, with the chats it could be; none: there are none. */
export const nowhereText = (asked: string, list: ChatList | undefined): string | undefined =>
  list === undefined || list.chats.length === 0
    ? undefined
    : `No agent or chat matches "${asked.trim()}". Other chats: ${list.chats
        .slice(0, CHATS_SHOWN)
        .map((chat) => (chat.name.trim() === "" ? `one without a title (${chat.id})` : `"${chatTitle(chat)}" (${chat.id.slice(0, 8)})`))
        .join(", ")}${list.more || list.chats.length > CHATS_SHOWN ? ", and more" : ""}. Nothing was delivered.`;

/** What the sender reads once another chat has its message. */
export const chatDeliveredText = ({ id, name }: { readonly id: string; readonly name?: string }): string =>
  `Message delivered to chat ${name ? `"${name}" (${id.slice(0, 8)})` : id}.`;

/** What the sender reads when the chat works and takes the message at its next step: queued, not in its transcript yet. */
export const chatWaitingText = ({ id, name }: { readonly id: string; readonly name?: string }): string =>
  `Chat ${name ? `"${name}" (${id.slice(0, 8)})` : id} is working: your message waits for its next step. It is not in the chat's transcript yet.`;

/** The agent of another chat a message named, as Roam found it there; `works`: it has the message itself. */
export type ReachedAgent = { readonly conversation: string; readonly name: string; readonly works: boolean };

/** What the sender reads once a message to an agent of another chat arrived: at that agent, or at its chat when it had finished. */
export const agentDeliveredText = (chat: { readonly id: string; readonly name?: string }, { name, works }: ReachedAgent): string => {
  const where = `chat ${chat.name ? `"${chat.name}" (${chat.id.slice(0, 8)})` : chat.id}`;
  return works
    ? `Message delivered to agent "${name}" in ${where}.`
    : `Agent "${name}" in ${where} has finished and was not woken. The main conversation of that chat has your message, and was told it was for "${name}".`;
};

/** The block `ListAgents` ends with: the CLI's other sessions, here the person's other chats. */
export function otherChatsText({ chats, more }: ChatList): string {
  if (chats.length === 0) return "No other chat takes messages from this one.";
  const shown = chats.slice(0, CHATS_SHOWN);
  const rest = chats.length - shown.length;
  return [
    'Other chats (message one: SendMessage({ to: "session:' + shown[0]!.id + '" }), or its name after "session:"; an agent of it while it works: "/" and the agent\'s name behind that):',
    ...shown.map(chatLine),
    ...(more ? ["There are more chats than these."] : rest > 0 ? [rest + " more."] : []),
  ].join("\n");
}

/** How a call ends that was cut while it ran, by a restart or a Stop: what it did until then nobody says. */
const CUT = new Set(["interrupted", "restart_limit", "orphaned", "faulted", "aborted"]);

/**
 * Why Roam refused a message to another chat: `text` for the agent, `why` for the page's card, which says it in a
 * person's words (`roam/refusals.ts`). A refused call has its reason in its diagnostics. `notOffered` is said only when
 * Roam didn't have the tool at all; `unknown`: the message may have arrived.
 */
export function hostRefusal(
  result: {
    readonly output?: readonly { readonly text?: string }[];
    readonly diagnostics?: readonly { readonly code?: string; readonly severity?: string; readonly message?: string }[];
  },
  notOffered: { readonly text: string; readonly why: string },
): { readonly text: string; readonly why: string; readonly unknown: boolean } {
  const errors = (result.diagnostics ?? []).filter(({ severity }) => severity === undefined || severity === "error");
  if (errors.some(({ code }) => code === "tool_unavailable")) return { ...notOffered, unknown: false };
  const said = errors.map(({ message }) => message).find(Boolean) ?? result.output?.[0]?.text ?? "Roam did not say why";
  const text = said.replace(/^agent-to-agent: /, "").replace(/([^.!?])$/, "$1.");
  // Only the host's own refusal surely sent nothing. A call that was cut, or a connection that broke, may have.
  const unknown =
    /outcome is unknown/.test(text) ||
    errors.length === 0 ||
    errors.some(({ code = "", message = "" }) => CUT.has(code) || (code === "tool_error" && !message.startsWith("agent-to-agent: ")));
  return { text, why: unknown ? "The outcome is unknown." : text, unknown };
}

/** What the page's card says of a sent message (`roam/message-row.tsx`), besides its arguments. */
export type SentNote = { readonly chat?: string; readonly conversation?: string; readonly name?: string; readonly state?: string; readonly why?: string };

/** Roam drops a script's note of a call whole when its JSON is longer than this. */
const LONGEST_SUBJECT = 1024;

/** `note` as a script keeps it: the end of its longest text goes when it is too long. */
export function subjectOf(note: SentNote): SentNote {
  const over = JSON.stringify(note).length - LONGEST_SUBJECT;
  const key = note.why !== undefined ? "why" : "state";
  const text = note[key];
  if (over <= 0 || text === undefined) return note;
  // From the top, not from `over`: a character can take up to six in JSON, so that would cut too much.
  for (let keep = Math.min(text.length, LONGEST_SUBJECT); keep > 0; keep -= 20) {
    const cut = { ...note, [key]: safeTruncate(text, keep) + "…" };
    if (JSON.stringify(cut).length <= LONGEST_SUBJECT) return cut;
  }
  return { ...note, [key]: undefined };
}
