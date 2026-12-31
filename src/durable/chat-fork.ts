/**
 * A fork of a chat that no model asked for: a host's own job (pi-napkin's distill is the first) reads a chat by
 * continuing a copy of it, on the same model with the same tools, so the provider answers from its prompt cache.
 *
 * IT IS ONE OF THE CHAT'S HELPERS. It gets a row and a name like one the Agent tool started, so a person sees it in
 * the same list, opens it and stops it there, and the engine counts it like any other. A `quiet` one is not: a job a
 * person started by a press somewhere else (a text he waits for in a sheet) shows him its progress there, so its fork is
 * in no list, for him or for the model, and nobody can write to it. Ending its task stops it. The session doesn't know it
 * as an agent, so its request still offers the tools that are only for the chat itself, as the chat's own request does; a
 * call of one is refused like every other outside `allow`. It runs on the chat's model, since the session checks no other
 * for it: the one the chat has now, also when it was picked after the last answer, and with the chat's list when that
 * fails (chat-profile.ts). A quiet one must not be allowed a tool that starts agents: those would be listed under a
 * parent that is not.
 *
 * ONE THAT ISN'T QUIET goes on with the chat's list too, but starts on the model of the entry it starts at, or on its own.
 * When the chat has a list and the fork's model isn't on it, each message goes to the model the chat has now, unless the
 * job named that model itself. A failed model isn't its end while another one may take over (`onward`): the task waits for
 * what comes of it, for `forMs` at most.
 *
 * ASKED FOR AS A TASK, BY NAME. A host's extension has no reference to this engine (in Pi Roam they are two plugins),
 * but every extension of a conversation shares its registry: `tx.createTask({ definition: { name: CHAT_FORK, version: 1,
 * initial } }, input)` runs it, a restart resumes it, and its result is the fork's answer. `initial` is
 * `chatForkInitial`'s rule.
 *
 * WHERE IT STARTS: at the chat's newest entry, also while the chat works: then behind the last round whose tool calls
 * all have their results, which is where the chat's own request under way starts, so its prompt is in the cache. (The
 * Agent tool's fork starts before the turn that asks for it, because that turn is still open.) A round that started
 * right behind a changed system prompt comes along with its calls closed: shared/fork-rule.ts, `replyStays`, says why.
 *
 * WHAT IT MAY DO: the tools in `allow`. The others stay in the request, since leaving one out would make the provider
 * read the whole chat again; a call of one is refused when it is made, also from inside a script.
 *
 * NO SECOND CHILD AFTER A RESTART: the fork is made in the commit that writes its id into the task's checkpoint, and its
 * row is known, with `allow` on it, before its first message goes.
 */
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryId, type EntryRecord, type SettledSubmissionRecord, SubmissionSettled, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { type CacheAnswer, type CacheEvent, type CacheMiss, findCacheMiss, type ModelPriceSource } from "../shared/cache-miss.js";
import { back, type Cut, callsOf, cutBefore, cutOff, forkAt, forkNow, messagesOf } from "./fork-cut.js";

/** The task's name in a conversation's registry. */
export const CHAT_FORK = "pc.subagents.chat-fork";

/** A new fork with its first message, one more message to a fork made before, or a fork put away. */
export type ChatForkInput = {
  /** The fork's name in the list; a number is added while another one has it. */
  readonly name?: string;
  readonly description?: string;
  /** The tools it may call, by name. */
  readonly allow?: string[];
  /** In no list of agents, neither the person's nor the model's: where the job was asked for shows it. Not with `model`. */
  readonly quiet?: boolean;
  readonly prompt?: string;
  /** A model of its own, its provider by the person's name; absent is the chat's, which is what the prompt cache answers for. Not with `quiet`. */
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
  /** On "stopped": who ended it: the person, an agent of the chat (TaskStop), or its `forMs`. A restart ends nothing. */
  readonly by?: "person" | "agent" | "time";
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
  /** Registers the fork with the session, unless it is quiet, and writes its row; safe to repeat. */
  register(
    fork: {
      conversation: string;
      parent: string;
      at: number;
      name: string;
      description: string;
      allow: string[];
      quiet?: boolean;
      model?: { provider: string; model: string };
    },
    context: Context,
  ): Promise<void>;
  archive(conversation: string, parent: string, context: Context): Promise<void>;
  /** Resolves once the session has applied the fork's row; a quiet one has none there. */
  ready(conversation: string, signal: AbortSignal, context: Context): Promise<void>;
  /** Resolves once the session has applied its settings, such as a model the person just picked. */
  applied(context: Context): Promise<void>;
  /** Moves a fork whose model isn't on its chat's list to the model the chat has now. Left out: no chat has a list. */
  keepToList?(conversation: string, context: Context): Promise<void>;
  /** Who stopped it; asked once per stop. Left out: the result doesn't say. */
  stoppedBy?(tx: Tx, conversation: string): Promise<"person" | "agent">;
  /** How a run whose model failed goes on with the next one. Left out: that failure is the end. */
  onward?: {
    /** What the message came to; undefined while another model may still take over. */
    came(tx: Tx, conversation: string, taskId: unknown, settled: SettledSubmissionRecord): Promise<SettledSubmissionRecord | undefined>;
    /** Why there is no answer, with the account that failed. */
    why(tx: Tx, conversation: string, settled: SettledSubmissionRecord): Promise<string>;
    /** Has it not go on. */
    stop(conversation: string): void;
    /** How often (ms) `came` is asked. */
    readonly pollMs: number;
  };
};

type Runtime = TaskRuntime<ChatForkInput, ChatForkState, ChatForkResult, object>;

const KEY = "settled-1";
/** How often a job past its first deadline looks for its answer. */
const ASK_MS = 5_000;
/** The least time between two looks: offline, a job with little time left keeps that little. */
const LOOK_MS = 1_000;
/** The request id of the message a job sends. */
const requestOf = (taskId: unknown) => CHAT_FORK + ":" + String(taskId);
/** Why a fork somebody stopped has no answer: whole words, for a host that shows `text` and doesn't know `by`. */
const STOPPED = { person: "you stopped it", agent: "the chat's agent stopped it" } as const;
/** Why a fork past its `forMs` has no answer. */
export const TOO_LONG = "it took longer than it may";

/**
 * The newest entry a chat can go on from: no tool call up to it waits for its result. Only the last round can. Called
 * while an Agent call runs, it is the entry before the message that makes the call, where the CLI's fork starts too.
 * When that message must stay (`replyStays`), it is that message, and `forkAt` closes its calls.
 */
export async function newestWhole(tx: Tx, chat: ConversationId): Promise<Cut & { seen?: EntryId }> {
  const results = new Set<string | undefined>();
  let seen: EntryId | undefined;
  for await (const entry of back(tx, chat)) {
    seen ??= entry.id;
    for (const message of messagesOf(entry)) {
      if (message.role === "toolResult") results.add(message.toolCallId);
      if (message.role !== "assistant" || cutOff(message)) continue;
      if (callsOf(message).every((call) => results.has(call.id))) return { at: seen, seen };
      const cut = await cutBefore(tx, chat, entry.id);
      return cut.at === undefined ? {} : { ...cut, seen };
    }
  }
  return { at: seen, seen };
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
        make: async (task: any, runtime: Runtime, outer: Context) => {
          const { quiet, model } = task.input as ChatForkInput;
          const context = quiet === true ? await engine.enter(runtime, outer) : outer;
          if (quiet === true) await engine.applied(context);
          await runtime.commit(async (tx) => {
            if (quiet === true && model !== undefined)
              return ended({ conversation: "", state: "failed", text: "A quiet fork runs on the chat's own model." });
            const chat = runtime.conversationId;
            const { at, open, seen } = await newestWhole(tx, chat);
            if (at === undefined) return ended({ conversation: "", state: "failed", text: "The chat is empty." });
            const made = await (quiet === true ? forkNow : forkAt)(tx, chat, at, { ownership: { kind: "task", taskId: runtime.taskId } }, open);
            return { status: "running", checkpoint: { phase: "row", fork: String(made.id), at: Number(at), seen: Number(seen) } };
          }, context);
        },
        row: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at, seen } = task.state.checkpoint;
          const { name = "fork", description = "", allow = [], quiet, model } = task.input as ChatForkInput;
          await engine.register({ conversation: fork, parent: String(runtime.conversationId), at, name, description, allow, quiet, model }, context);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "send", fork, at, seen } }), context);
        },
        send: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at, seen } = task.state.checkpoint;
          await engine.ready(fork, runtime.signal, context);
          const target = await runtime.conversation(idOf(fork), context);
          if (target === undefined)
            return runtime.commit(() => ended({ conversation: fork, state: "failed", text: "The fork is gone." }), context);
          await engine.keepToList?.(fork, context);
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
        settled: async (task: any, runtime: Runtime, outer: Context) => {
          const context = await engine.enter(runtime, outer);
          const { fork, at, seen, sentAt } = task.state.checkpoint;
          const about: Omit<ChatForkResult, "state" | "text"> = { conversation: fork, ...(at === undefined ? {} : { at }) };
          const { forMs } = task.input as ChatForkInput;
          const worked = (tx: Tx) => workedMs(tx, idOf(fork), Number(sentAt), runtime.now(), forMs);
          let tookMs = 0;
          // The host's time is over: what it runs ends with it, and its chat stays to be read.
          const tooLong = async () => {
            engine.onward?.stop(fork);
            await (await runtime.conversation(idOf(fork), context))?.abort(context);
            return runtime.commit(() => ended({ ...about, tookMs, state: "stopped", by: "time", text: TOO_LONG }), context);
          };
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
            if (settled === undefined) return tooLong();
          }
          let late = false;
          await runtime.commit(async (tx) => {
            tookMs = await worked(tx);
            const { onward } = engine;
            if (onward !== undefined && (settled?.status === "done" || settled?.status === "unanswered")) {
              const came = await onward.came(tx, fork, runtime.taskId, settled);
              if (came === undefined) {
                if (tookMs < (forMs ?? Infinity)) return { status: "sleeping", until: runtime.now() + onward.pollMs, checkpoint: task.state.checkpoint };
                late = true;
                return undefined;
              }
              settled = came;
            }
            if (settled?.type !== "input" || settled.status !== "done") {
              const reason = settled?.status === "unanswered" ? settled.reason : "no answer";
              if (reason === "aborted") {
                const by = await engine.stoppedBy?.(tx, fork);
                return ended({ ...about, tookMs, state: "stopped", ...(by === undefined ? { text: "it was stopped" } : { by, text: STOPPED[by] }) });
              }
              const text = settled?.status === "unanswered" && onward !== undefined ? await onward.why(tx, fork, settled) : reason;
              return ended({ ...about, tookMs, state: "failed", text });
            }
            const message = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
            const parts = message?.role === "assistant" ? message.content : [];
            const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            const miss = at === undefined ? undefined : await firstMiss(tx, runtime.conversationId, seen, idOf(fork), at, runtime.models);
            return ended({ ...about, tookMs, ...(miss === undefined ? {} : { miss }), state: "answered", text });
          }, context);
          if (late) return tooLong();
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
        if (phase === "settled" && fork !== undefined) {
          engine.onward?.stop(fork);
          await (await runtime.conversation(idOf(fork), context))?.abort(context);
        }
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  };
}

function idOf(conversation: string): ConversationId {
  return Number(conversation) as ConversationId;
}
