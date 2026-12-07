/**
 * agent-display.ts — Shared display helpers and types for the agent surfaces (FleetView, notifications, results, conversation viewer).
 */

import { getConfig } from "../agent-types.js";
import { type ModelRegistry, resolveModelPin } from "../model-resolver.js";
import { safeTruncate, stripControlChars, toSingleLine } from "../text-safety.js";
import type { AgentInvocation, AgentRecord, SubagentType } from "../types.js";
import { getLifetimeTotal, type LifetimeUsage, type SessionLike } from "../usage.js";

// ---- Constants ----

/** Braille spinner frames for animated running indicator. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Statuses that indicate an error/non-success outcome (used for linger behavior and icon rendering). */
export const ERROR_STATUSES = new Set(["error", "aborted", "steered", "stopped", "interrupted"]);

/** Tool name → human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
  read: "reading",
  bash: "running command",
  edit: "editing",
  write: "writing",
  grep: "searching",
  find: "finding files",
  ls: "listing",
};

// ---- Types ----

export type Theme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
};

/** Per-agent live activity state. */
export interface AgentActivity {
  activeTools: Map<string, string>;
  toolUses: number;
  responseText: string;
  session?: SessionLike;
  /** Current turn count. */
  turnCount: number;
  /** Effective max turns for this agent (undefined = unlimited). */
  maxTurns?: number;
  /** Lifetime usage breakdown — see LifetimeUsage docs. */
  lifetimeUsage: LifetimeUsage;
}

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
  displayName: string;
  description: string;
  subagentType: string;
  toolUses: number;
  tokens: string;
  durationMs: number;
  status: "running" | "completed" | "steered" | "aborted" | "stopped" | "interrupted" | "error" | "background";
  /** Short label for the model the run used, e.g. "haiku 4.5". */
  modelName?: string;
  /** Notable config tags (e.g. ["thinking: high", "worktree"]). */
  tags?: string[];
  /** Current turn count. */
  turnCount?: number;
  /** Effective max turns (undefined = unlimited). */
  maxTurns?: number;
  /** Estimated cost in USD; 0 when the model has no pricing data. */
  cost?: number;
  agentId?: string;
  error?: string;
}

// ---- Formatting helpers ----

/** Derive a short model label from a model string. */
export function shortModelLabel(model: string): string {
  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
  const name = model.includes("/") ? model.split("/").pop()! : model;
  // Strip trailing date suffix (e.g. "claude-haiku-4-5-20251001" → "claude-haiku-4-5")
  return name.replace(/-\d{8}$/, "");
}

/**
 * The `/agents` model-column label for an agent frontmatter pin, resolved by pi's
 * own resolver. An unpinned agent is deliberately static — the real settings
 * default is resolved asynchronously at spawn. A pin pi cannot resolve reads
 * `(unavailable)`; there is no fallback to name.
 */
export function agentModelLabel(model: string | undefined, registry?: ModelRegistry): string {
  if (!model) return "settings default";
  const label = shortModelLabel(model);
  if (!registry) return label;
  const resolved = resolveModelPin(registry, model);
  if ("error" in resolved) return `${label} (unavailable)`;
  if (!resolved.hasAuth) return `${label} (no API key)`;
  if (resolved.warning) return `${label} (custom id)`;
  // Surface what it actually resolved to when pi picked another provider (a gateway's literal
  // id). The pin's `:suffix` is stripped only when the wrapper returned a level: a colon-bearing
  // id the pin carries verbatim is part of the id, never a suffix.
  const resolvedFull = `${resolved.model.provider}/${resolved.model.id}`;
  const pin = resolved.thinkingLevel ? model.replace(new RegExp(`:${resolved.thinkingLevel}$`), "") : model;
  if (pin.toLowerCase() === resolvedFull.toLowerCase()) return label;
  return `${label} (→ ${resolvedFull})`;
}

/** What a parked child shows instead of its status word: `blocked · <title>`, or undefined when none is parked. */
export function blockedLabel(record: Pick<AgentRecord, "dialog">): string | undefined {
  return record.dialog ? `blocked · ${toSingleLine(record.dialog.title)}` : undefined;
}

/** Queued for a slot: a spawn not yet admitted, or a run held at the provider gate. */
export function isQueued(record: AgentRecord): boolean {
  return record.status === "queued" || (record.status === "running" && record.gated === true);
}

/** Apply foreground styling while restoring it after nested foreground/full ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
  const styledEmpty = theme.fg(color, "");
  const styleStart = styledEmpty.replace(/\u001b\[(?:0|39)m/g, "");
  return theme.fg(color, text.replace(/\u001b\[(?:0|39)m/g, reset => `${reset}${styleStart}`));
}

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

/** An agent's lifetime token total, or "" when it recorded none. */
export function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
  const total = getLifetimeTotal(o.lifetimeUsage);
  return total > 0 ? formatTokens(total) : "";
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

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `⇊N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (⇊2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ⇊2)"    — both
 */
export function formatSessionTokens(
  tokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenStr = formatTokens(tokens);
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `⇊${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  return `${tokenStr} (${annot.join(" · ")})`;
}

/** Format turn count with optional max limit: "↻5≤30" or "↻5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

/** Icon and trailing status text for a finished agent (shared by the FleetView rows and the result views). */
export function finishedStatus(
  a: { status: string; error?: string; limitReason?: "time"; timeLimit?: "wrapped" | "stopped"; endedBy?: "stop" | "pause" },
  theme: Theme,
): { icon: string; statusText: string } {
  if (a.status === "completed") {
    let timeText = " (time limit)";
    if (a.timeLimit === "wrapped") timeText = " (wrapped up for the time limit)";
    else if (a.timeLimit === "stopped") timeText = " (stopped at the time limit)";
    return { icon: theme.fg("success", "✓"), statusText: a.limitReason === "time" ? theme.fg("warning", timeText) : "" };
  }
  if (a.status === "steered") return { icon: theme.fg("warning", "✓"), statusText: theme.fg("warning", " (turn limit)") };
  // Warning, not dim: a paused child is resumable by its parent, like an interrupted run.
  if (a.endedBy === "pause") return { icon: theme.fg("warning", "■"), statusText: theme.fg("warning", " paused") };
  if (a.status === "stopped") return { icon: theme.fg("dim", "■"), statusText: theme.fg("dim", " stopped") };
  if (a.status === "interrupted") return { icon: theme.fg("warning", "■"), statusText: theme.fg("warning", " interrupted") };
  if (a.status === "error") {
    const err = a.error ? toSingleLine(a.error) : "";
    const errMsg = err ? `: ${safeTruncate(err, 60)}` : "";
    return { icon: theme.fg("error", "✗"), statusText: theme.fg("error", ` error${errMsg}`) };
  }
  // aborted
  return { icon: theme.fg("error", "✗"), statusText: theme.fg("warning", " aborted") };
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format duration from start/completed timestamps. */
export function formatDuration(startedAt: number, completedAt?: number): string {
  if (completedAt) return formatMs(completedAt - startedAt);
  return `${formatMs(Date.now() - startedAt)} (running)`;
}

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType): string {
  return getConfig(type).displayName;
}

/** Short label for prompt mode: "twin" for append, nothing for replace (the default). */
export function getPromptModeLabel(type: SubagentType): string | undefined {
  const config = getConfig(type);
  return config.promptMode === "append" ? "twin" : undefined;
}

/**
 * Mode label is not included — callers add it where they want it.
 *
 * Both model forms come back so each surface can pick by width; the
 * "(asked X)" annotation is applied here rather than by callers, so a level the
 * spawn did not honor cannot be rendered as though it had been.
 */
export function buildInvocationTags(
  invocation: AgentInvocation | undefined,
): { modelName?: string; modelId?: string; tags: string[] } {
  const tags: string[] = [];
  if (!invocation) return { tags };
  // The effective value with the request kept beside it, e.g. "low (asked max)":
  // pi clamped the level to what the model supports.
  const thinking = invocation.thinking && invocation.requestedThinking && invocation.requestedThinking !== invocation.thinking
    ? `${invocation.thinking} (asked ${invocation.requestedThinking})`
    : invocation.thinking;
  if (thinking) tags.push(`thinking: ${thinking}`);
  if (invocation.isolation === "worktree") tags.push("worktree");
  if (invocation.inheritContext) tags.push("inherit context");
  if (invocation.maxTurns != null) tags.push(`max turns: ${invocation.maxTurns}`);
  return { modelName: invocation.modelName, modelId: invocation.modelId, tags };
}

/** Truncate text to a single line, max `len` chars. */
function truncateLine(text: string, len = 60): string {
  const raw = text.split("\n").find(l => l.trim())?.trim() ?? "";
  const line = stripControlChars(raw);
  if (line.length <= len) return line;
  return safeTruncate(line, len) + "…";
}

/** Build a human-readable activity string from currently-running tools or response text. */
export function describeActivity(activeTools: Map<string, string>, responseText?: string): string {
  if (activeTools.size > 0) {
    const groups = new Map<string, number>();
    for (const toolName of activeTools.values()) {
      const action = TOOL_DISPLAY[toolName] ?? toolName;
      groups.set(action, (groups.get(action) ?? 0) + 1);
    }

    const parts: string[] = [];
    for (const [action, count] of groups) {
      if (count > 1) {
        parts.push(`${action} ${count} ${action === "searching" ? "patterns" : "files"}`);
      } else {
        parts.push(action);
      }
    }
    return parts.join(", ") + "…";
  }

  // No tools active — show truncated response text if available
  if (responseText && responseText.trim().length > 0) {
    return truncateLine(responseText);
  }

  return "thinking…";
}
