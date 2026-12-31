/**
 * What a helper's run took, read from its stored conversation, for the report its owner reads (`shared/report.ts`).
 */
import {
  AgentDoc,
  AssistantEntry,
  CompactionEntry,
  type ConversationId,
  type EntryRecord,
  InboxDoc,
  LiveDoc,
  type SettledSubmissionRecord,
  type SubmissionId,
  ToolResultEntry,
  type Tx,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { formatContext, type ReportedRun } from "../shared/report.js";
import { WRAP_UP_TEXT } from "../shared/turn-limit.js";
import type { Lately } from "./surface.js";

type Message = NonNullable<EntryRecord["model"]>[number];
type Words = { readonly content: string | readonly { readonly type: string; readonly text?: string }[] };

function textOf(message: Words | undefined, between = ""): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join(between);
}

/** What `usedBy` and `endedRun` read around a helper. */
export type Around = {
  /** Every agent below it: what they spent is counted with it. */
  below: readonly ConversationId[];
  /** Whoever started it, nearest first: a helper without a model of its own runs on theirs. */
  above: readonly ConversationId[];
  contextWindow(provider: string, model: string): number | undefined;
};

/** What an agent has used in its whole life, as the CLI counts it. A fork's copied history is not its own. */
export type Used = {
  tokens: number;
  cost: number;
  toolUses: number;
  compactions: number;
  /** How full its context is; null when nothing says so. */
  contextPercent: number | null;
  window: number | undefined;
};

/** What `helper` has used; `each` is shown its entries on the way, newest first. */
export async function usedBy(
  tx: Tx,
  helper: ConversationId,
  around: Around,
  each: (entry: EntryRecord, message: Message | undefined) => void = () => {},
): Promise<Used> {
  // The message names who served it (`compatible`), not the provider the model is listed under.
  let model: { provider: string; modelId: string } | undefined;
  for (const one of [helper, ...around.above]) model ??= (await tx.doc(AgentDoc, one)).model ?? undefined;
  const window = model === undefined ? undefined : around.contextWindow(model.provider, model.modelId);
  let toolUses = 0;
  let compactions = 0;
  let contextPercent: number | null | undefined;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: helper, order: "descending" }, 200, cursor);
    cursor = page.next;
    for (const entry of page.items) {
      if (entry.conversationId !== helper) {
        cursor = undefined;
        break;
      }
      const message = entry.model?.[0];
      // A script's own calls count too, as in the CLI.
      if (ToolResultEntry.is(entry) && message?.role === "toolResult")
        toolUses += 1 + ((message.details as { calls?: unknown[] } | undefined)?.calls?.length ?? 0);
      if (CompactionEntry.is(entry)) {
        compactions++;
        // What fills the window now is unknown until the next answer, as in the CLI.
        if (contextPercent === undefined) contextPercent = null;
      }
      if (
        contextPercent === undefined &&
        AssistantEntry.is(entry) &&
        message?.role === "assistant" &&
        message.stopReason !== "error" &&
        message.stopReason !== "aborted"
      ) {
        const { input, output, cacheRead, cacheWrite } = message.usage;
        contextPercent = window ? ((input + output + cacheRead + cacheWrite) / window) * 100 : null;
      }
      each(entry, message);
    }
  } while (cursor !== undefined);
  let tokens = 0;
  let cost = 0;
  for (const one of [helper, ...around.below]) {
    const spent = await tx.doc(UsageDoc, one);
    for (const usage of [...Object.values(spent.models), ...Object.values(spent.tools)]) {
      tokens += usage.input + usage.output + usage.cacheWrite;
      cost += usage.cost.total;
    }
  }
  return { tokens, cost, toolUses, compactions, contextPercent: contextPercent ?? null, window };
}

/**
 * The messages `helper` never read when a stop ended its run as `settled`. One stopped in a tool keeps them and reads
 * them when it goes on; one stopped while its model answered does not, as in the CLI.
 */
export async function unreadAfterStop(
  tx: Tx,
  helper: ConversationId,
  settled: SettledSubmissionRecord | undefined,
): Promise<{ id: SubmissionId; text: string }[]> {
  if (settled?.status !== "unanswered" || settled.reason !== "aborted") return [];
  const [newest] = (await tx.scanEntries({ conversationId: helper, order: "descending" }, 1)).items;
  if (newest !== undefined && ToolResultEntry.is(newest) && newest.data?.diagnostics.some(({ code }) => code === "aborted")) return [];
  const { items } = await tx.doc(InboxDoc, helper);
  return items.flatMap((item) => (item.mode === "write" ? [] : [{ id: item.id, text: textOf(item as Words, "\n") }]));
}

/** What still waits for `helper` and says exactly `words`. */
export async function unreadSaying(tx: Tx, helper: ConversationId, words: string): Promise<{ id: SubmissionId }[]> {
  const { items } = await tx.doc(InboxDoc, helper);
  return items.flatMap((item) => (item.mode !== "write" && textOf(item as Words, "\n") === words ? [{ id: item.id }] : []));
}

/** Takes `unread` back out of what waits for `helper`. */
export async function dropUnread(tx: Tx, helper: ConversationId, unread: readonly { id: SubmissionId }[]): Promise<void> {
  if (unread.length === 0) return;
  const inbox = await tx.doc(InboxDoc, helper);
  for (const { id } of unread) {
    const at = inbox.items.findIndex((item) => item.id === id);
    if (at < 0) continue;
    inbox.items.splice(at, 1);
    tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
  }
}

/**
 * What `ListAgents` says of `helper` beside its row, as the CLI's record has it: the tool it runs, or when its last run
 * ended and what came of it. `done`: neither it nor one below it works.
 */
export async function lately(tx: Tx, helper: ConversationId, done: boolean): Promise<Lately> {
  const { tools, runFailure } = await tx.doc(LiveDoc, helper);
  if (!done) {
    const currentTool = tools?.filter(({ status }) => status !== "pending" && status !== "done").at(-1)?.name;
    return currentTool === undefined ? {} : { currentTool };
  }
  let completedAt: number | undefined;
  let result: string | undefined;
  let steered = false;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: helper, order: "descending" }, 20, cursor);
    cursor = page.next;
    for (const entry of page.items) {
      const message = entry.model?.[0];
      // A fork's copied history is not its own, and what came before its last message is another run's.
      if (entry.conversationId !== helper || message?.role === "user") {
        steered = entry.conversationId === helper && message?.role === "user" && textOf(message) === WRAP_UP_TEXT;
        cursor = undefined;
        break;
      }
      completedAt ??= message?.timestamp;
      if (AssistantEntry.is(entry) && message?.role === "assistant" && textOf(message).trim() !== "") result ??= textOf(message);
    }
  } while (cursor !== undefined);
  const error = runFailure === undefined || runFailure.reason === "aborted" ? undefined : (runFailure.detail ?? runFailure.reason);
  return { ...(steered && runFailure === undefined ? { run: "steered" as const } : {}), ...(completedAt === undefined ? {} : { completedAt }), ...(result === undefined ? {} : { result }), ...(error === undefined ? {} : { error }) };
}

/**
 * The run of `helper` that settled as `settled` (undefined: it never got its message), read in the commit that
 * reports it. `failure` is the engine's own sentence for a run without an answer. Turns and time are this run's; the
 * rest is `usedBy`'s.
 */
export async function endedRun(
  tx: Tx,
  helper: ConversationId,
  settled: SettledSubmissionRecord | undefined,
  host: Around & { failure: string; showCost: boolean; now: number },
): Promise<Omit<ReportedRun, "id" | "agent">> {
  const began = settled?.entry ?? Number.POSITIVE_INFINITY;
  const answer = settled?.status === "done" ? settled.answer : undefined;
  let turns = 0;
  let told = false;
  let words: string | undefined;
  let startedAt: number | undefined;
  const { tokens, cost, toolUses, compactions, contextPercent, window } = await usedBy(tx, helper, host, (entry, message) => {
    if (entry.id > began && AssistantEntry.is(entry) && message?.role === "assistant") {
      turns++;
      if (words === undefined && (answer === undefined || entry.id === answer)) words = textOf(message).trim() ? textOf(message) : undefined;
    }
    if (entry.id > began && message?.role === "user" && textOf(message) === WRAP_UP_TEXT) told = true;
    if (entry.id === began) startedAt = message?.timestamp;
  });

  const reason = settled?.status === "unanswered" ? settled.reason : undefined;
  let status = "error";
  if (answer !== undefined) status = told ? "steered" : "completed";
  else if (reason === "turn_limit") status = "aborted";
  else if (reason === "aborted") status = "stopped";
  return {
    status,
    result: words,
    ...(status === "error" ? { error: host.failure } : {}),
    turns,
    toolUses,
    tokens,
    cost: host.showCost ? cost : 0,
    context: formatContext(contextPercent, window),
    compactions,
    ...(startedAt === undefined ? {} : { durationMs: host.now - startedAt }),
  };
}
