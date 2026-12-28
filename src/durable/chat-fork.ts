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
 * WHERE IT STARTS: at the chat's newest entry, also while the chat works: then behind the last round whose tool calls
 * all have their results, which is where the chat's own request under way starts, so its prompt is in the cache. (The
 * Agent tool's fork starts before the turn that asks for it, because that turn is still open.)
 *
 * WHAT IT MAY DO: the tools in `allow`. The others stay in the request, since leaving one out would make the provider
 * read the whole chat again; a call of one is refused when it is made, also from inside a script.
 *
 * NO SECOND CHILD AFTER A RESTART: the fork is made in the commit that writes its id into the task's checkpoint, and its
 * row is known, with `allow` on it, before its first message goes.
 */
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryId, type EntryRecord, SubmissionSettled, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { type CacheAnswer, type CacheEvent, type CacheMiss, findCacheMiss, type ModelPriceSource } from "../shared/cache-miss.js";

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
  /** How long (ms) it may take from the moment its message goes; absent is no limit. */
  readonly forMs?: number;
  /** The fork made before that this is for. */
  readonly to?: string;
  readonly archive?: boolean;
};

export type ChatForkResult = {
  readonly conversation: string;
  /** The chat's entry the fork continues from, on the answer to its first message. */
  readonly at?: number;
  /** How long (ms) it worked from the moment its message went; not the time in which its model couldn't be reached. */
  readonly tookMs?: number;
  /**
   * On the answer to its first message: what its first request paid again of the prompt the chat's last request had
   * cached. Absent when that came from the cache, or when the provider says nothing of a cache.
   */
  readonly miss?: CacheMiss;
  readonly state: "answered" | "stopped" | "failed" | "archived";
  /** Its answer, or why there is none. */
  readonly text: string;
};

export type ChatForkState =
  | { phase: "make" }
  | { phase: "row"; fork: string; at: number; seen: number }
  | { phase: "send"; fork: string; at?: number; seen?: number }
  | { phase: "settled"; fork: string; at?: number; seen?: number; sentAt: number; over?: number }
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

const PAGE = 50;
const KEY = "settled-1";
/** How often a job past its first deadline looks for its answer. */
const ASK_MS = 5_000;
/** The least time between two looks: offline, a job with little time left keeps that little. */
const LOOK_MS = 1_000;
/** The request id of the message a job sends. */
const requestOf = (taskId: unknown) => CHAT_FORK + ":" + String(taskId);
/** Why a fork past its `forMs` has no answer. */
export const TOO_LONG = "it took longer than it may";

type Message = {
  role: string;
  toolCallId?: string;
  stopReason?: string;
  timestamp?: number;
  content?: string | { type: string; id?: string }[];
};
const messagesOf = (entry: EntryRecord) => (entry.model ?? []) as unknown as Message[];

/** A conversation's entries up to `from`, newest first. */
async function* back(tx: Tx, conversationId: ConversationId, from?: EntryId): AsyncGenerator<EntryRecord> {
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId, ...(from === undefined ? {} : { maxEntryId: from }) }, PAGE, cursor);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}

/**
 * The newest entry a chat can go on from: no tool call up to it waits for its result. Only the last round can. Called
 * while an Agent call runs, it is the entry before the message that makes the call, where the CLI's fork starts too.
 */
export async function newestWhole(tx: Tx, chat: ConversationId): Promise<{ at?: EntryId; seen?: EntryId }> {
  const results = new Set<string | undefined>();
  let seen: EntryId | undefined;
  let open = false;
  for await (const entry of back(tx, chat)) {
    if (open) return { at: entry.id, seen };
    seen ??= entry.id;
    for (const message of messagesOf(entry)) {
      if (message.role === "toolResult") results.add(message.toolCallId);
      // A request cut off half-way is left out of every later one, with its calls.
      if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") continue;
      const calls = Array.isArray(message.content) ? message.content.filter((part) => part.type === "toolCall") : [];
      if (calls.every((call) => results.has(call.id))) return { at: seen, seen };
      open = true;
    }
  }
  return open ? {} : { at: seen, seen };
}

/** What the fork's first request paid again, against the chat's last one up to `seen`: pi's own rule. */
async function firstMiss(tx: Tx, chat: ConversationId, seen: EntryId, fork: ConversationId, at: number, models: ModelPriceSource) {
  // From such an entry the context started anew (a compaction, a clear, a rewind): what was before is not in the prompt.
  const anew = (entry: EntryRecord) => entry.head !== undefined || (entry.kind !== "pi.system" && (entry.edits ?? []).length > 0);
  let first: CacheAnswer | undefined;
  let compacted = false;
  for await (const entry of back(tx, fork)) {
    if (Number(entry.id) <= at) break;
    const answer = answerOf(entry);
    if (answer !== undefined) [first, compacted] = [answer, false];
    else if (anew(entry)) compacted = true;
  }
  if (first === undefined || compacted) return undefined;
  const events: CacheEvent[] = [];
  for await (const entry of back(tx, chat, seen)) {
    if (anew(entry)) break;
    const answer = answerOf(entry);
    if (answer === undefined) continue;
    events.unshift({ kind: "answer", answer });
    // The rule asks for the last request, and whether any reported a cache; after so many without one, none does.
    if (answer.usage.cacheRead + answer.usage.cacheWrite > 0 || events.length >= 20) break;
  }
  return findCacheMiss(events, first, models);
}

/** An entry's answer, unless its request was cut off or failed: pi measures none of those. */
function answerOf(entry: EntryRecord): CacheAnswer | undefined {
  const message = messagesOf(entry).find(({ role }) => role === "assistant");
  if (message === undefined || message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  return message as unknown as CacheAnswer;
}

/**
 * How long `fork` has worked on the message of `sentAt`. Not its work is the time from a request that failed to the next
 * one: while its model can't be reached (the network is out) that is all it does. The request after the last failure says
 * nothing until it ends, so it counts as waiting for `forMs` at most.
 */
async function workedMs(tx: Tx, fork: ConversationId, sentAt: number, now: number, forMs = Infinity): Promise<number> {
  let waited = 0;
  let next: number | undefined;
  for await (const entry of back(tx, fork)) {
    for (const { role, stopReason, timestamp = 0 } of messagesOf(entry)) {
      if (role !== "assistant") continue;
      if (timestamp < sentAt) return now - sentAt - waited;
      if (stopReason === "error") waited += next === undefined ? Math.min(now - timestamp, forMs) : next - timestamp;
      next = timestamp;
    }
  }
  return now - sentAt - waited;
}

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
            const { at, seen } = await newestWhole(tx, chat);
            if (at === undefined) return ended({ conversation: "", state: "failed", text: "The chat is empty." });
            const made = await tx.forkConversation(chat, at, { ownership: { kind: "task", taskId: runtime.taskId } });
            return { status: "running", checkpoint: { phase: "row", fork: String(made.id), at: Number(at), seen: Number(seen) } };
          }, context),
        row: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at, seen } = task.state.checkpoint;
          const { name = "fork", description = "", allow = [], model } = task.input as ChatForkInput;
          await engine.register({ conversation: fork, parent: String(runtime.conversationId), at, name, description, allow, model }, context);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "send", fork, at, seen } }), context);
        },
        send: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at, seen } = task.state.checkpoint;
          await engine.ready(fork, runtime.signal, context);
          const target = await runtime.conversation(idOf(fork), context);
          if (target === undefined)
            return runtime.commit(() => ended({ conversation: fork, state: "failed", text: "The fork is gone." }), context);
          const author = { kind: "conversation", conversation: String(runtime.conversationId), name: "main" };
          await runtime.commit(async (tx) => {
            await target.admit(
              tx,
              engine.draft(String(task.input.prompt ?? ""), author, requestOf(runtime.taskId), runtime.taskId) as never,
            );
            const { forMs } = task.input as ChatForkInput;
            const sentAt = runtime.now();
            return { status: "sleeping", ...(forMs === undefined ? {} : { until: sentAt + forMs }), signals: [SubmissionSettled.key(KEY)], checkpoint: { phase: "settled", fork, sentAt, ...(at === undefined ? {} : { at, seen }) } };
          }, context);
        },
        settled: async (task: any, runtime: Runtime, context: Context) => {
          const { fork, at, seen, sentAt } = task.state.checkpoint;
          const about: Omit<ChatForkResult, "state" | "text"> = { conversation: fork, ...(at === undefined ? {} : { at }) };
          const { forMs } = task.input as ChatForkInput;
          const worked = (tx: Tx) => workedMs(tx, idOf(fork), Number(sentAt), runtime.now(), forMs);
          let tookMs = 0;
          const signal = await runtime.readSignal(SubmissionSettled, KEY, context);
          let settled = signal?.kind === "value" ? signal.value : undefined;
          if (signal?.kind !== "value") {
            // Its time is for work, not for waiting until its model can be reached. The signal ended with the first deadline,
            // so from here on the message's own record is asked, every few seconds.
            let waits = false;
            await runtime.commit(async (tx) => {
              const message = await tx.submissionByRequest(idOf(fork), requestOf(runtime.taskId));
              if (message?.status === "done" || message?.status === "unanswered") {
                settled = message;
                return undefined;
              }
              const now = runtime.now();
              // Its time can't be over before `over`, so its requests are read again only then.
              let over = task.state.checkpoint.over ?? 0;
              if (over <= now) {
                tookMs = await worked(tx);
                over = now + (forMs ?? 0) - tookMs;
              }
              waits = over > now;
              if (!waits) return undefined;
              return { status: "sleeping", until: now + Math.max(LOOK_MS, Math.min(over - now, ASK_MS)), checkpoint: { ...task.state.checkpoint, over } };
            }, context);
            if (waits) return;
            if (settled === undefined) {
              // The host's time is over: what it runs ends with it, and its chat stays to be read.
              await (await runtime.conversation(idOf(fork), context))?.abort(context);
              return runtime.commit(() => ended({ ...about, tookMs, state: "stopped", text: TOO_LONG }), context);
            }
          }
          await runtime.commit(async (tx) => {
            tookMs = await worked(tx);
            if (settled?.type !== "input" || settled.status !== "done") {
              const reason = settled?.status === "unanswered" ? settled.reason : "no answer";
              return ended({ ...about, tookMs, state: reason === "aborted" ? "stopped" : "failed", text: reason });
            }
            const message = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
            const parts = message?.role === "assistant" ? message.content : [];
            const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            const miss = at === undefined ? undefined : await firstMiss(tx, runtime.conversationId, seen, idOf(fork), at, runtime.models);
            return ended({ ...about, tookMs, ...(miss === undefined ? {} : { miss }), state: "answered", text });
          }, context);
        },
        archive: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork } = task.state.checkpoint;
          await engine.archive(fork, String(runtime.conversationId), context);
          await runtime.commit(() => ended({ conversation: fork, state: "archived", text: "" }), context);
        },
      },
      abort: async (task: any, runtime: Runtime, context: Context) => {
        // The first task owns the fork, which ends with it. A later one only sent a message: what answers it is stopped here.
        const { phase, fork } = (task.state.checkpoint ?? {}) as Partial<{ phase: string; fork: string }>;
        if (phase === "settled" && fork !== undefined) await (await runtime.conversation(idOf(fork), context))?.abort(context);
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  };
}

function idOf(conversation: string): ConversationId {
  return Number(conversation) as ConversationId;
}
