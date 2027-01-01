// A message an agent sends, as a card like the one a received message gets: whom it went to, the message as Markdown,
// and whether it was read ("Waiting", then "Delivered"). Whom it went to is a link to that chat, or to that agent's own tab. Also for messages sent
// with Pi Roam's own tool, before agents had only SendMessage.
// Not the CLI's row (src/ui/tool-renderers.ts): on a page a sent message reads as a received one does.
import { Message } from "@earendil-works/elanor-react";
import type { FacetSelf, JsonObject, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import * as agentToAgent from "@earendil-works/pi-roam/v1/agent-to-agent";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { navigate, SmartToyIcon, useHeld, useMessages, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import * as transcript from "@earendil-works/pi-roam/v1/web/transcript";
import { type CardArgs, type CardCall, type ItemCall, type ToolCall, type ToolCard, toolCard, useOpenConversation } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, Fragment, type ReactNode } from "react";
import styles from "./message-row.module.css";
import { OLD_SENDS } from "./old-sends.ts";
import { whyOf } from "./refusals.ts";
import { sentWords } from "./sent-words.ts";

const SEND_MESSAGE = "SendMessage";

const INFO = ["info"] as const;
const AGENTS = ["subagents"] as const;
/** What the engine keeps when the agent it was for had finished. Of a message to many agents it keeps the list, as it is. */
const HAD_FINISHED = /^The agent had finished:/;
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
  /** No turn had read it when it was sent: the id Pi Roam says of when one has. */
  readonly waits?: string;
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
  const [state, waits, why] = [textOf(kept.state), textOf(kept.waits), textOf(kept.why)];
  return {
    whom: whomOf(call.name, args, kept),
    message: textOf(args.message) ?? "",
    cut,
    ...(state === undefined ? {} : { state }),
    ...(waits === undefined ? {} : { waits }),
    ...(why === undefined ? {} : { why }),
  };
}

/** This card's words in the reader's language. */
const useWords = () => useMessages(sentWords).t;
type Say = ReturnType<typeof useWords>;

/** Whom it went to as the call names them, before anything is known of the agent itself; a chat is never named so. */
const namedIn = (whom: Whom): string | undefined => (whom.kind === "chat" ? undefined : whom.kind === "text" ? whom.to || undefined : (whom.name ?? whom.to));
const nameOf = (whom: Whom, t: Say): string => namedIn(whom) ?? t(whom.kind === "chat" ? "anotherChat" : "anAgent");

/** What stands for a name in a line until the name itself is put there: the language decides the place. */
const FIRST = "\uE000";
const SECOND = "\uE001";
const around = (line: string, first: ReactNode, second?: ReactNode): ReactNode =>
  line.split(/([\uE000\uE001])/).filter((part) => part !== "").map((part) => <Fragment key={part}>{part === FIRST ? first : part === SECOND ? second : part}</Fragment>);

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
 * "To" and the chat's name as it is now, after the agent of it the message was for. One that is deleted, or that this
 * person may not open, is "another chat", without a link and without its agent's name.
 */
function ToChat({ id, agent }: { readonly id: string; readonly agent?: OtherAgent | undefined }) {
  const t = useWords();
  const chat = useWorkspace(id as WorkspaceId, INFO);
  if (chat.kind !== "ready") return t("to", t("anotherChat"));
  const href = `/at/w/${id}`;
  const link = <PageLink href={href}>{chat.held.data.info?.name || t("anotherChat")}</PageLink>;
  if (agent === undefined) return around(t("to", FIRST), link);
  const name = <PageLink href={`${href}/-/~side/pi.subagents.pane/${encodeURIComponent(agent.conversation)}`}>{agent.name}</PageLink>;
  return around(t("toIn", FIRST, SECOND), name, link);
}

/** An agent of this chat, which opens in its own tab. */
function AgentName({ whom, session }: { readonly whom: Extract<Whom, { kind: "agent" }>; readonly session: SessionId }) {
  const t = useWords();
  const open = useOpenConversation();
  const agent = useSessionAgent(session, AGENTS);
  const rows = agent.kind === "ready" ? agent.held.data.subagents.rows : [];
  const conversation = whom.conversation ?? rows.find((row) => row.name === whom.to || String(row.conversation) === whom.to)?.conversation;
  if (open === undefined || conversation === undefined) return nameOf(whom, t);
  return (
    <button className={styles.name} onClick={() => open(conversation as ConversationKey)} type="button">
      {nameOf(whom, t)}
    </button>
  );
}

/**
 * That it didn't arrive, and why: as the engine kept it for the card, else as Pi Roam says why a call failed. SendMessage's
 * own answer is for the agent (which tool to ask, which chats there are): a failed call from before the engine kept a
 * reason says only that it didn't arrive.
 */
function failedWords(call: ItemCall & Partial<Pick<ToolCall, "diagnostics">>, kept: string | undefined, t: Say): string {
  const thrown = call.diagnostics?.find(({ severity }) => severity === "error")?.message;
  const said = kept ?? textOf(thrown) ?? (call.name === SEND_MESSAGE ? undefined : (textOf(call.error) ?? textOf(call.output)));
  if (said === undefined) return t("failed");
  const why = whyOf(said);
  if (why.kind === "maybe") return t("maybe");
  return t("failedWhy", why.kind === "reason" ? t(why.reason) : why.kind === "onlyOwner" ? t("onlyOwner", why.owner) : why.text);
}

/** The chat's own drawing of an answer (patch 0141); a Pi Roam without it shows the text as it was written. */
const Markdown = (transcript as { AnswerMarkdown?: ComponentType<{ readonly text: string }> }).AnswerMarkdown;

/** That a turn has read it, and what came of it when that is more. */
function Arrived({ state }: { readonly state: string | undefined }) {
  const t = useWords();
  if (state === undefined) return <div className={`${styles.state} ${styles.arrived}`}>{t("arrived")}</div>;
  return <div className={styles.state}>{HAD_FINISHED.test(state) ? t("hadFinished") : state}</div>;
}

const READING = ["reading"] as const;

/** Message `waits`, unread when it was sent, as it is now. Its id names the chat that sent it, also in a copy of that chat. */
function Reading({ waits, state }: { readonly waits: string; readonly state: string | undefined }) {
  const t = useWords();
  const message = useHeld(agentToAgent.SentMessage, { session: waits.split(":")[1] as SessionId, request: waits }, READING);
  // Nothing is said, in a line of the same height, before Pi Roam has answered.
  const reading = message.kind === "ready" ? message.held.data.reading : undefined;
  if (reading === "read") return <Arrived state={state} />;
  if (reading === "gone") return <div className={styles.state}>{t("failedWhy", t("gone"))}</div>;
  return <div className={`${styles.state} ${styles.arrived}`}>{reading === undefined ? "\u00a0" : t("waiting")}</div>;
}

function MessageCard({ call }: { readonly call: ItemCall }) {
  const t = useWords();
  const { whom, message, cut, state, waits, why } = sentOf(call);
  const failed = call.status === "error";
  let to: ReactNode = t("to", nameOf(whom, t));
  if (whom.kind === "chat" && whom.id !== undefined) to = <ToChat agent={whom.agent} id={whom.id} />;
  else if (whom.kind === "agent") to = around(t("to", FIRST), <AgentName session={call.session} whom={whom} />);
  return (
    <Message.Root align="start" aria-roledescription={t("role")} data-pc-message={failed ? "failed" : "sent"}>
      <Message.Bubble className={styles.bubble}>
        <Message.Sender>
          <SmartToyIcon aria-hidden />
          <span className={styles.to}>{to}</span>
        </Message.Sender>
        {message === "" ? null : (
          <Message.Text className={styles.text} showLessLabel={t("less")} showMoreLabel={t("more")}>
            {Markdown === undefined ? <p className={styles.plain}>{message}</p> : <Markdown text={message} />}
          </Message.Text>
        )}
        {cut ? <div className={styles.state}>{t("cut")}</div> : null}
        {failed ? (
          <div className={styles.state} data-failed="">
            {failedWords(call, why, t)}
          </div>
        ) : waits === undefined ? (
          <Arrived state={state} />
        ) : (
          <Reading state={state} waits={waits} />
        )}
      </Message.Bubble>
    </Message.Root>
  );
}

/** A call's line. The language places the name, and a chat has none here. */
const label = (named: "sent" | "sending", away: "sentAway" | "sendingAway") => (call: CardCall) => {
  const object = namedIn(sentOf(call).whom);
  return object === undefined ? { kind: "agent" as const, verb: sentWords.message(away) } : { kind: "agent" as const, verb: sentWords.message(named, object), object };
};

/** While it runs Pi Roam draws the call's line with these words. */
const card: ToolCard & { readonly itemWhenFailed: true } = {
  describe: label("sent", "sentAway"),
  running: label("sending", "sendingAway"),
  standalone: true,
  item: MessageCard,
  // The reason stands on the card (patch 0168; elsewhere Pi Roam's own line says that it failed).
  itemWhenFailed: true,
};

export function messageRows(self: FacetSelf): void {
  for (const tool of [SEND_MESSAGE, ...OLD_SENDS]) toolCard(self, tool, card);
}
