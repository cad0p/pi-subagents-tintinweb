// A message an agent sends, as a card like the one a received message gets: whom it went to, the message as Markdown,
// and whether it arrived. Whom it went to is a link to that chat, or to that agent's own tab. Also for messages sent
// with Pi Roam's own tool, before agents had only SendMessage.
// Not the CLI's row (src/ui/tool-renderers.ts): on a page a sent message reads as a received one does.
import { Message } from "@earendil-works/elanor-react";
import type { FacetSelf, JsonObject, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { navigate, SmartToyIcon, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import * as transcript from "@earendil-works/pi-roam/v1/web/transcript";
import { type CardArgs, type CardCall, type ItemCall, type ToolCall, type ToolCard, toolCard, useOpenConversation } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ComponentType, ReactNode } from "react";
import styles from "./message-row.module.css";
import { OLD_SENDS } from "./old-sends.ts";
import { inWords } from "./refusals.ts";
import { messages, SENT } from "./words.ts";

const SEND_MESSAGE = "SendMessage";

const INFO = ["info"] as const;
const AGENTS = ["subagents"] as const;
const CHAT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An agent of another chat, as that chat named it when the message came. */
type OtherAgent = { readonly conversation: string; readonly name: string };

/** Whom a call went to, as far as the call says it. */
type Whom =
  | { readonly kind: "chat"; readonly id?: string; readonly agent?: OtherAgent }
  | { readonly kind: "agent"; readonly conversation?: string; readonly name?: string; readonly to: string }
  | { readonly kind: "text"; readonly to: string };

type Sent = {
  readonly whom: Whom;
  readonly message: string;
  /** The list of a script's calls kept only the start of the message. */
  readonly cut: boolean;
  /** What came of it, when that is more than "it arrived". */
  readonly state?: string;
  /** Why it didn't arrive, in the engine's words for a person. */
  readonly why?: string;
};

const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> => (typeof value === "object" && value !== null ? (value as JsonObject) : {});

/** A call's arguments; of a script's long call what stands before the cut (patch 0165; elsewhere nothing). */
function argsOf(args: CardArgs): { readonly args: Readonly<Record<string, unknown>>; readonly cut: boolean } {
  if (args.kind === "object") return { args: args.value, cut: false };
  const { start, last } = args as { start?: JsonObject; last?: { name: string; text: string } };
  return { args: { ...start, ...(last === undefined ? {} : { [last.name]: last.text }) }, cut: true };
}

/** A chat is known by its id alone: whatever else the call says of it may be a title this person may not read. */
function whomOf(tool: string, args: Readonly<Record<string, unknown>>, kept: Readonly<Record<string, unknown>>): Whom {
  const to = textOf(args.to)?.trim() ?? "";
  const name = textOf(kept.name);
  const named = name === undefined ? {} : { name };
  const session = to.startsWith("session:") ? to.slice("session:".length).trim() : undefined;
  const chat = textOf(kept.chat) ?? (tool === SEND_MESSAGE ? session : textOf(args.session));
  const conversation = textOf(kept.conversation);
  if (chat !== undefined || tool !== SEND_MESSAGE) {
    // "<chat>/<agent>" names an agent of that chat. Which one it is, only the result says.
    const id = /^[^/]*/.exec(chat ?? "")![0];
    if (!CHAT_ID.test(id)) return { kind: "chat" };
    return conversation === undefined || name === undefined ? { kind: "chat", id } : { kind: "chat", id, agent: { conversation, name } };
  }
  if (conversation !== undefined) return { kind: "agent", conversation, ...named, to };
  return to === "" || to === "main" || to.startsWith("@") || to.includes("*") ? { kind: "text", to } : { kind: "agent", to };
}

/** What a call says of itself. The arguments are the model's, and what is kept of a result is stored text: never trusted. */
function sentOf(call: CardCall & Pick<ItemCall, "details">): Sent {
  const { args, cut } = argsOf(call.args);
  // A script's settled call keeps its subject, any other call its details: the engine writes the same into both.
  const kept = { ...fieldsOf((call as { subject?: unknown }).subject), ...fieldsOf(call.details) };
  const [state, why] = [textOf(kept.state), textOf(kept.why)];
  return {
    whom: whomOf(call.name, args, kept),
    message: textOf(args.message) ?? "",
    cut,
    ...(state === undefined ? {} : { state }),
    ...(why === undefined ? {} : { why }),
  };
}

/** Whom it went to in words, before anything is known of the chat or the agent itself. */
const nameOf = (whom: Whom): string => (whom.kind === "chat" ? SENT.chat : whom.kind === "text" ? whom.to || SENT.someone : (whom.name ?? whom.to));

/** A link to another chat, or to one of its agents, in this tab. */
function PageLink({ href, children }: { readonly href: string; readonly children: ReactNode }) {
  return (
    <a
      className={styles.name}
      href={href}
      onClick={(event) => {
        // A click with a key held opens a tab or a window of its own, as any link.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/**
 * The chat's name as it is now, after the agent of it the message was for. One that is deleted, or that this person may
 * not open, is "another chat", without a link and without its agent's name.
 */
function ChatName({ id, agent }: { readonly id: string; readonly agent?: OtherAgent | undefined }) {
  const chat = useWorkspace(id as WorkspaceId, INFO);
  if (chat.kind !== "ready") return SENT.chat;
  const href = `/at/w/${id}`;
  const link = <PageLink href={href}>{chat.held.data.info?.name || SENT.chat}</PageLink>;
  if (agent === undefined) return link;
  return (
    <>
      <PageLink href={`${href}/-/~side/pi.subagents.pane/${encodeURIComponent(agent.conversation)}`}>{agent.name}</PageLink> {SENT.in} {link}
    </>
  );
}

/** An agent of this chat, which opens in its own tab. */
function AgentName({ whom, session }: { readonly whom: Extract<Whom, { kind: "agent" }>; readonly session: SessionId }) {
  const open = useOpenConversation();
  const agent = useSessionAgent(session, AGENTS);
  const rows = agent.kind === "ready" ? agent.held.data.subagents.rows : [];
  const conversation = whom.conversation ?? rows.find((row) => row.name === whom.to || String(row.conversation) === whom.to)?.conversation;
  if (open === undefined || conversation === undefined) return nameOf(whom);
  return (
    <button className={styles.name} onClick={() => open(conversation as ConversationKey)} type="button">
      {nameOf(whom)}
    </button>
  );
}

/**
 * That it didn't arrive, and why: as the engine kept it for the card, else as Pi Roam says why a call failed. SendMessage's
 * own answer is for the agent (which tool to ask, which chats there are): a failed call from before the engine kept a
 * reason says only that it didn't arrive.
 */
function failedWords(call: ItemCall & Partial<Pick<ToolCall, "diagnostics">>, kept: string | undefined): string {
  const thrown = call.diagnostics?.find(({ severity }) => severity === "error")?.message;
  const said = kept ?? textOf(thrown) ?? (call.name === SEND_MESSAGE ? undefined : (textOf(call.error) ?? textOf(call.output)));
  if (said === undefined) return SENT.failed(undefined);
  const { why, unknown } = inWords(said);
  return unknown ? why : SENT.failed(why);
}

/** The chat's own drawing of an answer (patch 0141); a Pi Roam without it shows the text as it was written. */
const Markdown = (transcript as { AnswerMarkdown?: ComponentType<{ readonly text: string }> }).AnswerMarkdown;

function MessageCard({ call }: { readonly call: ItemCall }) {
  const { whom, message, cut, state, why } = sentOf(call);
  const failed = call.status === "error";
  let name: ReactNode = nameOf(whom);
  if (whom.kind === "chat" && whom.id !== undefined) name = <ChatName agent={whom.agent} id={whom.id} />;
  else if (whom.kind === "agent") name = <AgentName session={call.session} whom={whom} />;
  return (
    <Message.Root align="start" aria-roledescription={SENT.role} data-pc-message={failed ? "failed" : "sent"}>
      <Message.Bubble className={styles.bubble}>
        <Message.Sender>
          <SmartToyIcon aria-hidden />
          <span className={styles.to}>
            {SENT.to} {name}
          </span>
        </Message.Sender>
        {message === "" ? null : (
          <Message.Text className={styles.text} showLessLabel={SENT.less} showMoreLabel={SENT.more}>
            {Markdown === undefined ? <p className={styles.plain}>{message}</p> : <Markdown text={message} />}
          </Message.Text>
        )}
        {cut ? <div className={styles.state}>{SENT.cut}</div> : null}
        {failed ? (
          <div className={styles.state} data-failed="">
            {failedWords(call, why)}
          </div>
        ) : (
          <div className={state === undefined ? `${styles.state} ${styles.arrived}` : styles.state}>{state ?? SENT.arrived}</div>
        )}
      </Message.Bubble>
    </Message.Root>
  );
}

const label = (verb: string) => (call: CardCall) => ({ kind: "agent" as const, verb: messages.message("words", verb), object: nameOf(sentOf(call).whom) });

/** While it runs Pi Roam draws the call's line with these words. */
const card: ToolCard & { readonly itemWhenFailed: true } = {
  describe: label(SENT.sent),
  running: label(SENT.sending),
  standalone: true,
  item: MessageCard,
  // The reason stands on the card (patch 0168; elsewhere Pi Roam's own line says that it failed).
  itemWhenFailed: true,
};

export function messageRows(self: FacetSelf): void {
  for (const tool of [SEND_MESSAGE, ...OLD_SENDS]) toolCard(self, tool, card);
}
