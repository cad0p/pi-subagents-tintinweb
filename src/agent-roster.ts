/**
 * agent-roster.ts — the `ListAgents` tool: what is running, who owns it, and
 * what it said last. One factory for both surfaces, so the roster a subagent
 * reads and the roster the main session reads are the same tool by construction.
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { ownerRef } from "./agent-access.js";
import { LIST_AGENTS_TOOL, SUBAGENT_TOOL_NAMES } from "./agent-tools-text.js";
import { safeTruncate, toSingleLine } from "./text-safety.js";
import type { AgentRecord } from "./types.js";
import { formatDuration, formatMs } from "./ui/agent-display.js";

/** Longest last-report line the roster carries. */
const MAX_REPORT_LINE = 160;

/**
 * The tail a worktree run appends to its result, which is the extension's words,
 * not the agent's: the branch it kept and how to merge it.
 */
const WORKTREE_TAIL = /\n\n---\n(?:Changes saved to branch|No new changes;)[\s\S]*$/;

/** The last non-empty line of `text`, single-lined; "" when it has none. */
function lastLine(text: string | undefined): string {
  if (!text) return "";
  const lines = text.split("\n").map(toSingleLine).filter((line) => line.length > 0);
  return lines.at(-1) ?? "";
}

/**
 * What the agent said last: its result line with the worktree tail stripped, else
 * its error line, else its latest checkpoint, else what it was asked to do.
 */
export function lastReportLine(record: AgentRecord): string {
  const said =
    lastLine((record.result ?? "").replace(WORKTREE_TAIL, "")) ||
    lastLine(record.error) ||
    toSingleLine(record.lastCheckpoint?.summary ?? "") ||
    toSingleLine(record.description);
  return safeTruncate(said, MAX_REPORT_LINE);
}

/** Elapsed time: settled reads start-to-end, a running run counts up, a queued one has waited since spawn. */
function elapsedText(record: AgentRecord): string {
  if (record.status === "queued") return formatMs(Date.now() - record.startedAt);
  return formatDuration(record.startedAt, record.completedAt);
}

/** One agent's roster line, fields in the order the tool's description names them. */
function rosterLine(record: AgentRecord, records: readonly AgentRecord[]): string {
  return [
    `Name: ${record.name ?? "-"}`,
    `Id: ${record.id}`,
    `Owner: ${ownerRef(record, records)}`,
    // The type id, not its display name: it is the value `subagent_type` takes back.
    `Type: ${toSingleLine(record.type)}`,
    `Status: ${record.status}`,
    `Elapsed: ${elapsedText(record)}`,
    `Tool: ${record.currentTool ? toSingleLine(record.currentTool) : "-"}`,
    `Last: ${lastReportLine(record)}`,
  ].join(" | ");
}

/** The whole roster: one line per record, newest first as `listAgents()` returns them. */
export function renderRoster(records: readonly AgentRecord[]): string {
  if (records.length === 0) return "No agents in this process.";
  return records.map((record) => rosterLine(record, records)).join("\n");
}

/**
 * The `ListAgents` tool. `list` is read per call, so the roster reflects the
 * manager at the moment the model asks — after a spawn, before a settle, and
 * after an eviction alike.
 */
export function createListAgentsTool(list: () => AgentRecord[]): ToolDefinition {
  return defineTool({
    name: SUBAGENT_TOOL_NAMES.LIST_AGENTS,
    label: "List Agents",
    description: LIST_AGENTS_TOOL.description,
    promptSnippet: LIST_AGENTS_TOOL.snippet,
    parameters: Type.Object({}),
    execute: async () => {
      const records = list();
      return { content: [{ type: "text" as const, text: renderRoster(records) }], details: undefined };
    },
  });
}
