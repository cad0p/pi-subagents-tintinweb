/**
 * A fork of a chat that no model asked for: a host's own job (pi-napkin's distill is the first) reads a chat by
 * continuing a copy of it, on the same model with the same tools, so the provider answers from its prompt cache.
 *
 * IT IS ONE OF THE CHAT'S HELPERS. It gets a row and a name like one the Agent tool started, so a person sees it in
 * the same list, opens it and stops it there, and the engine counts it like any other.
 *
 * ASKED FOR AS A TASK, BY NAME. A host's extension has no reference to this engine (in Pi Roam they are two plugins),
 * but every extension of a conversation shares its registry: `tx.createTask({ definition: { name: CHAT_FORK, version: 1,
 * initial } }, input)` runs it, a restart resumes it, and its result is the fork's answer. `initial` is
 * `chatForkInitial`'s rule.
 *
 * WHERE IT STARTS: at the chat's newest entry, and only while no run is under way. (The Agent tool's fork starts before
 * the turn that asks for it, because that turn is still open.)
 *
 * WHAT IT MAY DO: the tools in `allow`. The others stay in the request, since leaving one out would make the provider
 * read the whole chat again; a call of one is refused when it is made, also from inside a script.
 *
 * NO SECOND CHILD AFTER A RESTART: the fork is made in the commit that writes its id into the task's checkpoint, and its
 * row is known, with `allow` on it, before its first message goes.
 */
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, LiveDoc, SubmissionSettled, type TaskRuntime } from "@earendil-works/pi-durable";

/** The task's name in a conversation's registry. */
export const CHAT_FORK = "pc.subagents.chat-fork";

/** A new fork with its first message, one more message to a fork made before, or a fork put away. */
export type ChatForkInput = {
  /** The fork's name in the list; a number is added while another one has it. */
  readonly name?: string;
  readonly description?: string;
  /** The tools it may call, by name. */
  readonly allow?: string[];
  readonly prompt?: string;
  /** A model of its own; absent is the chat's, which is what the prompt cache answers for. */
  readonly model?: { provider: string; model: string };
  /** How long (ms) it may take from the moment its message goes, so waiting for the chat's own turn costs it nothing; absent is no limit. */
  readonly forMs?: number;
  /** The fork made before that this is for. */
  readonly to?: string;
  readonly archive?: boolean;
};

export type ChatForkResult = {
  readonly conversation: string;
  /** The chat's entry the fork continues from, on the answer to its first message. */
  readonly at?: number;
  /** How long (ms) it took from the moment its message went. */
  readonly tookMs?: number;
  readonly state: "answered" | "stopped" | "failed" | "archived";
  /** Its answer, or why there is none. */
  readonly text: string;
};

export type ChatForkState =
  | { phase: "make" }
  | { phase: "row"; fork: string; at: number }
  | { phase: "send"; fork: string; at?: number }
  | { phase: "settled"; fork: string; at?: number; sentAt: number }
  | { phase: "archive"; fork: string };

/** Where a task starts, from its input alone. */
export function chatForkInitial(input: ChatForkInput): ChatForkState {
  if (input.to === undefined) return { phase: "make" };
  return { phase: input.archive === true ? "archive" : "send", fork: input.to };
}

/** What the engine gives it: its rows, and the session's own registration of a helper. */
export type ChatForkEngine = {
  enter(runtime: object, context: Context): Promise<Context>;
  /** The host's own message from an agent, whose end wakes the task `notify` under the key "settled-1". */
  draft(text: string, author: object, requestId: string, notify: unknown): object;
  /** Registers the fork with the session and writes its row; safe to repeat. */
  register(
    fork: {
      conversation: string;
      parent: string;
      at: number;
      name: string;
      description: string;
      allow: string[];
      model?: { provider: string; model: string };
    },
    context: Context,
  ): Promise<void>;
  archive(conversation: string, parent: string, context: Context): Promise<void>;
  /** Resolves once the session has applied the fork's row. */
  ready(conversation: string, signal: AbortSignal, context: Context): Promise<void>;
};

type Runtime = TaskRuntime<ChatForkInput, ChatForkState, ChatForkResult, object>;

const BUSY_MS = 5_000;
const KEY = "settled-1";
/** Why a fork past its `forMs` has no answer. */
export const TOO_LONG = "it took longer than it may";

const ended = (result: ChatForkResult) => ({ status: "terminal", outcome: { status: "completed", result } }) as const;

/** The task over `engine`. */
export function chatFork(engine: ChatForkEngine) {
  return {
    definition: {
      name: CHAT_FORK,
      version: 1,
      initial: chatForkInitial,
      phases: {
        make: (_task: unknown, runtime: Runtime, context: Context) =>
          runtime.commit(async (tx) => {
            const chat = runtime.conversationId;
            if ((await tx.doc(LiveDoc, chat)).run !== undefined)
              return { status: "sleeping", until: runtime.now() + BUSY_MS, checkpoint: { phase: "make" } };
            const at = await tx.latestEntryId(chat);
            if (at === undefined) return ended({ conversation: "", state: "failed", text: "The chat is empty." });
            const made = await tx.forkConversation(chat, at, { ownership: { kind: "task", taskId: runtime.taskId } });
            return { status: "running", checkpoint: { phase: "row", fork: String(made.id), at: Number(at) } };
          }, context),
        row: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at } = task.state.checkpoint;
          const { name = "fork", description = "", allow = [], model } = task.input as ChatForkInput;
          await engine.register({ conversation: fork, parent: String(runtime.conversationId), at, name, description, allow, model }, context);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "send", fork, at } }), context);
        },
        send: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at } = task.state.checkpoint;
          await engine.ready(fork, runtime.signal, context);
          const target = await runtime.conversation(idOf(fork), context);
          if (target === undefined)
            return runtime.commit(() => ended({ conversation: fork, state: "failed", text: "The fork is gone." }), context);
          const author = { kind: "conversation", conversation: String(runtime.conversationId), name: "main" };
          await runtime.commit(async (tx) => {
            await target.admit(
              tx,
              engine.draft(String(task.input.prompt ?? ""), author, CHAT_FORK + ":" + String(runtime.taskId), runtime.taskId) as never,
            );
            const { forMs } = task.input as ChatForkInput;
            const sentAt = runtime.now();
            return { status: "sleeping", ...(forMs === undefined ? {} : { until: sentAt + forMs }), signals: [SubmissionSettled.key(KEY)], checkpoint: { phase: "settled", fork, sentAt, ...(at === undefined ? {} : { at }) } };
          }, context);
        },
        settled: async (task: any, runtime: Runtime, context: Context) => {
          const { fork, at, sentAt } = task.state.checkpoint;
          const about = { conversation: fork, tookMs: runtime.now() - Number(sentAt), ...(at === undefined ? {} : { at }) };
          const signal = await runtime.readSignal(SubmissionSettled, KEY, context);
          const settled = signal?.kind === "value" ? signal.value : undefined;
          if (signal?.kind !== "value") {
            // The host's time is over: what it runs ends with it, and its chat stays to be read.
            await (await runtime.conversation(idOf(fork), context))?.abort(context);
            return runtime.commit(() => ended({ ...about, state: "stopped", text: TOO_LONG }), context);
          }
          await runtime.commit(async (tx) => {
            if (settled?.type !== "input" || settled.status !== "done") {
              const reason = settled?.status === "unanswered" ? settled.reason : "no answer";
              return ended({ ...about, state: reason === "aborted" ? "stopped" : "failed", text: reason });
            }
            const message = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
            const parts = message?.role === "assistant" ? message.content : [];
            const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            return ended({ ...about, state: "answered", text });
          }, context);
        },
        archive: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork } = task.state.checkpoint;
          await engine.archive(fork, String(runtime.conversationId), context);
          await runtime.commit(() => ended({ conversation: fork, state: "archived", text: "" }), context);
        },
      },
      abort: (_task: unknown, runtime: Runtime, context: Context) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    },
  };
}

function idOf(conversation: string): ConversationId {
  return Number(conversation) as ConversationId;
}
