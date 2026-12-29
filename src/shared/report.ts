/**
 * report.ts — what the agent that started another one reads when it ends: how it ended, what the run took, and its
 * answer. One text for every host: the CLI fills it from its record (`src/index.ts`), a durable host from its stored
 * conversation (`src/durable/report.ts`).
 */

import { FAILURE_PREVIEW_MAX_CHARS_CEILING, type SubagentsSettings } from "./settings.js";
import { safeTruncate, stripControlChars, toSingleLine } from "./text-safety.js";

/** How a run ended. */
export type EndedRun = {
  status: string;
  limitReason?: "time";
  capMinutes?: number;
  timeLimit?: "wrapped" | "stopped";
  stoppedAtShutdown?: boolean;
  endedBy?: "stop" | "pause";
  stoppedBy?: "rpc" | "main" | { agentId: string };
  parentAgentId?: string;
};

/** One ended run, as its report names it. */
export type ReportedRun = EndedRun & {
  id: string;
  /** The type's display name. */
  agent: string;
  description?: string;
  result?: string;
  error?: string;
  turns?: number;
  maxTurns?: number;
  toolUses?: number;
  /** Tokens and cost of the agent and of every agent it started. A cost of 0 is not written. */
  tokens?: number;
  cost?: number;
  /** `formatContext`'s. */
  context?: string | null;
  compactions?: number;
  durationMs?: number;
  /** Its session file, when there is one. */
  sessionFile?: string;
};

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

/**
 * Format a cost as `~$0.0042`, or "" when there is nothing to show.
 *
 * The tilde is load-bearing: this is pi's own estimate from the model's listed
 * rates, not a billed figure, and the surfaces that print it sit next to token
 * counts that ARE exact.
 *
 * Nothing is printed for zero, which is also what a model with no pricing data
 * reports: `$0.00` beside a local model's tokens would claim its cost was
 * measured and found to be nothing, rather than never measured at all. For the
 * same reason a real cost too small for four decimals reads `<$0.0001` — it was
 * measured, and rounding it to `~$0.0000` would say the opposite.
 */
export function formatCost(cost: number): string {
  // Also catches NaN and Infinity: a non-finite total would otherwise render
  // "~$Infinity" through toFixed.
  if (!Number.isFinite(cost) || cost <= 0) return "";
  if (cost < 0.0001) return "<$0.0001";
  if (cost >= 1) return `~$${cost.toFixed(2)}`;
  // Under a dollar: cents at minimum, four decimals at most, nothing trailing.
  // Most single runs land between a tenth of a cent and a dime, where rounding
  // to cents would collapse a 4x difference in spend into the same figure.
  const rounded = Number(cost.toFixed(4));
  const decimals = (String(rounded).split(".")[1] ?? "").length;
  return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/** Format turn count with optional max limit: "↻5≤30" or "↻5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format a context-window size for the report: "1.0M" at ≥1M, else "NNNk". */
function formatContextWindow(contextWindow: number): string {
  return contextWindow >= 1_000_000 ? "1.0M" : `${(contextWindow / 1000).toFixed(0)}k`;
}

/** `<percent>% of <window>` ("61.0% of 200k"), or null without a usable window or percent. A real 0.0% renders. */
export function formatContext(percent: number | null | undefined, contextWindow: number | null | undefined): string | null {
  if (percent == null || !Number.isFinite(percent) || percent < 0) return null;
  if (contextWindow == null || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return `${percent.toFixed(1)}% of ${formatContextWindow(contextWindow)}`;
}

/** Human-readable status word for the completion report header. */
function getStatusWord(status: string, limitReason?: "time", timeLimit?: "wrapped" | "stopped"): string {
  if (limitReason === "time") {
    // Mirrors getStatusNote below: change both together.
    if (timeLimit === "wrapped" && status === "error") return "errored while wrapping up for the time limit";
    if (timeLimit === "wrapped") return "wrapped up for the time limit";
    if (timeLimit === "stopped") return "stopped at the time limit";
    return "time limit reached";
  }
  switch (status) {
    case "completed": return "completed";
    case "error": return "error";
    case "stopped": return "stopped";
    case "interrupted": return "interrupted";
    case "aborted": return "aborted";
    case "steered": return "wrapped up (turn limit)";
    default: return toSingleLine(String(status)) || "unknown";
  }
}

/** Completion-report glyph: success only for terminal success statuses. */
function getStatusGlyph(status: string): string {
  switch (status) {
    case "completed":
    case "steered": return "✓";
    case "error":
    case "stopped":
    case "interrupted":
    case "aborted": return "✗";
    default: return "○";
  }
}

/**
 * Explicit parenthetical note for a non-normal terminal outcome, so the parent
 * agent can't mistake partial output for a completed result. Empty string for a
 * clean completion (and any unknown/non-terminal status).
 *
 * `stopped` (someone stopped it, named by `stopActor`) is deliberately distinct from
 * `aborted` (the turn limit was hit) — the parent should treat a deliberate stop
 * differently from a budget cutoff. `interrupted` names its cause: a crash, or pi shutting down.
 */
export function getStatusNote(record: EndedRun): string {
  const { status, limitReason, capMinutes, timeLimit } = record;
  // Before the status cases: a paused child is `stopped`, but "STOPPED BY THE USER" is the wrong story.
  if (record.endedBy === "pause") return " (PAUSED when its parent ended — output is partial; its parent continues it with SendMessage)";
  if (limitReason === "time") {
    const minutes = capMinutes === undefined ? "" : ` ${capMinutes} min`;
    // Mirrors getStatusWord above: change both together.
    if (timeLimit === "wrapped" && status === "error") return ` (errored while wrapping up for the${minutes} time limit; the report was not written; resume with SendMessage to continue)`;
    if (timeLimit === "wrapped") return ` (wrapped up for the${minutes} time limit; resume with SendMessage to continue)`;
    if (timeLimit === "stopped") return ` (stopped at the${minutes} time limit; resume with SendMessage to continue)`;
    // A record without `timeLimit` predates the wrapped/stopped split and keeps the plain wording.
    const cap = capMinutes === undefined ? "" : ` (${capMinutes} min)`;
    return ` (time limit reached${cap}; resume with SendMessage to continue)`;
  }
  switch (status) {
    case "stopped":
      return ` (STOPPED BY ${stopActor(record)} before completion — output is partial; the task was NOT finished)`;
    case "interrupted":
      return ` (INTERRUPTED ${record.stoppedAtShutdown ? "when pi shut down" : "by a crash"} before completion — output is partial; the task was NOT finished)`;
    case "aborted":
      return " (aborted — hit the turn limit before completion; output may be incomplete)";
    case "steered":
      return " (wrapped up at the turn limit — output may be partial)";
    default:
      return "";
  }
}

/**
 * Who stopped a `stopped` run, as its owner reads it: the user, another extension, or a model's `TaskStop`. A
 * stop by the owner itself says so, since an agent may not know its own id.
 */
function stopActor({ stoppedBy, parentAgentId }: Pick<EndedRun, "stoppedBy" | "parentAgentId">): string {
  if (stoppedBy === undefined) return "THE USER";
  if (stoppedBy === "rpc") return "ANOTHER EXTENSION (subagents:rpc:stop)";
  const owner = parentAgentId ?? "main";
  if (stoppedBy === "main") return owner === "main" ? "YOU WITH TaskStop" : "main WITH TaskStop";
  return stoppedBy.agentId === owner ? "YOU WITH TaskStop" : `AGENT ${stoppedBy.agentId} WITH TaskStop`;
}

const HEADER_PREVIEW_MAX_CHARS = 300; // ~one wrapped line; description/error are untrusted input.

/** Bound a sanitized header field to the shared preview cap, marking truncation. */
export function headerPreview(s: string): string {
  return s.length > HEADER_PREVIEW_MAX_CHARS ? `${safeTruncate(s, HEADER_PREVIEW_MAX_CHARS)}…` : s;
}

/** The settings contract for the failure preview cap: a positive integer within the settings ceiling. */
export function isValidFailurePreviewCap(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= FAILURE_PREVIEW_MAX_CHARS_CEILING;
}

/** Validate and return `failurePreviewMaxChars` — user-set input, untrusted until checked. */
function failurePreviewCap(settings: Pick<SubagentsSettings, "failurePreviewMaxChars">): number {
  const cap = settings.failurePreviewMaxChars;
  if (typeof cap !== "number" || !isValidFailurePreviewCap(cap)) {
    throw new Error("failurePreviewMaxChars must be a positive integer within the settings ceiling on failure status");
  }
  return cap;
}

/** Build the result body (below the `---` separator). Caps failure-mode bodies; success/aborted/steered uncapped. */
function buildResultPreview(record: Pick<ReportedRun, "status" | "result" | "error">, settings: Pick<SubagentsSettings, "failurePreviewMaxChars">): string {
  const isFailure = record.status === "error" || record.status === "stopped" || record.status === "interrupted";
  // Terminal-safety strip only: markdown structure and XML-ish text pass
  // through untouched, while escape/control bytes (OSC clipboard writes and
  // links, CSI screen clears, C0/C1, invisible format characters) never reach
  // the terminal.
  const body = stripControlChars(String(record.result ?? record.error ?? ""));
  // Validate before the empty-body return: the metadata `Error:` line uses the
  // same cap and must see the same validated value.
  const cap = isFailure ? failurePreviewCap(settings) : Number.POSITIVE_INFINITY;
  if (!body) return "No output.";
  return body.length > cap
    ? safeTruncate(body, cap) + "\n…(truncated, see transcript)"
    : body;
}

/**
 * One ended run as a markdown report: both what the agent that started it reads and what a host shows. Terminal control
 * sequences are stripped from every field while markdown stays, and the answer goes last (an unbalanced fence in it
 * cannot swallow the lines above).
 */
export function completionReport(run: ReportedRun, settings: Pick<SubagentsSettings, "failurePreviewMaxChars">): string {
  const more = (count: number | undefined): count is number => count !== undefined && Number.isFinite(count) && count > 0;
  const stats: string[] = [];
  if (more(run.turns)) stats.push(formatTurns(run.turns, Number.isFinite(run.maxTurns) ? run.maxTurns : undefined));
  if (more(run.toolUses)) stats.push(`${run.toolUses} tool use${run.toolUses === 1 ? "" : "s"}`);
  if (more(run.tokens)) stats.push(formatTokens(run.tokens));
  // Omitted when there is no cost to show, so an unpriced model reports tokens
  // and no dollars rather than a `$0.00` that reads as measured-and-free.
  const cost = formatCost(run.cost ?? 0);
  if (cost) stats.push(cost);
  if (run.context != null) stats.push(`ctx ${run.context}`);
  if (more(run.compactions)) stats.push(`⇊${run.compactions}`);
  if (more(run.durationMs)) stats.push(formatMs(run.durationMs));

  const description = headerPreview(toSingleLine(String(run.description ?? ""))) || "(no description)";
  const agentName = headerPreview(toSingleLine(run.agent)) || "Agent";
  let header = `**${getStatusGlyph(String(run.status))} ${agentName} ${getStatusWord(run.status, run.limitReason, run.timeLimit)}: ${description}**`;
  const errorText = run.error && (run.status === "error" || run.status === "stopped" || run.status === "interrupted")
    ? toSingleLine(String(run.error))
    : "";
  const errorPreview = headerPreview(errorText);
  if (errorPreview) header += ` — ${errorPreview}`;
  header += getStatusNote(run);
  if (stats.length > 0) header += ` · ${stats.join(" · ")}`;

  const metadata = [`Agent: ${toSingleLine(String(run.id))}`];
  if (run.sessionFile) metadata.push(`Session: ${toSingleLine(run.sessionFile)}`);
  const body = buildResultPreview(run, settings);
  // The header only previews the error. When a partial result replaces the error
  // in the body, carry the full sanitized error here so its tail is not lost.
  if (errorText.length > HEADER_PREVIEW_MAX_CHARS && run.result != null) {
    const cap = failurePreviewCap(settings); // same validated cap as the body
    const fullError = errorText.length > cap ? `${safeTruncate(errorText, cap)}\n…(truncated, see transcript)` : errorText;
    metadata.push(`Error: ${fullError}`);
  }

  return [header, "", metadata.join("\n"), "", "---", "", body].join("\n");
}
