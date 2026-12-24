/**
 * What a helper's run took, read from its stored conversation, for the report its owner reads (`shared/report.ts`).
 */
import {
  AgentDoc,
  AssistantEntry,
  CompactionEntry,
  type ConversationId,
  type SettledSubmissionRecord,
  ToolResultEntry,
  type Tx,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { formatContext, type ReportedRun } from "../shared/report.js";
import { WRAP_UP_TEXT } from "../shared/turn-limit.js";

type Words = { readonly content: string | readonly { readonly type: string; readonly text?: string }[] };

function textOf(message: Words | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("");
}

/**
 * The run of `helper` that settled as `settled` (undefined: it never got its message), read in the commit that
 * reports it. `failure` is the engine's own sentence for a run without an answer. Turns and time are this run's; tool
 * uses, tokens, cost and compactions are the agent's whole life, as the CLI counts them. A fork's copied history is not
 * its own.
 */
export async function endedRun(
  tx: Tx,
  helper: ConversationId,
  settled: SettledSubmissionRecord | undefined,
  host: {
    /** Every agent below it: what they spent is counted with it. */
    below: readonly ConversationId[];
    failure: string;
    showCost: boolean;
    now: number;
    /** Whoever started it, nearest first: a helper without a model of its own runs on theirs. */
    above: readonly ConversationId[];
    contextWindow(provider: string, model: string): number | undefined;
  },
): Promise<Omit<ReportedRun, "id" | "agent">> {
  const began = settled?.entry ?? Number.POSITIVE_INFINITY;
  const answer = settled?.status === "done" ? settled.answer : undefined;
  let turns = 0;
  let toolUses = 0;
  let compactions = 0;
  let told = false;
  let words: string | undefined;
  let context: string | null | undefined;
  let startedAt: number | undefined;
  // The message names who served it (`compatible`), not the provider the model is listed under.
  let model: { provider: string; modelId: string } | undefined;
  for (const one of [helper, ...host.above]) model ??= (await tx.doc(AgentDoc, one)).model ?? undefined;
  const window = model === undefined ? undefined : host.contextWindow(model.provider, model.modelId);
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
        context ??= null;
      }
      if (AssistantEntry.is(entry) && message?.role === "assistant") {
        if (context === undefined && message.stopReason !== "error" && message.stopReason !== "aborted") {
          const { input, output, cacheRead, cacheWrite } = message.usage;
          context = formatContext(window ? ((input + output + cacheRead + cacheWrite) / window) * 100 : null, window);
        }
        if (entry.id > began) {
          turns++;
          if (words === undefined && (answer === undefined || entry.id === answer)) words = textOf(message).trim() ? textOf(message) : undefined;
        }
      }
      if (entry.id > began && message?.role === "user" && textOf(message) === WRAP_UP_TEXT) told = true;
      if (entry.id === began) startedAt = message?.timestamp;
    }
  } while (cursor !== undefined);

  let tokens = 0;
  let cost = 0;
  for (const one of [helper, ...host.below]) {
    const spent = await tx.doc(UsageDoc, one);
    for (const usage of [...Object.values(spent.models), ...Object.values(spent.tools)]) {
      tokens += usage.input + usage.output + usage.cacheWrite;
      cost += usage.cost.total;
    }
  }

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
    context: context ?? null,
    compactions,
    ...(startedAt === undefined ? {} : { durationMs: host.now - startedAt }),
  };
}
