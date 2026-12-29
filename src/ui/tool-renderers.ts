/**
 * The rows of an Agent and a SendMessage call. Apart from the tools, so that Pi Roam's /export (pi-tree-navigator) draws
 * these calls with the same code: nothing here may need a running extension.
 */

import { keyText, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { formatTurns, headerPreview } from "../shared/report.js";
import { safeTruncate, stripControlChars, toSingleLine } from "../shared/text-safety.js";
import type { DeliverOutcome } from "../types.js";
import type { AgentDetails } from "./agent-display.js";
import { fgPreservingNestedStyles } from "./nested-styles.js";

interface Renderers<Args> {
  renderCall(args: Args, theme: Theme, context: Parameters<NonNullable<ToolDefinition["renderCall"]>>[2]): Text;
  renderResult: NonNullable<ToolDefinition["renderResult"]>;
}

export type SendOutcome = Exclude<DeliverOutcome, false> | "not-found" | "failed";

const INSTRUCTION_PREVIEW_SCAN_CHARS = 512;   // per-render sanitizer window for the steer preview
const INSTRUCTION_PREVIEW_COLS = 80;          // column budget for the steer preview

/** Expanded body copy of a parent→child instruction — full text, no caps. */
function instructionBody(raw: string, theme: Pick<Theme, "fg">): string {
  const text = stripControlChars(raw).trimEnd();
  if (!text.trim()) return "";   // whitespace-only → no stray blank line
  return text
    .split("\n")
    .map((l) => theme.fg("dim", `  ${l}`))
    .join("\n");
}

/** Pure hint formatter — no global keybinding dependency, exported for tests. */
export function formatInstructionHint(key: string, theme: Pick<Theme, "fg">): string {
  return key ? theme.fg("dim", ` (${key} to expand)`) : "";
}

/** ` (ctrl+o to expand)` for the user's current binding — omitted when unbound/headless. */
function instructionHint(theme: Pick<Theme, "fg">): string {
  return formatInstructionHint(keyText("app.tools.expand"), theme);
}

/** `displayNameOf`: what an agent type is called on screen. */
export function agentRenderers(displayNameOf: (type: string) => string): Renderers<{ subagent_type?: unknown; description?: unknown; prompt?: unknown }> {
  return {
    renderCall(args, theme, context) {
      const displayName = typeof args.subagent_type === "string" ? toSingleLine(displayNameOf(args.subagent_type)) : "Agent";
      const desc = typeof args.description === "string" ? headerPreview(toSingleLine(args.description)) : "";
      const marker = context.expanded ? "▾" : "▸";
      let head = marker + " " + theme.fg("toolTitle", theme.bold(displayName));
      if (desc) head += "  " + theme.fg("muted", desc);

      if (context.expanded) {
        const raw = typeof args.prompt === "string" ? args.prompt : "";
        const body = instructionBody(raw, theme);
        if (body) return new Text(head + "\n" + body, 0, 0);
      }
      return new Text(head, 0, 0);
    },

    renderResult(result, { expanded }, theme, context) {
      const details = result.details as AgentDetails | undefined;
      // Display copies only: `execute` hands the model the raw child text.
      if (!details) {
        const text = result.content[0]?.type === "text" ? result.content[0].text : "";
        const body = typeof text === "string" ? stripControlChars(text) : "";
        // A refusal carries no details: paint it with the error colour so the row
        // matches the failed tool result pi records for it.
        return new Text(context.isError ? theme.fg("error", body) : body, 0, 0);
      }

      // Helper: build "haiku · thinking: high · ↻5≤30 · 3 tool uses · 33.8k tokens" stats string
      const stats = (d: AgentDetails) => {
        const parts: string[] = [];
        if (d.modelName) parts.push(toSingleLine(d.modelName));
        if (d.tags) parts.push(...d.tags.map(t => toSingleLine(t)));
        if (d.turnCount != null && d.turnCount > 0) {
          parts.push(formatTurns(d.turnCount, d.maxTurns));
        }
        if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
        if (d.tokens) parts.push(d.tokens);
        return parts.map(p => fgPreservingNestedStyles(theme, "dim", p)).join(" " + theme.fg("dim", "·") + " ");
      };

      // ---- Background agent launched ----
      if (details.status === "background") {
        const hint = !expanded && typeof (context.args as { prompt?: unknown })?.prompt === "string"
          ? instructionHint(theme)
          : "";
        return new Text(theme.fg("dim", `  ⎿  Running in background (ID: ${details.agentId})${hint}`), 0, 0);
      }

      // ---- Error / Aborted (hard max_turns) ----
      // Legacy fallthrough: a replayed pre-change row carrying a retired inline
      // status (running/completed/steered/stopped) lands here.
      const s = stats(details);
      let line = theme.fg("error", "✗") + (s ? " " + s : "");

      if (details.status === "error") {
        line += "\n" + theme.fg("error", `  ⎿  Error: ${toSingleLine(String(details.error ?? "")) || "unknown"}`);
      } else {
        line += "\n" + theme.fg("warning", "  ⎿  Aborted (max turns exceeded)");
      }

      return new Text(line, 0, 0);
    },
  };
}

/** `describe`: the task of the agent that an address names, if it is known here. */
export function sendMessageRenderers(describe: (to: string) => string | undefined): Renderers<{ to?: unknown; message?: unknown }> {
  return {
    renderCall(args, theme, context) {
      const a = args ?? {};
      const agentId = typeof a.to === "string" ? a.to : "";
      const raw = typeof a.message === "string" ? a.message : "";
      const state = context.state as { sendDesc?: string };

      // Freeze the first resolved description so record eviction cannot flip the row.
      if (!state.sendDesc && agentId) {
        const desc = toSingleLine(describe(agentId));
        if (desc) state.sendDesc = desc;
      }
      // Both header parts are display copies: sanitize + cap.
      const target = headerPreview(state.sendDesc ?? "") || headerPreview(toSingleLine(agentId));

      const marker = context.expanded ? "▾" : "▸";
      let head = marker + " " + theme.fg("toolTitle", theme.bold("SendMessage"));
      if (target) head += "  " + theme.fg("muted", target);

      // Expanded: the result renderer owns the body once a result exists; while the
      // call is still pending (no result applied, e.g. replay after an abort) the
      // call shows it so the instruction is never invisible. The body is
      // built only when it can be shown, so collapsed renders stay O(preview window).
      if (context.expanded) {
        const body = context.isPartial ? instructionBody(raw, theme) : "";
        return new Text(body ? head + "\n" + body : head, 0, 0);
      }

      const plain = toSingleLine(safeTruncate(raw, INSTRUCTION_PREVIEW_SCAN_CHARS));
      // `plain` carries no escapes, so the full SGR reset pi-tui puts around a cut's ellipsis is dropped: mid-row it
      // would clear the tool row's background for the ellipsis and the expand hint after it.
      const shown = truncateToWidth(plain, INSTRUCTION_PREVIEW_COLS, "…").replaceAll("\u001b[0m", "");
      // A blind 512-unit cut hides content without changing `plain`.
      const hidden = shown !== plain || raw.length > INSTRUCTION_PREVIEW_SCAN_CHARS || /[\n\r\t]/.test(raw);
      if (!shown) return new Text(head + (hidden ? instructionHint(theme) : ""), 0, 0);
      const hint = hidden ? instructionHint(theme) : "";
      return new Text(head + "  " + theme.fg("muted", shown) + hint, 0, 0);
    },

    renderResult(result, { expanded }, theme, context) {
      const outcome = (result.details as { sendOutcome?: SendOutcome } | undefined)?.sendOutcome;
      const failure = outcome === "not-found" || outcome === "failed";
      // A synthetic abort/error result carries no details.
      const color = context.isError || failure ? "error" : "dim";
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const cleaned = typeof text === "string" ? stripControlChars(text).trimEnd() : "";
      const status = cleaned.trim()
        ? cleaned.split("\n").map((l) => theme.fg(color, `  ⎿  ${l}`)).join("\n")
        : "";
      const raw = typeof (context.args as { message?: unknown })?.message === "string"
        ? (context.args as { message: string }).message
        : "";
      const body = instructionBody(raw, theme);
      if (expanded && body) {
        return new Text(body + (status ? "\n" + status : ""), 0, 0);
      }
      return new Text(status, 0, 0);
    },
  };
}
