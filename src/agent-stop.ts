/**
 * agent-stop.ts — the `TaskStop` tool: the model stops an agent it owns.
 *
 * Stopping already had three callers and one implementation (`AgentManager.abort`):
 * the FleetView row, the child view's Esc, and the `subagents:rpc:stop` verb. This
 * is the model's caller. It resolves `task_id` through the one grammar every
 * wording surface uses (`resolveAgentRecord`), gates the target on the caller's own
 * subtree, and then calls `abort` and nothing else — the settled status, the cascade
 * into the stopped agent's children, the worktree cleanup and the owner's
 * notification are all `abort`'s, unchanged.
 *
 * The stop is reported as accepted, not as ended: `abort` returns before the settle
 * tail runs, so the caller reads that its stop was taken, and the owner reads the
 * notification every stop produces.
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { ownerRef } from "./agent-access.js";
import { ambiguousAgentIdText, idPrefixNote, resolveAgentRecord } from "./agent-id.js";
import type { Sender } from "./agent-manager.js";
import { agentLabel, agentRef } from "./agent-name.js";
import { SUBAGENT_TOOL_NAMES, TASK_STOP_TOOL } from "./agent-tools-text.js";
import type { AgentRecord } from "./types.js";

/** What the tool reads, per call. Both surfaces build it from the same four functions; only the caller differs. */
export interface TaskStopDeps {
  /** Every record the process holds, in `listAgents()` order: the resolver, the subtree walk and the miss list read it. */
  records: () => readonly AgentRecord[];
  /** The caller: "main", or the calling subagent's own record id. */
  caller: () => Sender;
  /** Ids a reload is handing over, for a query that resolves to no record. */
  adopting: (query: string) => string[];
  /** `AgentManager.abort(id, "stop", by)`: true when the stop was taken. `by` is the caller, named in the owner's notification. */
  stop: (id: string, by: Sender) => boolean;
}

/** What a `task_id` resolved to. `refused` carries the text the tool shows as its error. */
export type StopTarget =
  | { kind: "stop"; record: AgentRecord }
  | { kind: "refused"; reason: string };

/**
 * Whether `record` is the caller's to stop: main is the root ancestor of every
 * record, and an agent may stop the agents below it on the `parentAgentId` chain.
 * A link that names no record ends the walk where it stands, and the walk is
 * bounded by the record count so a malformed chain cannot hang a tool call.
 */
function inStopSubtree(record: AgentRecord, callerAgentId: string | undefined, records: readonly AgentRecord[]): boolean {
  if (callerAgentId === undefined) return true;
  let current = record;
  for (let step = 0; step <= records.length; step++) {
    if (current.id === callerAgentId) return true;
    const parentId = current.parentAgentId;
    if (parentId === undefined) return false;
    const parent = records.find((candidate) => candidate.id === parentId);
    if (!parent) return false;
    current = parent;
  }
  return false;
}

/**
 * The miss list: the caller's subtree that a stop can take — running, queued, or
 * paused by its parent — its own record excluded and every other settled record out
 * of it, as the `agentRef` values a caller can retype into `task_id`.
 */
function stoppableRefs(records: readonly AgentRecord[], callerAgentId: string | undefined): string {
  const active = records.filter(
    (record) =>
      record.id !== callerAgentId &&
      (record.status === "running" || record.status === "queued" || record.endedBy === "pause") &&
      inStopSubtree(record, callerAgentId, records),
  );
  return active.length > 0
    ? ` Agents you can stop: ${active.map(agentRef).join(", ")}.`
    : " Nothing in your subtree is running, queued or paused.";
}

/**
 * Resolve a caller's `task_id`: one agent by name, exact id or a unique id prefix of
 * at least four characters, inside the caller's own subtree. The specials
 * `main`/`@parent` and a wildcard are refused before the resolver — the name charset
 * makes them unnameable — and a query that resolves to nothing asks `adopting`
 * before it is called a miss, so an id a reload is handing over is not "gone".
 */
export function resolveStopTarget(
  query: string,
  records: readonly AgentRecord[],
  caller: Sender,
  adopting: (query: string) => string[],
): StopTarget {
  const asked = query.trim();
  if (asked.length === 0) {
    return { kind: "refused", reason: 'The "task_id" field is empty; name an agent by name or id.' };
  }
  if (asked.includes("*")) {
    return {
      kind: "refused",
      reason:
        "A wildcard does not stop anything: name one agent by name or id, or call TaskStop once per agent. Nothing was stopped.",
    };
  }
  const special = asked.toLowerCase();
  if (special === "main" || special === "@parent") {
    return {
      kind: "refused",
      reason: `"${asked}" names no agent you can stop: TaskStop takes one agent in your subtree, by name or id. Nothing was stopped.`,
    };
  }
  const resolved = resolveAgentRecord(records, asked);
  if (!resolved) {
    if (adopting(asked).length > 0) {
      return {
        kind: "refused",
        reason: `Agent id "${asked}" is handing over after a reload and has no record to stop yet: try again in a moment. Nothing was stopped.`,
      };
    }
    const callerAgentId = caller === "main" ? undefined : caller.agentId;
    return {
      kind: "refused",
      reason: `No agent "${asked}" exists in this process: it was evicted, or the process that owned it exited.${idPrefixNote(asked)} Nothing was stopped.${stoppableRefs(records, callerAgentId)}`,
    };
  }
  if ("ambiguous" in resolved) {
    return { kind: "refused", reason: ambiguousAgentIdText(asked, resolved.ambiguous) };
  }
  const record = resolved.record;
  const callerAgentId = caller === "main" ? undefined : caller.agentId;
  if (record.id === callerAgentId) {
    return {
      kind: "refused",
      reason: `"${agentRef(record)}" is you; TaskStop does not stop the caller. Nothing was stopped.`,
    };
  }
  if (!inStopSubtree(record, callerAgentId, records)) {
    return {
      kind: "refused",
      reason: `Agent "${agentLabel(record)}" (id ${record.id}) is not in your subtree: its owner is ${ownerRef(record, records)}. Nothing was stopped. Stop an agent you spawned, or one of its descendants.`,
    };
  }
  return { kind: "stop", record };
}

/**
 * The one success line: the target, the full id, and what this stop did. A live run unwinds and its owner is
 * notified; a paused child is settled already, so nothing unwinds — the stop ends its pause, and the parent's
 * next completion notice no longer names it (#341).
 */
function stoppedText(record: AgentRecord, records: readonly AgentRecord[], paused: boolean): string {
  if (paused) {
    return `Stopped "${agentLabel(record)}" (id ${record.id}): its pause is cleared, so ${ownerRef(record, records)} is no longer told to continue it; its result stays in the record until it is evicted.`;
  }
  return `Stopped "${agentLabel(record)}" (id ${record.id}): the stop was accepted; it unwinds now and its owner, ${ownerRef(record, records)}, is notified.`;
}

/** The refusal for a target that was resolved but that `abort` did not take: its status word says why. */
function notRunningText(record: AgentRecord): string {
  return `Agent "${agentLabel(record)}" (id ${record.id}) is not running (status: ${record.status}). Nothing was stopped.`;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError, details: undefined };
}

/**
 * The `TaskStop` tool. Every dependence is read per call, so the tool reflects the
 * manager at the moment the model asks — after a spawn, before a settle, and after
 * an eviction alike.
 */
export function createTaskStopTool(deps: TaskStopDeps): ToolDefinition {
  return defineTool({
    name: SUBAGENT_TOOL_NAMES.TASK_STOP,
    label: "TaskStop",
    description: TASK_STOP_TOOL.description,
    promptSnippet: TASK_STOP_TOOL.snippet,
    parameters: Type.Object({
      task_id: Type.String({ description: TASK_STOP_TOOL.taskId }),
    }),
    execute: async (_toolCallId, params) => {
      const records = deps.records();
      const caller = deps.caller();
      const target = resolveStopTarget(params.task_id, records, caller, deps.adopting);
      if (target.kind === "refused") return textResult(target.reason, true);
      const record = target.record;
      // Read before the stop: a paused child is the one settled record a stop takes, and its pause is gone after.
      const paused = record.endedBy === "pause";
      if (!deps.stop(record.id, caller)) return textResult(notRunningText(record), true);
      return textResult(stoppedText(record, records, paused));
    },
  });
}
