/**
 * agent-access.ts — the addressing and access rules of the agent tools.
 *
 * Who may steer, who may resume, what a wildcard reaches, and how a caller's
 * `to` becomes a target. The rules live here, apart from any tool, so the main
 * session's `SendMessage`, a subagent's twin and the cross-extension RPC cannot
 * disagree about them.
 */

import { ambiguousAgentIdText, resolveAgentRecord } from "./agent-id.js";
import type { Sender } from "./agent-manager.js";
import { agentLabel, agentRef } from "./agent-name.js";
import type { AgentRecord, DeliverOutcome } from "./types.js";

/**
 * A record is owned by the main session when it has no parent, and by an agent
 * when that agent's id is its `parentAgentId`.
 */
export function isOwnedRecord(record: AgentRecord | undefined, parentAgentId: string | undefined): record is AgentRecord {
  return record !== undefined && record.parentAgentId === parentAgentId;
}

/**
 * Whether `sender` may resume a settled `record`. Total over the optional
 * sender: `undefined` is the human at a UI surface, who may always resume.
 * Steering is not gated here — any agent may steer any running agent.
 */
export function canResume(record: AgentRecord, sender: Sender | undefined): boolean {
  if (sender === undefined) return true;
  return isOwnedRecord(record, sender === "main" ? undefined : sender.agentId);
}

/** The owner of `record`, in a form the caller can copy into `to`: `main`, the parent's name, or its raw id. */
export function ownerRef(record: AgentRecord, records: readonly AgentRecord[]): string {
  const parentId = record.parentAgentId;
  if (parentId === undefined) return "main";
  const parent = records.find((candidate) => candidate.id === parentId);
  return parent ? agentRef(parent) : parentId;
}

/**
 * The refusal for a settled record the sender does not own. It names the owner
 * so the sender can ask it instead, which is the whole point of the rule.
 */
export function resumeOwnerText(record: AgentRecord, records: readonly AgentRecord[]): string {
  const owner = ownerRef(record, records);
  return `Agent "${agentLabel(record)}" (id ${record.id}) has finished; only its owner, ${owner}, can resume it. Send your instruction to "${owner}" instead.`;
}

/** The not-found text every surface answers with. */
export function notFoundText(query: string): string {
  return `No agent "${query}" exists in this process: it was evicted, or the process that owned it exited. Nothing was delivered. Start a new Agent if that work is still needed.`;
}

/**
 * Why a `to` was refused. Only `not-found` — the plain address miss — may fall
 * through to the peer sessions; the rest name a decision that was made here.
 */
export type RefusalCode = "invalid" | "parent-gone" | "not-found" | "ambiguous" | "self";

/** What a caller's `to` resolved to. `refused` carries the text the surface shows or throws. */
export type Target =
  | { kind: "agent"; record: AgentRecord }
  | { kind: "main" }
  | { kind: "wildcard"; targets: AgentRecord[] }
  | { kind: "refused"; code: RefusalCode; reason: string };

/** What a resolution reads: the records, and who asked. */
export interface TargetContext {
  /** Every record the process holds, in `listAgents()` order. */
  records: readonly AgentRecord[];
  /** `"main"` for the main session, else the sending agent's id. */
  sender: "main" | { agentId: string };
  /** The sending agent's own record, when it has one: `@parent` and the self-send refusal read it. */
  senderRecord?: AgentRecord;
}

/** A pattern's `*` is the only metacharacter; everything else is literal. */
function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, "i");
}

/**
 * The records a wildcard reaches: running or queued only, never the sender
 * itself. `"*"` reaches unnamed agents too; any other pattern matches names
 * only, case-insensitively.
 */
export function wildcardTargets(
  records: readonly AgentRecord[],
  pattern: string,
  senderAgentId?: string,
): AgentRecord[] {
  const query = pattern.trim();
  const matcher = query === "*" ? undefined : globToRegExp(query);
  return records.filter(
    (record) =>
      (record.status === "running" || record.status === "queued") &&
      record.id !== senderAgentId &&
      (matcher === undefined || (record.name !== undefined && matcher.test(record.name))),
  );
}

/** The refusal for a wildcard that reached nothing, naming who could have matched. */
export function wildcardNoMatchText(pattern: string, records: readonly AgentRecord[]): string {
  const active = records.filter((record) => record.status === "running" || record.status === "queued");
  const listed = active.length > 0 ? `Running and queued agents: ${active.map(agentRef).join(", ")}.` : "None are running or queued.";
  return `No running or queued agent matches "${pattern.trim()}". Nothing was delivered. ${listed}`;
}

/**
 * Resolve a caller's `to`: a name, an id, a unique id prefix of at least four
 * characters, `"@parent"`, `"main"`, or a wildcard containing `*`. The
 * specials are checked first — the name charset makes them unnameable — then the
 * resolver, and a message that resolves to its sender is refused.
 */
export function resolveTarget(to: string, context: TargetContext): Target {
  const query = to.trim();
  if (query.length === 0) {
    return { kind: "refused", code: "invalid", reason: 'The "to" field is empty; name an agent by name, id or wildcard.' };
  }
  const senderAgentId = context.sender === "main" ? undefined : context.sender.agentId;
  if (query.includes("*")) {
    return { kind: "wildcard", targets: wildcardTargets(context.records, query, senderAgentId) };
  }
  if (query.toLowerCase() === "@parent") {
    if (context.sender === "main") {
      return { kind: "refused", code: "invalid", reason: 'The main session has no parent. Address an agent by name or id, or use "*".' };
    }
    const parentId = context.senderRecord?.parentAgentId;
    if (parentId === undefined) return { kind: "main" };
    const parent = context.records.find((record) => record.id === parentId);
    return parent ? { kind: "agent", record: parent } : { kind: "refused", code: "parent-gone", reason: notFoundText(parentId) };
  }
  if (query.toLowerCase() === "main") {
    if (context.sender === "main") {
      return { kind: "refused", code: "invalid", reason: 'You are main; the message was not delivered. Address an agent by name or id, or use "*".' };
    }
    return { kind: "main" };
  }
  const resolved = resolveAgentRecord(context.records, query);
  if (!resolved) return { kind: "refused", code: "not-found", reason: notFoundText(query) };
  if ("ambiguous" in resolved) return { kind: "refused", code: "ambiguous", reason: ambiguousAgentIdText(query, resolved.ambiguous) };
  if (resolved.record.id === senderAgentId) {
    return { kind: "refused", code: "self", reason: `"${agentRef(resolved.record)}" is you; a message to yourself is not delivered.` };
  }
  return { kind: "agent", record: resolved.record };
}

/** One target of a wildcard delivery, as the tool's answer reports it. */
export interface BroadcastResult {
  record: AgentRecord;
  outcome: DeliverOutcome;
  reason?: string;
}

/** The accepted outcomes, worded as the broadcast line's outcome. */
const OUTCOME_WORD: Record<Exclude<DeliverOutcome, false>, string> = {
  delivered: "delivered",
  queued: "queued",
  resumed: "resumed",
  resumedAfterCrash: "resumed",
  held: "held",
};

/**
 * The wildcard tool answer: one line per target, and a failure only when every
 * target refused. A refusal names its own reason, so one refused target does not
 * hide the others' outcomes.
 */
export function broadcastText(results: readonly BroadcastResult[]): { text: string; isError: boolean } {
  const lines = results.map((result) => {
    const label = agentLabel(result.record);
    return result.outcome === false
      ? `- ${label}: nothing was delivered: ${result.reason ?? "it finished before the message arrived."}`
      : `- ${label}: ${OUTCOME_WORD[result.outcome]}`;
  });
  const accepted = results.filter((result) => result.outcome !== false).length;
  if (accepted === 0) return { text: `Nothing was delivered:\n${lines.join("\n")}`, isError: true };
  return { text: `Sent to ${accepted} agent${accepted === 1 ? "" : "s"}:\n${lines.join("\n")}`, isError: false };
}
