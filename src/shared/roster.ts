/**
 * roster.ts — how `ListAgents` prints one agent, in the CLI and in Pi Roam: each host fills a `RosterEntry` from what it
 * keeps of the agent.
 */
import { formatMs } from "./report.js";
import { safeTruncate, toSingleLine } from "./text-safety.js";

/** Longest last-report line the roster carries. */
export const MAX_REPORT_LINE = 160;

/**
 * The tail a worktree run appends to its result, which is the extension's words,
 * not the agent's: the branch it kept and how to merge it, or — when git could not
 * save its changes — where the copy stayed. Stripped, so a failed run's line is
 * still its error, not the sentence about the copy.
 */
const WORKTREE_TAIL = /\n\n---\n(?:Changes saved to branch|No new changes;|Its changes could not be saved to a branch)[\s\S]*$/;

/** What an agent said, how its run failed, and what it was asked to do. */
export type Said = { readonly result?: string; readonly error?: string; readonly description?: string };

export type RosterEntry = Said & {
  readonly name?: string;
  readonly id: string;
  /** Whoever started it, as an address. */
  readonly owner: string;
  /** The type id, not its display name: it is the value `subagent_type` takes back. */
  readonly type?: string;
  readonly status: string;
  readonly startedAt?: number;
  /** When its run ended; left out while it runs. */
  readonly completedAt?: number;
  readonly currentTool?: string;
};

/** The last non-empty line of `text`, single-lined; "" when it has none. */
function lastLine(text: string | undefined): string {
  if (!text) return "";
  const lines = text.split("\n").map(toSingleLine).filter((line) => line.length > 0);
  return lines.at(-1) ?? "";
}

/**
 * What the agent said last: its result line with the worktree tail stripped, else
 * its error line, else what it was asked to do.
 */
export function lastReportLine({ result, error, description }: Said): string {
  const said = lastLine((result ?? "").replace(WORKTREE_TAIL, "")) || lastLine(error) || toSingleLine(description ?? "");
  return safeTruncate(said, MAX_REPORT_LINE);
}

/** Elapsed time: settled reads start-to-end, a running run counts up, a queued one has waited since spawn. */
function elapsedText({ status, startedAt, completedAt }: RosterEntry, now: number): string {
  if (startedAt === undefined) return "-";
  if (status !== "queued" && completedAt) return formatMs(completedAt - startedAt);
  return formatMs(now - startedAt) + (status === "queued" ? "" : " (running)");
}

/** One agent's roster line, fields in the order the tool's description names them. */
export function rosterLine(entry: RosterEntry, now: number): string {
  return [
    `Name: ${entry.name || "-"}`,
    `Id: ${entry.id}`,
    `Owner: ${entry.owner}`,
    `Type: ${entry.type ? toSingleLine(entry.type) : "-"}`,
    `Status: ${entry.status}`,
    `Elapsed: ${elapsedText(entry, now)}`,
    `Tool: ${entry.currentTool ? toSingleLine(entry.currentTool) : "-"}`,
    `Last: ${lastReportLine(entry) || "-"}`,
  ].join(" | ");
}
