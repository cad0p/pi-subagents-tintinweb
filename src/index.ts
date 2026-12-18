/**
 * pi-agents — A pi extension providing Claude Code-style autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   ListAgents        — LLM-callable: the roster (name, id, owner, type, status, elapsed, tool, last report)
 *   SendMessage       — LLM-callable: message an agent by name or id (steers a running one, resumes a finished one you own)
 *
 * Commands:
 *   /agents                 — Interactive agent management menu
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type CrashRecoveryDecision, crashRecoveryDecision, sessionKey } from "@cad0p/pi-background-work";
import type { Model } from "@earendil-works/pi-ai";
import { defineTool, type EntryRenderer, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, getSettingsListTheme, InteractiveMode, type KeybindingsManager, keyText, type SessionStartEvent, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, type EditorTheme, Key, matchesKey, type SettingItem, SettingsList, Spacer, Text, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { type BroadcastResult, broadcastText, wildcardNoMatchText } from "./agent-access.js";
import { shortAgentId } from "./agent-id.js";
import { AgentManager, NUDGE_HOLD_MS, readPolicy, type SpawnOptions } from "./agent-manager.js";
import { freeName } from "./agent-name.js";
import { createListAgentsTool } from "./agent-roster.js";
import { type ChildSessionSettings, getDefaultMaxTurns, getGraceTurns, isDiagnosticActivity, normalizeMaxTurns, resolveChildSettings, setDefaultMaxTurns, setGraceTurns } from "./agent-runner.js";
import { createTaskStopTool } from "./agent-stop.js";
import {
  AGENT_PROMPT_SNIPPET,
  AGENT_TOOL_GUIDELINES,
  type AgentToolSpec,
  agentToolParameters,
  buildAgentToolDescription,
  buildCompactTypeListText,
  buildTypeListText,
  getToolDescriptionMode,
  isolationCompactGuidelineText,
  isolationGuidelineText,
  SEND_MESSAGE_TOOL,
  SUBAGENT_TOOL_NAMES,
  scheduleGuidelineText,
  setAgentToolSpec,
  setToolDescriptionMode,
} from "./agent-tools-text.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getAllTypes, getAvailableTypes, getFallbackSubagent, IMPLICIT_FALLBACK, implicitFallbackProblem, isDefaultsDisabled, isFallbackResolvable, NO_FALLBACK, registerAgents, resolveEnabledType, resolveSpawnType, resolveType, setDefaultsDisabled, setFallbackSubagent } from "./agent-types.js";
import { type BackgroundWorkSource, registerSubagentDisplayProvider, registerSubagentProvider } from "./background-work.js";
import { inChildSessionContext, takeLeakedChildContextRead } from "./child-context.js";
import { isChildSession } from "./child-sessions.js";
import { type RpcHandle, registerRpcHandlers, type SpawnOutcome } from "./cross-extension-rpc.js";
import { isStrictAgentFilesEnabled, loadCustomAgents, setStrictAgentFiles } from "./custom-agents.js";
import { capDebugEnabled } from "./debug.js";
import { deliveryText } from "./delivery-text.js";
import { type FleetKeyConfig, type FleetKeys, resolveFleetKeys } from "./fleet-keys.js";
import { type ImplPublication, MANAGER_KEY, publishImpl, retireImpl, retractImpl, routedToolActivity } from "./impl-route.js";
import { guardInitAsync, guardInitVoid, recordInitFailure, takeInitFailures } from "./init-guard.js";
import { isolatedParamError, resolveAgentInvocationConfig } from "./invocation-config.js";
import { type AccountedTotal, type ClosedRun, isNewerLedgerEntry, LEDGER_VERSION, lastActivityOf, openChildSession, type ReplayOptions, readAccounted, replayLedger, SHUTDOWN_NOTICE_ENTRY, type ShutdownStop, sessionSelection, settledRecord, settledRuns, shutdownStops, spawnsOf } from "./ledger.js";
import { AGENT_MESSAGE_TYPE, MAIN_SENDER } from "./message-frame.js";
import { describeModel, type ModelRegistry, modelRuntimeOf, noApiKeyMessage, resolveModelPin, resolveSpawnModel } from "./model-resolver.js";
import { isScopeModelsEnabled, modelScopeWarning, setScopeModelsEnabled } from "./model-scope.js";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "./nested-tools.js";
import { localOwnerHost } from "./owner-identity.js";
import { resolveAddress } from "./peer-protocol.js";
import { activePeer, listPeers, notePeerMessagingOff, type PeerListener, peerRoster, sendToPeer, startPeerListener } from "./peer-transport.js";
import { ApplyQueue, DEFAULT_PROFILE, latestProfileEntry, MainProfile, nextProfile, profileSummary, settingsDefaultModel } from "./profile.js";
import { ProgramStatusReporter } from "./program-status.js";
import { type AgentDto, failedSpecDto, fromDto, type HandoverEvent, type HandoverItem, legacyDelivered, publishHandovers, type ReloadHandover, slotHoldersOf, takeHandovers, takeNudgeEntries, takeStrandedHandovers } from "./reload-handover.js";
import { SubagentScheduler } from "./schedule.js";
import { resolveStorePath, ScheduleStore } from "./schedule-store.js";
import { ownEntries, readForkEntry } from "./session-role.js";
import { applyAndEmitLoaded, DEFAULT_SHOW_COST, FAILURE_PREVIEW_MAX_CHARS_CEILING, fallbackRow, loadSettings, type SubagentsSettings, saveAndEmitChanged, type ToolDescriptionMode } from "./settings.js";
import { getStatusNote } from "./status-note.js";
import { safeTruncate, stripControlChars, toSingleLine } from "./text-safety.js";
import { type AgentConfig, type AgentInvocation, type AgentRecord, type DeliverOutcome, type SubagentType, THINKING_LEVELS, type ThinkingLevel } from "./types.js";
import { type AgentActivity, type AgentDetails, agentModelLabel, buildInvocationTags, fgPreservingNestedStyles, formatCost, formatDuration, formatLifetimeTokens, formatMs, formatTokens, formatTurns, getDisplayName, type Theme } from "./ui/agent-display.js";
import { renderAgentMessage } from "./ui/agent-message.js";
import { FleetList, type FleetUICtx, nestIndent, treeOrder } from "./ui/fleet-list.js";
import { capturedInteractiveMode, captureInteractiveMode, NativeTranscriptView, type NativeViewContext } from "./ui/native-view.js";
import { isProfileEditorFactory, markProfileEditorFactory, ProfileEditor, profilePicker } from "./ui/profile-editor.js";
import { showSchedulesMenu } from "./ui/schedule-menu.js";
import { addUsage, bookedSubagentUsage, excessUsage, formatSessionContext, getLifetimeCost, getLifetimeTotal, getSessionContextPercent, type LifetimeUsage, SUBAGENT_USAGE_KIND, toReportedByModel, toReportedUsage, UNATTRIBUTED_NOTE, UNATTRIBUTED_USAGE_KEY } from "./usage.js";
import { isLegacyUsageFile, legacySeeds, walkUsageTotals } from "./usage-recovery.js";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "./worktree.js";

// ---- Shared helpers ----

/** Tool execute return value for a text response. */
function textResult<D>(msg: string, details?: D) {
  return { content: [{ type: "text" as const, text: msg }], details };
}

/**
 * A refused call: nothing was spawned or scheduled, so the result must be a
 * failed one. pi reads `isError` off the returned result (pi-agent-core
 * `agent-loop.js`, `isError: result.isError === true`), and it drives the
 * error row background, the transcript's `isError`, and the provider marker.
 */
function refusal(msg: string) {
  return { content: [{ type: "text" as const, text: msg }], details: undefined, isError: true };
}

/** Folds one tool event into an agent's activity state. Shared by the spawn callbacks and the live sink of a reloaded child. */
function applyToolActivity(state: AgentActivity, activity: { type: "start" | "end"; toolName: string }): void {
  if (activity.type === "start") {
    state.activeTools.set(activity.toolName + "_" + Date.now(), activity.toolName);
  } else {
    for (const [key, name] of state.activeTools) {
      if (name === activity.toolName) { state.activeTools.delete(key); break; }
    }
    // A spawn-time diagnostic rides this channel as an `end` event; it is not a tool use.
    if (!isDiagnosticActivity(activity.toolName)) state.toolUses++;
  }
}

/**
 * Create an AgentActivity state and spawn callbacks for tracking tool usage.
 * Used by the background spawn and resume paths to avoid duplication.
 * `agentId` is read per event: a child reloaded by a newer activation reports to that activation's entry.
 */
function createActivityTracker(agentId: () => string | undefined, maxTurns?: number) {
  const state: AgentActivity = {
    activeTools: new Map(),
    toolUses: 0,
    turnCount: 1,
    maxTurns,
    responseText: "",
    session: undefined,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
  };

  const callbacks = {
    onToolActivity: (activity: { type: "start" | "end"; toolName: string }) =>
      routedToolActivity(agentId(), activity, (local) => applyToolActivity(state, local)),
    onTextDelta: (_delta: string, fullText: string) => {
      state.responseText = fullText;
    },
    onTurnEnd: (turnCount: number) => {
      state.turnCount = turnCount;
    },
    onSessionCreated: (session: any) => {
      state.session = session;
    },
    onUsage: (delta: LifetimeUsage) => {
      addUsage(state.lifetimeUsage, delta);
    },
  };

  return { state, callbacks };
}

/** Human-readable status word for the completion report header. */
function getStatusWord(status: string, limitReason?: "time", timeLimit?: "wrapped" | "stopped"): string {
  if (limitReason === "time") {
    // Mirrors getStatusNote (src/status-note.ts): change both together.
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
    default: return sanitizeHeaderText(String(status)) || "unknown";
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
 * Collapse newlines/CRs/tabs and strip control/invisible characters from text
 * that is composed into the report header or metadata lines.
 */
function sanitizeHeaderText(s: string): string {
  return toSingleLine(s);
}

/** Dims one transcript line through the live theme; never throws, because pi turns a throwing renderer into a bare failure line. */
function dim(theme: Pick<Theme, "fg">, line: string): string {
  try {
    // Called through the theme object, never detached: pi's Theme.fg reads this.tokenAnsi.
    return typeof theme?.fg === "function" ? theme.fg("dim", line) : line;
  } catch {
    return line;
  }
}

const DEFAULT_FAILURE_PREVIEW_MAX_CHARS = 65536; // 64 KiB at ASCII.
const HEADER_PREVIEW_MAX_CHARS = 300; // ~one wrapped line; description/error are untrusted input.

/** Bound a sanitized header field to the shared preview cap, marking truncation. */
function headerPreview(s: string): string {
  return s.length > HEADER_PREVIEW_MAX_CHARS ? `${safeTruncate(s, HEADER_PREVIEW_MAX_CHARS)}…` : s;
}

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

/** The settings contract for the failure preview cap: a positive integer within the settings ceiling. */
function isValidFailurePreviewCap(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= FAILURE_PREVIEW_MAX_CHARS_CEILING;
}

/**
 * @internal Coerce the in-memory failure preview cap for the send path:
 * an out-of-contract value (a settings regression) falls back to the default
 * instead of throwing away the completion. Warns once per invalid episode —
 * a valid value re-arms the latch so a later distinct regression warns again,
 * while a still-broken value does not log on every completion.
 */
let warnedInvalidFailurePreviewCap = false;
export function effectiveFailurePreviewCap(value: number): number {
  if (isValidFailurePreviewCap(value)) {
    warnedInvalidFailurePreviewCap = false;
    return value;
  }
  if (!warnedInvalidFailurePreviewCap) {
    warnedInvalidFailurePreviewCap = true;
    console.warn(
      `[pi-subagents] ignoring out-of-contract failurePreviewMaxChars (${String(value)}); using the default ${DEFAULT_FAILURE_PREVIEW_MAX_CHARS} for this notification`,
    );
  }
  return DEFAULT_FAILURE_PREVIEW_MAX_CHARS;
}

/** Max turns for the AI-generation wizard run. Exported for the wizard tests,
 *  which tell the generator run apart from other spawns by this value. */
export const WIZARD_MAX_TURNS = 5;

/** Validate and return `failurePreviewMaxChars` — user-set input, untrusted until checked. */
function failurePreviewCap(settings: SubagentsSettings): number {
  const cap = settings.failurePreviewMaxChars;
  if (typeof cap !== "number" || !isValidFailurePreviewCap(cap)) {
    throw new Error("failurePreviewMaxChars must be a positive integer within the settings ceiling on failure status");
  }
  return cap;
}

/** Build the result body (below the `---` separator). Caps failure-mode bodies; success/aborted/steered uncapped. */
function buildResultPreview(record: AgentRecord, settings: SubagentsSettings): string {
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
 * @internal Format a background completion as a markdown report. The report is
 * both the parent model's context and the text pi renders in its default
 * custom-message box: terminal control sequences are stripped from every field
 * while markdown stays intact, and the body goes last (an unbalanced fence in
 * it cannot swallow the metadata above).
 *
 * `showCost` is the user's setting, passed in rather than read here so the
 * formatter stays a pure function of its arguments. It gates this report only:
 * a figure the orchestrator was not asked to track is one it may start reporting
 * unprompted, so the setting covers LLM context too, not just what a human sees.
 */
export function formatTaskNotification(record: AgentRecord, settings: SubagentsSettings, showCost = false): string {
  const durationMs = record.completedAt ? record.completedAt - record.startedAt : 0;
  const totalTokens = getLifetimeTotal(record.lifetimeUsage);
  const context = formatSessionContext(record.session ?? record.sessionSnapshot);

  const stats: string[] = [];
  const turnCount = record.turnCount ?? 0;
  if (Number.isFinite(turnCount) && turnCount > 0) {
    stats.push(formatTurns(turnCount, Number.isFinite(record.effectiveMaxTurns) ? record.effectiveMaxTurns : undefined));
  }
  if (Number.isFinite(record.toolUses) && record.toolUses > 0) stats.push(`${record.toolUses} tool use${record.toolUses === 1 ? "" : "s"}`);
  if (Number.isFinite(totalTokens) && totalTokens > 0) stats.push(formatTokens(totalTokens));
  // Omitted when there is no cost to show, so an unpriced model reports tokens
  // and no dollars rather than a `$0.00` that reads as measured-and-free.
  const cost = showCost ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
  if (cost) stats.push(cost);
  if (context !== null) stats.push(`ctx ${context}`);
  if (Number.isFinite(record.compactionCount) && record.compactionCount > 0) stats.push(`⇊${record.compactionCount}`);
  if (Number.isFinite(durationMs) && durationMs > 0) stats.push(formatMs(durationMs));

  const descriptionText = sanitizeHeaderText(String(record.description ?? ""));
  const description = headerPreview(descriptionText) || "(no description)";
  // getAgentConfig, not getConfig: getConfig falls back to general-purpose for an unregistered or disabled type, which would name the wrong agent.
  // A disabled type whose config is still present keeps its own name; only a type absent from the registry shows its record.type string.
  const rawType = typeof record.type === "string" ? record.type : "";
  const config = getAgentConfig(rawType);
  // general-purpose is named as the tool row names it (getConfig): its own display_name when enabled, else the built-in tier
  // ("Agent") that an implicit fallback with no enabled general-purpose actually runs.
  const ownName = rawType.toLowerCase() === IMPLICIT_FALLBACK
    ? sanitizeHeaderText(getDisplayName(rawType))
    : config ? sanitizeHeaderText(config.displayName ?? "") || sanitizeHeaderText(config.name) : "";
  const typeName = ownName || sanitizeHeaderText(rawType);
  const agentName = headerPreview(typeName) || "Agent";
  let header = `**${getStatusGlyph(String(record.status))} ${agentName} ${getStatusWord(record.status, record.limitReason, record.timeLimit)}: ${description}**`;
  const errorText = record.error && (record.status === "error" || record.status === "stopped" || record.status === "interrupted")
    ? sanitizeHeaderText(String(record.error))
    : "";
  const errorPreview = headerPreview(errorText);
  if (errorPreview) header += ` — ${errorPreview}`;
  header += getStatusNote(record);
  if (stats.length > 0) header += ` · ${stats.join(" · ")}`;

  const metadata = [`Agent: ${sanitizeHeaderText(String(record.id))}`];
  // Named only when pi wrote it: `record.sessionFile` is pi's planned path, and a run stopped before its first
  // message leaves no file behind — a dead path here is worse than none (#334).
  const sessionFile = record.sessionFile ? String(record.sessionFile) : "";
  if (sessionFile && existsSync(sessionFile)) metadata.push(`Session: ${sanitizeHeaderText(sessionFile)}`);
  const body = buildResultPreview(record, settings);
  // The header only previews the error. When a partial result replaces the error
  // in the body, carry the full sanitized error here so its tail is not lost.
  if (errorText.length > HEADER_PREVIEW_MAX_CHARS && record.result != null) {
    const cap = failurePreviewCap(settings); // same validated cap as the body
    const fullError = errorText.length > cap ? `${safeTruncate(errorText, cap)}\n…(truncated, see transcript)` : errorText;
    metadata.push(`Error: ${fullError}`);
  }

  return [header, "", metadata.join("\n"), "", "---", "", body].join("\n");
}

export default function (pi: ExtensionAPI) {
  // Read once, while the factory runs: only a child session's construction sets the context, and it ends before
  // this activation's later callbacks run.
  const isRoot = !inChildSessionContext();
  // Root only, and at factory time so it runs before pi's first `renderInitialMessages`: the probe
  // captures the live InteractiveMode and restores the original method on that first call. If it
  // never fires, the view stays unavailable and FleetView keeps opening the overlay.
  // The capture also flushes a restored profile's scope: the first session_start precedes the first render.
  if (isRoot) {
    captureInteractiveMode(InteractiveMode, () => {
      if (!mainProfile?.flushPendingScope()) currentCtx?.ui.notify("Agent profile: scoped_models could not be written to the main session in this pi version", "warning");
    });
  }
  let leakedChildContext = isRoot ? takeLeakedChildContextRead() : undefined;
  // Root only. Read directly rather than waiting for applyAndEmitLoaded below: this
  // decides the initial load, which happens hundreds of lines before settings are
  // applied. Recorded rather than kept in this activation: the nested registry
  // rebuilds agent files for a branch whose config root cannot see this project's
  // settings file (under worktree isolation, the copy), so the effective value has
  // to be readable from outside this closure. See `custom-agents.ts`. A child
  // session re-runs this factory in this process, and its disk read would overwrite
  // a live `/agents` toggle that never reached the file — the parent's decision is
  // the only honest source, so the root writes it and nothing else does.
  if (isRoot) setStrictAgentFiles(loadSettings(process.cwd()).strictAgentFiles === true);

  /** Reload agents from project/global custom agent dirs and merge with defaults (called on init and each Agent invocation). */
  const reloadCustomAgents = (strict = false) => {
    // `refuseRemovedKeys` tracks the setting, not this pass: strict is thrown
    // away after the startup retry, so a removed-key file refused there must be
    // refused by every later reload too, not just by the pass that reported it.
    const userAgents = loadCustomAgents(process.cwd(), strict, { refuseRemovedKeys: isStrictAgentFilesEnabled() });
    registerAgents(userAgents);
  };

  // Initial load — the only strict one. A bad edit mid-session must not kill the
  // session on the next unrelated spawn, so every later reload keeps warning.
  // Guarded: a throw here would otherwise cost every tool the package registered.
  if (!guardInitVoid("agent-files", () => reloadCustomAgents(isStrictAgentFilesEnabled()))) {
    guardInitVoid("agent-files", () => reloadCustomAgents(false));
  }

  // ---- Agent activity tracking ----
  const agentActivity = new Map<string, AgentActivity>();

  // ---- Subagent surfaces (`showCost` default on, `showModel` off; see SubagentsSettings) ----
  /** Show `~$X` next to token counts in the subagent surfaces. */
  let showCost = DEFAULT_SHOW_COST;
  function isShowCostEnabled(): boolean { return showCost; }
  function setShowCost(b: boolean): void {
    showCost = b;
    fleet.update();
  }
  /** Name the model and thinking level on FleetView's running rows. */
  let showModel = false;
  function isShowModelEnabled(): boolean { return showModel; }
  function setShowModel(b: boolean): void { showModel = b; fleet.update(); }
  /**
   * FleetView's extra navigation keys (subagents.json `fleetKeys`). Read live: the list and the
   * view ask for the resolved map on every keystroke and render, so an applied value needs no
   * re-registration. The file itself is read at load, like every other setting.
   */
  let fleetKeysConfig: FleetKeyConfig | undefined;
  function fleetKeys(): FleetKeys { return resolveFleetKeys(fleetKeysConfig); }
  function setFleetKeys(v: FleetKeyConfig | undefined): void { fleetKeysConfig = v; }

  // ---- Program Status Protocol (OSC 7501) ----
  /** Widget key for the zero-line capture point that hands us pi's terminal. */
  const PROGRAM_STATUS_WIDGET_KEY = "pi-subagents-program-status";
  let programStatusEnabled = true;
  function isProgramStatusEnabled(): boolean { return programStatusEnabled; }
  function setProgramStatus(b: boolean): void {
    programStatusEnabled = b;
    programStatus?.setEnabled(b);
  }
  /** The context the capture widget was registered on; the shutdown handler has no ctx of its own in tests. */
  let programStatusUi: ExtensionContext | undefined;
  // Handovers from an older activation that a reload left draining; their runs still count against maxConcurrent.
  let held: ReloadHandover[] = [];
  // Set once this activation's session shuts down: no adoption may land in its draining manager after that.
  let shutDown = false;
  // The root activation's cross-session endpoint (#306): one socket per session, unbound with it.
  let peerListener: PeerListener | undefined;
  // Hand-over events are adopted one at a time, in arrival order.
  let handoverQueue: Promise<void> = Promise.resolve();

  // ---- Cancellable pending notifications ----
  // Coalesces notifications: settles that land together go out as one message,
  // and a batch is parked while the main session is mid-turn (a long tool call
  // cannot be interrupted to read one), then released at the next main-session
  // message boundary (message_end / tool_execution_end). The hold also covers
  // the synchronous window in which a run that resumes its own record drops the
  // nudge its prior run left armed. Boundary delivery
  // uses the steering queue (deliverAs: "steer" in the send options), which
  // the agent loop drains right after such a boundary — before the parent's
  // next LLM call — so the notification lands at the next possible moment
  // instead of only when the whole turn ends. turn_end remains the fallback
  // release point (then delivered as a new turn, as before). Results that
  // settle within NUDGE_HOLD_MS of the open batch's first settle share one
  // message. Consumption (resultConsumed + cancelNudge) drops the record from
  // the batch at any point before it is sent; the send re-checks it.
  /** The open batch of top-level completions. A parked batch waits for the next main-session message boundary. */
  interface NudgeBatch {
    records: Map<string, AgentRecord>;
    /** Records recovered after a crash, with the decision that sets whether the batch takes a turn. */
    crash: Map<string, CrashRecoveryDecision>;
    /** Runs the quit stopped before their spawn entry: no record and no transcript, so the batch names them for a new Agent call. */
    unstarted?: { stops: ShutdownStop[]; decision: CrashRecoveryDecision };
    timer?: ReturnType<typeof setTimeout>;
    parked: boolean;
  }
  let nudgeBatch: NudgeBatch | undefined;
  /** Poll interval while the wizard waits for a queued generator to start. The
   *  wizard is interactive, so it re-checks the record until it leaves `queued`
   *  (or is stopped) instead of blocking on a promise that does not exist yet. */
  const WIZARD_QUEUE_POLL_MS = 100;
  let mainTurnActive = false;

  /** Queue a settled top-level record into the open batch. The window is fixed at the batch's first record, not trailing. */
  function scheduleNudge(record: AgentRecord, crash?: CrashRecoveryDecision) {
    const batch = openNudgeBatch();
    batch.records.set(record.id, record);
    if (crash) batch.crash.set(record.id, crash);
  }

  /** The open batch, opened (and its window armed) when there is none. */
  function openNudgeBatch(): NudgeBatch {
    if (!nudgeBatch) {
      nudgeBatch = { records: new Map(), crash: new Map(), parked: mainTurnActive };
      if (!mainTurnActive) armNudgeWindow(nudgeBatch);
    }
    return nudgeBatch;
  }

  function armNudgeWindow(batch: NudgeBatch) {
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      // A new turn may have started inside the window: park until its next message boundary.
      if (mainTurnActive) batch.parked = true;
      else emitNudgeBatch();
    }, NUDGE_HOLD_MS);
  }

  /** Drop a record from the open batch (a pull, or a run that resumed). An emptied batch sends nothing. */
  function cancelNudge(id: string) {
    const batch = nudgeBatch;
    const record = batch?.records.get(id);
    // A crash-recovered record consumed before its batch went out is settled here, or a later recovery reports it again.
    // A resume drops it without a settle: the subagent-resumed entry written at resume is the newer fact.
    if (record && batch?.crash.has(id) && record.resultConsumed) manager.ledgerSettle(record);
    batch?.crash.delete(id);
    if (!batch?.records.delete(id) || batch.records.size > 0 || batch.unstarted) return;
    clearTimeout(batch.timer);
    nudgeBatch = undefined;
  }

  /** Send the parked batch now (mid-turn release at a message boundary). */
  function releaseParkedNudges() {
    if (nudgeBatch?.parked) emitNudgeBatch();
  }

  // Turn-aware gating for the nudge scheduler (see comment above): park while
  // mid-turn, release at the next message boundary so the notification is
  // injected right after the parent's current tool call or response (the
  // steering queue is drained after every such boundary, before the parent's
  // next LLM call). turn_end is the fallback release point — re-scheduled
  // through the grace window so the send lands once the run has ended
  // (delivered as a new turn), or re-parks if the next iteration already
  // started; this also covers the error/abort path where the loop returns
  // without draining the steering queue again.
  pi.on("turn_start", () => { mainTurnActive = true; });
  pi.on("message_end", () => { releaseParkedNudges(); });

  /** One record as booking needs it: the id its note names, and the model spend with no account is filed under. */
  type SpendRecord = Pick<AgentRecord, "id" | "invocation">;

  /** Split a `<provider>/<model>` key at its first `/`: model ids may contain slashes, providers do not. */
  function splitAccount(key: string): { provider: string; model: string } {
    const slash = key.indexOf("/");
    return slash < 0 ? { provider: key, model: "" } : { provider: key.slice(0, slash), model: key.slice(slash + 1) };
  }

  /**
   * Books an agent's accumulated spend into the parent session as pi usage entries (#272).
   *
   * Subagents run in their own pi sessions, so none of what they spend is in the parent's totals. pi
   * counts a `usage` entry in the footer, `getSessionStats()` and the `/session` breakdown by
   * `provider/model`, so one entry per account is the whole channel — and the entries themselves are
   * what recovery reads back as already booked. Reads accumulate per agent and are written at most
   * once a minute, plus once at its settle (#335): appending per read made a busy session's file
   * mostly usage entries, and pi loads and parses every one of them on resume. The footer may lag a
   * running child by up to a minute; a settled child's spend is exact. A crash between bookings loses
   * nothing: recovery books the difference between the child's file and the entries already written.
   *
   * A child's spend with no account — a compaction or branch summary's usage — and any residual its
   * breakdown cannot account for are filed under the model the run is on, with an `unattributed`
   * note so recovery keys them back to the unknown bucket instead of the model they were filed under.
   * With no model yet, they go under `subagents`/`unattributed`.
   *
   * A failed append is logged and dropped: pi throws on a stale runtime, which is the reload window
   * the hand-over relay covers. The cost of a miss is one under-report, never a double count.
   */
  function bookSpend(record: SpendRecord, delta: LifetimeUsage): void {
    // Root only, as the drain was: child-side entries would land in the intermediate child's file and
    // raise its own total, which the root books again from that same total (double count).
    if (!rootActivation) return;
    const shares = delta.byModel ?? {};
    const append = (provider: string, model: string, usage: LifetimeUsage, note: string) => {
      const reported = toReportedUsage(usage);
      if (!reported) return;
      try {
        pi.appendUsage({ kind: SUBAGENT_USAGE_KIND, provider, model, usage: reported, note });
      } catch (err) {
        console.warn(`[pi-subagents] could not book subagent spend for ${note}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    // The residual is what the breakdown cannot account for: a stats read a message ahead of the file
    // walk, or a delta whose breakdown excessUsage dropped. Everything attributed is booked per account.
    const attributed: LifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };
    for (const share of Object.values(shares)) addUsage(attributed, share);
    for (const [account, share] of Object.entries(shares)) {
      if (account === UNATTRIBUTED_USAGE_KEY) continue;
      const { provider, model } = splitAccount(account);
      append(provider, model, share, record.id);
    }
    const unattributed: LifetimeUsage = { ...(shares[UNATTRIBUTED_USAGE_KEY] ?? { input: 0, output: 0, cacheWrite: 0 }) };
    addUsage(unattributed, excessUsage(delta, attributed));
    const account = record.invocation?.modelId ? splitAccount(record.invocation.modelId) : { provider: "subagents", model: UNATTRIBUTED_USAGE_KEY };
    append(account.provider, account.model, unattributed, `${record.id} ${UNATTRIBUTED_NOTE}`);
  }

  /** How long one agent's reads accumulate before they are booked together (#335). */
  const SPEND_BOOK_INTERVAL_MS = 60_000;

  /**
   * Spend read since each agent's last booking, with the timer that books it (#335). Coalescing changes
   * only how fresh the footer is: recovery books the difference between a child's file and the entries
   * this session already wrote, so a crash between bookings cannot double-count or lose the gap.
   */
  const pendingSpend = new Map<string, { record: SpendRecord; delta: LifetimeUsage; timer: ReturnType<typeof setTimeout> }>();

  /** Books one agent's pending spend now: its interval, its settle, its removal, the shutdown or a hand-over. */
  function flushSpend(id: string): void {
    const pending = pendingSpend.get(id);
    if (!pending) return;
    pendingSpend.delete(id);
    clearTimeout(pending.timer);
    bookSpend(pending.record, pending.delta);
  }

  /** Books every agent's pending spend: a shutdown or hand-over has no later read to wait for. */
  function flushPendingSpend(): void {
    for (const id of [...pendingSpend.keys()]) flushSpend(id);
  }

  /**
   * Merge one read into an agent's pending spend, keeping the accounts it can name. Unlike `addUsage`,
   * a read without a breakdown does not erase the accounts an earlier read named: what the totals cannot
   * account for is the residual `bookSpend` files as unattributed.
   */
  function mergeSpend(into: LifetimeUsage, delta: LifetimeUsage): void {
    into.input += delta.input;
    into.output += delta.output;
    into.cacheWrite += delta.cacheWrite;
    into.cacheRead = (into.cacheRead ?? 0) + (delta.cacheRead ?? 0);
    into.cost = (into.cost ?? 0) + (delta.cost ?? 0);
    if (!delta.byModel) return;
    const byModel = into.byModel ?? {};
    into.byModel = byModel;
    for (const [account, share] of Object.entries(delta.byModel)) {
      const total = byModel[account] ?? { input: 0, output: 0, cacheWrite: 0 };
      byModel[account] = total;
      addUsage(total, share);
    }
  }

  /** Accumulates a read's growth for its agent, to be booked at most once a minute (#335). */
  function queueSpend(record: SpendRecord, delta: LifetimeUsage): void {
    // Root only, for the same reason bookSpend is: a child-side entry would be booked again from the
    // intermediate child's own total.
    if (!rootActivation) return;
    const pending = pendingSpend.get(record.id);
    if (pending) {
      mergeSpend(pending.delta, delta);
      return;
    }
    const entry = {
      record,
      delta: { input: 0, output: 0, cacheWrite: 0 },
      timer: setTimeout(() => flushSpend(record.id), SPEND_BOOK_INTERVAL_MS),
    };
    // A pending booking must not hold the process open; the shutdown flush is what books it then.
    entry.timer.unref();
    mergeSpend(entry.delta, delta);
    pendingSpend.set(record.id, entry);
  }

  pi.on("tool_execution_end", () => { releaseParkedNudges(); });
  pi.on("turn_end", () => {
    mainTurnActive = false;
    if (nudgeBatch?.parked) {
      nudgeBatch.parked = false;
      armNudgeWindow(nudgeBatch);
    }
  });

  // ---- Completion notification ----
  /**
   * One notice for the recovered records of a batch: their ids by cause (a crash, a quit that stopped them, a pause,
   * or work whose parent is gone), the resume each one allows, then each note the policy gave. A first interruption is
   * resumed by the main agent at once; a crash loop waits for the user, and its note says so.
   *
   * `audience` decides which resume a named record can actually take: "main" is the root batch, where a nested child
   * is reachable only through its parent — a nested spawn writes its ledger into the parent's session file (#333), so
   * this release recovers no nested child here, and one an older file still names can only be reported. "parent" is
   * the single record delivered to its own parent, the one session that can reach it.
   *
   * A paused child is not a crash victim (#298): its parent's end paused it, and a pause writes no settle entry, so
   * the ledger carries the cause. When the parent is recovered in the same batch its own resume names the children;
   * otherwise this notice names them and offers no resume — a parent whose work is over is never woken for them.
   *
   * A record whose transcript is gone keeps its cause but is offered no resume, which could only fail: it is named with
   * the session file a resume would have opened, so a deleted file reads as the error it is.
   */
  function formatInterruptedNotice(records: AgentRecord[], crash: Map<string, CrashRecoveryDecision>, audience: "main" | "parent" = "main"): string {
    const named = (group: AgentRecord[]) => group.map((record) => `${record.id} (${sanitizeHeaderText(record.description)})`).join(", ");
    const headline = (group: AgentRecord[], cause: string) => (group.length === 0 ? [] : [`${group.length} ${group.length === 1 ? "subagent was" : "subagents were"} ${cause}: ${named(group)}`]);
    const gone = records.filter((record) => !manager.reopenable(record));
    const paused = records.filter((record) => record.endedBy === "pause");
    const interrupted = records.filter((record) => record.endedBy !== "pause");
    const lines = [
      ...headline(interrupted.filter((record) => !record.stoppedAtShutdown), "interrupted by a crash"),
      ...headline(interrupted.filter((record) => record.stoppedAtShutdown), "stopped when pi shut down"),
    ];
    /** The records this notice resumes: only a record whose resume can actually be taken. */
    const resumable: string[] = [];
    /** Nested records this notice can only report: nothing here can reach them, and the user decides. */
    const lost: AgentRecord[] = [];
    // A nested child whose parent is a live record is reached by that parent's resume, never by a SendMessage of its
    // own, which the tool refuses.
    const reachable = (record: AgentRecord) => record.parentAgentId !== undefined && manager.getRecord(record.parentAgentId) !== undefined;
    // A paused child defers to the parent's resume only when this notice announces that parent too: its prompt is what
    // carries the paused-children note. A parent that is back only to own the file its children's ledger is in (#333)
    // is resumed by nobody here, so its children are named below with the end it left.
    const announced = (record: AgentRecord) => record.parentAgentId !== undefined && records.some((named) => named.id === record.parentAgentId);
    for (const record of interrupted) {
      if (gone.includes(record) || !crash.get(record.id)?.triggerTurn) continue;
      if (audience === "parent" || record.parentAgentId === undefined) resumable.push(record.id);
      else if (!reachable(record)) lost.push(record);
    }
    // The children one parent's end paused, by parent: the end is one event, so it is named once (#298 case 2).
    const pausedByParent = new Map<string, { endedAt?: number; description?: string; records: AgentRecord[] }>();
    for (const record of paused) {
      if (audience === "parent") {
        if (!gone.includes(record)) resumable.push(record.id);
        continue;
      }
      const parentId = record.parentAgentId;
      // Case 1: this notice resumes the parent, whose prompt carries the paused-children note.
      if (announced(record)) continue;
      const end = record.pausedBy;
      if (parentId !== undefined && end) {
        const group = pausedByParent.get(parentId) ?? { endedAt: end.endedAt, description: end.description, records: [] };
        group.records.push(record);
        pausedByParent.set(parentId, group);
        continue;
      }
      // Case 3: paused, but its parent left no record of its end, or no parent at all.
      if (!gone.includes(record)) lost.push(record);
    }
    for (const [parentId, group] of pausedByParent) {
      const one = group.records.length === 1;
      const parent = `${parentId}${group.description ? ` (${sanitizeHeaderText(group.description)})` : ""}`;
      const finished = group.endedAt === undefined ? "" : `, which finished at ${new Date(group.endedAt).toISOString()}`;
      lines.push(`${group.records.length} nested ${one ? "child was" : "children were"} paused when ${parent} ended${finished}: ${named(group.records)}.`);
      // Its work is over: resuming it is the user's call, never this notice's. A child whose transcript is gone keeps
      // the end that paused it, but no resume of the parent can continue it.
      if (group.records.some((record) => !gone.includes(record))) lines.push(`Resume ${parentId} only if ${one ? "its" : "their"} work is still needed.`);
    }
    if (lost.length > 0) {
      const one = lost.length === 1;
      lines.push(`${lost.length} nested ${one ? "child is" : "children are"} unreachable: ${named(lost)}. Only ${one ? "its owner" : "their owners"} can resume ${one ? "it" : "them"}, and ${one ? "its owner is" : "their owners are"} gone, so that work is lost; whether to redo it is the user's call.`);
    }
    if (gone.length > 0) {
      const one = gone.length === 1;
      const where = gone.map((record) => `${record.id} (${sanitizeHeaderText(record.description)})${record.sessionFile ? ` at ${record.sessionFile}` : ""}`).join(", ");
      lines.push(`${gone.length} ${one ? "subagent" : "subagents"} cannot be resumed, because ${one ? "its session file is" : "their session files are"} missing or unreadable: ${where}. Nothing can continue ${one ? "it" : "them"}; whether to redo ${one ? "its" : "their"} work is the user's call.`);
    }
    if (resumable.length > 0) {
      const calls = resumable.map((id) => `SendMessage({ to: "${id}", message: "continue" })`).join(", ");
      lines.push(`Resume ${resumable.join(", ")} now: ${calls} without asking the user; each resumes from its transcript with a note on what interrupted it. Do not start a new Agent for them.`);
    }
    // Only a resume this session can take is offered: a nested child's resume belongs to its owner.
    if (records.some((record) => !gone.includes(record) && (audience === "parent" || record.parentAgentId === undefined))) {
      lines.push("SendMessage to any of them with a real instruction resumes it from its transcript first, and its answer says so.");
    }
    for (const record of records) {
      const note = crash.get(record.id)?.note;
      // The policy's note counts crashes; a pause is not one, and a shutdown stop is held by a policy that resumes nothing.
      if (!note || record.endedBy === "pause" || gone.includes(record)) continue;
      lines.push(`${record.id}: ${record.stoppedAtShutdown ? "ask the user before resuming" : note}`);
    }
    return lines.join("\n");
  }

  /**
   * A settled record's completion notification: the paused-children pointer first, then the report. It is the only
   * channel for the pointer: `ListAgents` is a snapshot, and a snapshot carries no end-notification section.
   */
  function settledNotification(record: AgentRecord): string {
    return [
      manager.pausedChildrenNotice(record.id),
      formatTaskNotification(record, { failurePreviewMaxChars: effectiveFailurePreviewCap(failurePreviewMaxChars) }, showCost),
    ].filter(Boolean).join("\n\n");
  }

  /**
   * The dim notice an older release's stored marker draws: the runs a shutdown stopped that cannot be resumed. This
   * release writes no such notice; it names a run stopped before its spawn entry in its nudge batch instead.
   */
  function formatShutdownNotice(stops: readonly ShutdownStop[]): string {
    const one = stops.length === 1;
    const names = stops.map((stop) => `${stop.id}${stop.description ? ` (${sanitizeHeaderText(stop.description)})` : ""}`).join(", ");
    return [
      `${stops.length} ${one ? "subagent was" : "subagents were"} stopped when pi shut down: ${names}`,
      `${one ? "It is" : "They are"} not running. SendMessage will not reach ${one ? "it" : "them"}: nothing will be delivered. Start a new Agent if that work is still needed.`,
    ].join("\n");
  }

  /** The stops a shutdown-notice entry names: `stops` when this release wrote it, else the bare `ids` of an older one. */
  function noticeStops(data: unknown): ShutdownStop[] {
    if (typeof data !== "object" || data === null) return [];
    const { ids, stops } = data as { v?: unknown; ids?: unknown; stops?: unknown };
    // The gate ledger's own reader applies, shared rather than copied: a marker from a later version names no
    // stop, so it must paint none either.
    if (isNewerLedgerEntry(data)) return [];
    // A marker this release wrote after a visible notification: that message already draws the notice.
    if ((data as { visible?: unknown }).visible === true) return [];
    const named = Array.isArray(stops)
      ? stops.flatMap((stop) => {
          if (stop === null || typeof stop !== "object") return [];
          const { id, description } = stop as { id?: unknown; description?: unknown };
          return typeof id === "string" ? [{ id, ...(typeof description === "string" ? { description } : {}) }] : [];
        })
      : [];
    // An entry that names no stop in `stops` is an older one, or a damaged one: its `ids` still say who stopped.
    if (named.length > 0) return named;
    return (Array.isArray(ids) ? ids : []).filter((id): id is string => typeof id === "string").map((id) => ({ id }));
  }

  /**
   * The section for runs the quit stopped before they wrote a spawn entry: queued, or still creating their session
   * file. None has a transcript, and the ledger kept no prompt: the main agent starts each again from the Agent call
   * in its own context, unless the policy holds it for the user.
   */
  function formatUnstartedNotice({ stops, decision }: NonNullable<NudgeBatch["unstarted"]>): string {
    const one = stops.length === 1;
    const names = stops.map((stop) => {
      const about = [stop.type, stop.description].filter((part): part is string => !!part).map(sanitizeHeaderText).join(": ");
      return about ? `${stop.id} (${about})` : stop.id;
    }).join(", ");
    const again = `with a new Agent call of the same subagent_type and prompt`;
    return [
      `${stops.length} ${one ? "subagent was" : "subagents were"} stopped when pi shut down, before ${one ? "its transcript was" : "their transcripts were"} saved: ${names}`,
      `${one ? "It has" : "They have"} no transcript, so SendMessage cannot resume ${one ? "it" : "them"}.`,
      decision.triggerTurn
        ? `If the work is still needed, start ${one ? "it" : "each"} again now ${again}, without asking the user.`
        : `Ask the user before starting ${one ? "it" : "them"} again ${again}.`,
    ].join("\n");
  }

  /**
   * Send the open batch as one message. Records are re-checked at send time: a pull has already dropped them, the
   * pointer to a settled parent's paused children excepted — it is no part of the result the pull returned.
   */
  function emitNudgeBatch() {
    const batch = nudgeBatch;
    nudgeBatch = undefined;
    if (!batch) return;
    clearTimeout(batch.timer);
    const records = [...batch.records.values()].filter((record) => !record.resultConsumed || manager.pausedChildrenNotice(record.id) !== "");
    const { unstarted } = batch;
    if (records.length === 0 && !unstarted) return;
    // A crash-recovered record carries its own notice, and so do the runs with no transcript. The batch takes a turn
    // if it carries a normal completion, or if every recovered record and the runs with no transcript allow one.
    const interrupted = records.filter((record) => batch.crash.has(record.id));
    const completed = records.filter((record) => !batch.crash.has(record.id));
    // Only a record this notice can actually resume votes on the batch's turn: a top-level run, or a nested child
    // whose parent this notice names (that parent's resume reports it). A pause, or a child whose parent is not here,
    // is reported without a turn of its own, and must not switch the turn off for a run that can be resumed (#298). So
    // is a run whose transcript is gone: there is nothing to resume it from.
    const actionable = (record: AgentRecord) => record.endedBy !== "pause" && manager.reopenable(record) && (record.parentAgentId === undefined || records.some((named) => named.id === record.parentAgentId));
    const voting = interrupted.filter(actionable);
    // With no record to vote, the runs with no transcript decide alone: a reported pause or a run nothing can resume
    // must not switch off the turn their restart asks for, nor take one of its own.
    const resumes = voting.length > 0 ? voting.every((record) => batch.crash.get(record.id)?.triggerTurn) : unstarted !== undefined || interrupted.length === 0;
    const triggerTurn = completed.length > 0 || (resumes && (unstarted?.decision.triggerTurn ?? true));
    const sections = [
      ...(interrupted.length > 0 ? [formatInterruptedNotice(interrupted, batch.crash)] : []),
      ...(unstarted ? [formatUnstartedNotice(unstarted)] : []),
      // A pulled record contributes its pointer alone: the report is already in the parent's context, the section is not.
      ...completed.map((record) => (record.resultConsumed ? manager.pausedChildrenNotice(record.id) : settledNotification(record))),
    ];

    try {
      // A held batch takes no turn but must still be drawn and saved: with no `deliverAs`, pi appends it to the
      // session at once when idle, or at the end of the current turn. `nextTurn` would keep it in memory until a
      // user message, and a quit before one would lose it while the settles and the marker below say it went out.
      pi.sendMessage({
        customType: "subagent-notification",
        content: sections.join("\n\n"),
        display: true,
      }, triggerTurn ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false });
    } catch (err) {
      // Nudge release paths swallow throws; surface the drop with the agent ids.
      console.warn(`[pi-subagents] failed to send completion notification for ${records.map((record) => record.id).join(", ")}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Delivered even when the send threw: a retry could duplicate the notification, and the
      // pi-subagents background-work provider must not list the records forever. A nested child whose parent is a
      // live record is the exception: only that parent can take its report, and it is handed over when the parent's
      // session reopens (#298). Marking it delivered here would hide the pending report from the background-work
      // listing and let an eviction take the record before its parent reads it. The settle entry is written for every
      // record, as before: it is the delivery marker this session's own ledger is replayed by.
      const deferred = (record: AgentRecord) => record.parentAgentId !== undefined && manager.getRecord(record.parentAgentId) !== undefined;
      for (const record of records) {
        if (deferred(record)) continue;
        record.resultDelivered = true;
      }
      // A pause keeps its entry open: the run has not ended, its parent's file is the only place that state lives,
      // and a settle here would close it while the row still reads paused (#333). A pause whose transcript is gone is
      // one nothing can continue: it ends here, as #341 ends one at its parent's end, or every start reports it again.
      for (const record of interrupted) {
        if (record.endedBy !== "pause") manager.ledgerSettle(record);
        else if (!manager.reopenable(record)) manager.endPause(record);
      }
      // The exactly-once record for the runs with no transcript: `shutdownStops` skips the ids this marker names.
      // `visible` tells the entry renderer this message already drew the notice; an idle pi appended it during the
      // send, before this entry. A nested stop is marked by the resume that names it, in the file that recorded it.
      if (unstarted) pi.appendEntry(SHUTDOWN_NOTICE_ENTRY, { v: LEDGER_VERSION, ids: unstarted.stops.map((stop) => stop.id), visible: true });
    }
  }

  function sendIndividualNudge(record: AgentRecord) {
    agentActivity.delete(record.id);
    fleet.onAgentFinished(record.id);
    scheduleNudge(record);
  }

  /** Helper: build event data for lifecycle events from an AgentRecord. */
  function buildEventData(record: AgentRecord) {
    const durationMs = record.completedAt ? record.completedAt - record.startedAt : Date.now() - record.startedAt;
    // All three fields come from pi's session totals plus descendant folds,
    // so they survive compaction together — input + output ≤ total always.
    // Tokens are omitted when no usage was recorded (e.g. the agent errored
    // before its session recorded any spend), preserving the payload shape.
    const u = record.lifetimeUsage;
    const total = getLifetimeTotal(u);
    const tokens = total > 0
      ? { input: u.input, output: u.output, total }
      : undefined;
    // The whole run's spend as a pi `Usage` — pi's convention for handing spend
    // to a consumer, so `usage.cost.total` and `usage.cacheRead` are where a
    // listener already expects them and anything pi adds to `Usage` arrives
    // without a change here. Omitted when nothing was spent, so "spent nothing"
    // and "never ran" stay distinguishable. Ungated by either setting: those
    // govern what a human is shown and what the parent session counts, not what
    // a subscriber asked for.
    //
    // `tokens` above is the other convention, kept as it shipped: a flat view
    // model like pi's own `SessionStats`, carrying the DISPLAY total, which
    // excludes cacheRead (#38). The two answer different questions and neither
    // derives from the other.
    const usage = toReportedUsage(u);
    return {
      id: record.id,
      type: record.type,
      description: record.description,
      result: record.result,
      error: record.error,
      status: record.status,
      toolUses: record.toolUses,
      durationMs,
      tokens,
      usage,
    };
  }

  // Background completion: send one notification per agent
  const manager = new AgentManager((record) => {
    // The settle flush (#335): the manager read the run's own tail just before this callback, so what
    // is pending now completes the run's spend, and a settled child's booking equals its session total.
    flushSpend(record.id);
    // A settle replays a shown transcript once; the live repaints come from the child's own bus, which the
    // view taps on the session it shows. Every record reaches this callback, nested ones included; the
    // lifecycle events this callback emits are top-level only.
    nativeView?.onRecordEvent(record.id);
    // A settled record keeps a snapshot, not the live session: drop the activity
    // handle too, so the child session is unreachable once its teardown ran.
    const activity = agentActivity.get(record.id);
    if (activity) activity.session = undefined;
    // The row a settle creates (done, error, or clear) without waiting for the reporter's next tick.
    programStatus?.sync();
    // Nested children report only to their owning parent: the result is a wake on that parent's session. The
    // main session's lifecycle, transcript, notification, and UI channels stay untouched.
    if (record.parentAgentId) {
      const text = record.status === "interrupted"
        ? formatInterruptedNotice([record], new Map([[record.id, crashRecoveryDecision(record.crashCount ?? 1, readPolicy(record.cwd ?? process.cwd()))]]), "parent")
        : settledNotification(record);
      manager.deliverNested(record, text);
      return;
    }
    // Emit lifecycle event based on terminal status
    const isError = record.status === "error" || record.status === "stopped" || record.status === "interrupted" || record.status === "aborted";
    const eventData = buildEventData(record);
    if (isError) {
      pi.events.emit("subagents:failed", eventData);
    } else {
      pi.events.emit("subagents:completed", eventData);
    }

    // Skip the notification when an RPC caller already showed the model this result.
    if (record.resultConsumed) {
      agentActivity.delete(record.id);
      fleet.onAgentFinished(record.id);
      return;
    }

    sendIndividualNudge(record);
  }, undefined, (record) => {
    if (record.parentAgentId) {
      // Nothing else paints a nested resume: the started event below is top-level only, and `deliver` never
      // reports one. This paint is what attaches the view's tap on the reopened session, so the resumed turn
      // shows as it lands.
      nativeView?.onRecordEvent(record.id);
      return;
    }
    // Emit started event when agent transitions to running (including from queue)
    pi.events.emit("subagents:started", {
      id: record.id,
      type: record.type,
      description: record.description,
    });
    // A run that starts drops the nudge its prior run left armed. Here, after the emit: a throwing
    // listener refuses the resume and must keep that nudge.
    cancelNudge(record.id);
    // A resumed run starts from a session that already exists: mark its row running.
    if (record.session) {
      fleet.ensureTimer();
      fleet.update();
      programStatus?.sync();
    }
  }, (record, info) => {
    if (record.parentAgentId) return;
    // Emit compacted event when agent's session compacts (preserves count on record).
    pi.events.emit("subagents:compacted", {
      id: record.id,
      type: record.type,
      description: record.description,
      reason: info.reason,
      tokensBefore: info.tokensBefore,
      compactionCount: record.compactionCount,
    });
  }, (record, delta, source) => {
    // Every agent's growth of its own session totals — nested included, exactly once — booked into
    // the parent session (#272), accumulated per agent and written at most once a minute (#335). A
    // seed read (a first bind, nothing before it was watched) books nothing: its history was never
    // seen, and recovery seeds it rather than bills it.
    if (source === "growth") queueSpend(record, delta);

    // The same delta, live, for anyone keeping their own ledger — a footer that breaks spend down by
    // agent type and thinking level, say. This is the one place every agent's spend passes through,
    // which is why it is emitted here and not from the lifecycle events: those fire for top-level
    // agents only, once, at the end, so a nested child would never be counted and a running agent
    // would read as free until it stopped. Independent of what the parent session's totals count:
    // this event is what a listener asked for, not what pi's footer shows.
    //
    // What a reading reports: everything pi counted in the subagent's session since the previous
    // reading — an assistant message, a tool result's usage, a compaction summary, a cache warm. This
    // event stays per reading while the booking is the merged window (#335): a ledger summing the
    // events and the entries agrees on the total, but the two no longer pair one event to one entry.
    //
    // `model` and `thinking` are the record's current invocation, read per reading rather than
    // captured at spawn: the record is authoritative only once the session exists and pi has clamped
    // the level to the model (see `onSessionCreated` in agent-manager.ts). That is why `model` is
    // kept but is NOT the billing account: an account rotation mid-run leaves it naming where the
    // agent started (pi-fallback-provider never writes back through adoptSessionModel), and a delta
    // can span two accounts anyway. `byModel` is the accounting source of truth; `model` stays for
    // listeners that group by the agent's model.
    const reported = toReportedUsage(delta);
    if (!reported) return;
    const byModel = toReportedByModel(delta.byModel);
    // A key whose value is unknown is omitted, never `undefined`: `model` and
    // `thinking` until the session has reported them, `parentAgentId` on a
    // top-level agent, `byModel` on a delta no entry accounted for (a baseline
    // from a release that predates #247).
    const invocation = record.invocation;
    pi.events.emit("subagents:usage", {
      id: record.id,
      type: record.type,
      description: record.description,
      ...(invocation?.modelId !== undefined ? { model: invocation.modelId } : {}),
      ...(invocation?.thinking !== undefined ? { thinking: invocation.thinking } : {}),
      // The level the spawn asked for, or what a view switch ended at — a ledger
      // shows `low (asked minimal)` only when pi clamped a spawn request. The
      // resume itself restores the session's own level (#264).
      ...(invocation?.requestedThinking !== undefined ? { requestedThinking: invocation.requestedThinking } : {}),
      depth: record.depth ?? 1,
      ...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
      ...(byModel ? { byModel } : {}),
      usage: reported,
    });
  }, (record, message) => {
    if (record.parentAgentId) return;
    pi.events.emit("subagents:steered", { id: record.id, message });
  });

  manager.resolveSettings = recoveredSettings;
  // A removal is the last moment a pending remainder can be booked: the record's session file goes with it (#335).
  manager.onRemove = (record) => flushSpend(record.id);
  // The warning sink every child owns, live or reopened: pi's "Could not restore model …" from a reopen
  // (#264) and a fork's pre-flight warning at spawn (#267), shown as pi shows its own on main — a TUI
  // warning whether or not the child's view is open.
  manager.onModelFallback = (record, message) => {
    // The display copy is one line: the message embeds provider/model ids read from the session
    // file. The SendMessage result stays raw, as the model-facing copy.
    currentCtx?.ui?.notify(`Agent ${record.id}: ${toSingleLine(message)}`, "warning");
  };
  // A resumed child is rebuilt outside any spawn's context: read the live root theme instead of
  // letting its extensions see the fallback one.
  manager.uiTheme = () => currentCtx?.ui?.theme;
  // The cap's diagnostic lines, on only with PI_SUBAGENTS_DEBUG set (#112 item 4). Assigned unconditionally: the gate
  // is checked here, so the emit sites build the payload either way and this sink drops it when the variable is off.
  manager.onCapEvent = (event) => {
    if (capDebugEnabled()) pi.events.emit("subagents:debug", event);
  };

  // ---- Native transcript view (root only) ----
  // The capture probe runs at factory time; the view is inert until the probe fires.
  const nativeView = isRoot
    ? new NativeTranscriptView({
        manager,
        getContext: () => currentCtx as unknown as NativeViewContext | undefined,
        getMode: capturedInteractiveMode,
        // The list points its cursor at the transcript on screen: a failed open (and pi's own
        // teardown on reload) closes the view behind its back, so put the cursor back on `main`.
        onClosed: () => fleet.returnToMain(),
        // The same getter the list takes, so the notices name the configured keys live.
        fleetKeys,
        profiles: {
          types: getAvailableTypes,
          config: getAgentConfig,
          registry: () => currentCtx?.modelRegistry,
        },
      })
    : undefined;

  // ---- Agent profile (root only, #265) ----
  // The main session run as an agent config. Every getter reads live: `ctx.model` and
  // `ctx.scopedModels` are pi's lazy getters, and the session object is re-read per call because
  // /new, /resume and /fork replace it under the captured InteractiveMode.
  const mainProfile = isRoot
    ? new MainProfile({
        mode: () => currentCtx?.mode ?? "print",
        registry: () => currentCtx?.modelRegistry ?? { find: () => undefined, getAll: () => [] },
        model: () => currentCtx?.model,
        thinking: () => pi.getThinkingLevel(),
        scope: () => currentCtx?.scopedModels ?? [],
        session: () => capturedInteractiveMode()?.session,
        config: getAgentConfig,
        setModel: (model) => pi.setModel(model),
        setThinkingLevel: (level) => pi.setThinkingLevel(level),
        appendEntry: (customType, data) => pi.appendEntry(customType, data),
        settings: () => pi.getSettings(),
      })
    : undefined;
  if (nativeView) {
    // The events that name a record. They fire per run, never per token; the per-entry repaints come from the
    // child's own bus, which the view taps directly (native-view.ts's `onSessionEvent`).
    for (const event of ["subagents:started", "subagents:steered", "subagents:compacted", "subagents:completed", "subagents:failed"]) {
      pi.events.on(event, (raw: unknown) => {
        if (typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string") nativeView.onRecordEvent(raw.id);
      });
    }
  }

  // ---- Program Status Protocol (OSC 7501) ----
  // One child record per subagent in the terminal's own status UI. Root only: a child session loads
  // this extension too, and a second reporter would duplicate every write and every SIGCONT re-send.
  // Constructed here, after the manager every pass reads.
  const programStatus = isRoot ? new ProgramStatusReporter({ records: () => manager.listAgents() }) : undefined;

  // Expose manager via Symbol.for() global registry for cross-package access.
  // Standard Node.js pattern for cross-package singletons (used by OpenTelemetry, etc.).
  //
  // The entry travels with the impl route (impl-route.ts): the root activation publishes both, and an activation
  // whose session turns out to be a child's gives both back at its start. Child activations publish neither.
  // Every caller-supplied spawn that reaches the manager from outside the Agent
  // tool goes through here, so `fallbackSubagent` gates cross-extension callers
  // too (#183). The RPC layer already throws for an unresolvable model rather
  // than falling back silently; a bad agent type should not be quieter. Throws
  // become error envelopes at the RPC boundary. Reload first so an agent file
  // added mid-session is spawnable here too, not only through the Agent tool.
  //
  // Cross-package callers may supply arbitrary options. Nested ownership and
  // config-root metadata are internal capabilities issued only by the scoped
  // nested tools — a forged `parentAgentId` would hide a top-level agent from
  // every surface, and `rootSessionId` names the branch's root run, so a
  // forged value would make a record claim a tree it is not part of.
  /** What `prepareTopLevel` hands to a spawner: the canonical type, the sanitized options, an unauthed pin if any, and the warning a pin's resolution carried. */
  interface PreparedTopLevel {
    type: SubagentType;
    options: SpawnOptions;
    /**
     * A pin whose provider has no auth in the cached snapshot: the model is left off the options.
     * The synchronous `spawnTopLevel` lets `resolveChildSettings` refuse at run start (pi's own
     * moment, before any session exists); `spawnTopLevelChecked` asks `checkAuth` first.
     */
    unauthed?: { provider: string; pin: string; model: Model<any>; thinkingLevel?: ThinkingLevel };
    /**
     * pi's warning for a pin it resolved as a custom id. The Agent tool notifies it;
     * `spawnTopLevelChecked` hands it to the RPC reply, whose caller has no UI.
     */
    pinWarning?: string;
  }

  // Everything a caller-supplied top-level spawn shares: reload, dispatch, the option
  // stripping, and the agent file's model pin resolved the way every other path resolves it.
  // A pin pi refuses throws here, synchronously, so the Symbol.for registry and the reload
  // hand-over (whose catch adopts a failed record) both report it without a record.
  const prepareTopLevel = (ctxRef: ExtensionContext, type: SubagentType, options: SpawnOptions): PreparedTopLevel => {
    reloadCustomAgents();
    const dispatch = resolveSpawnType(type);
    if (!dispatch.ok) throw new Error(dispatch.message);
    const safeOptions: SpawnOptions = { ...options };
    delete safeOptions.parentAgentId;
    delete safeOptions.depth;
    delete safeOptions.maxSubagentDepth;
    delete safeOptions.configCwd;
    delete safeOptions.rootSessionId;
    let unauthed: PreparedTopLevel["unauthed"];
    let pinWarning: string | undefined;
    const pin = safeOptions.model === undefined ? getAgentConfig(dispatch.type)?.model : undefined;
    if (pin !== undefined) {
      // The caller's explicit level (or the agent's `thinking:`) beats the pin's `:suffix`.
      const resolved = resolveModelPin(ctxRef.modelRegistry, pin, safeOptions.thinkingLevel ?? getAgentConfig(dispatch.type)?.thinking);
      if ("error" in resolved) throw new Error(resolved.error);
      pinWarning = resolved.warning;
      if (resolved.hasAuth) {
        safeOptions.model = resolved.model;
        safeOptions.thinkingLevel = resolved.thinkingLevel;
      } else {
        unauthed = { provider: resolved.model.provider, pin, model: resolved.model, thinkingLevel: resolved.thinkingLevel };
      }
    }
    return { type: dispatch.type, options: safeOptions, unauthed, pinWarning };
  };
  // Synchronous, and it stays that way: the cross-package Symbol.for registry's contract is
  // `string`. A snapshot miss spawns with no model, so `resolveChildSettings` refuses the run
  // at start with the same text `spawnTopLevelChecked` would have thrown before the record.
  const spawnTopLevel = (piRef: ExtensionAPI, ctxRef: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string => {
    const prepared = prepareTopLevel(ctxRef, type, options);
    return manager.spawn(piRef, ctxRef, prepared.type, prompt, prepared.options);
  };
  /**
   * The RPC facade's spawner: the same preparation, then pi's full first-prompt auth
   * predicate for an unauthed pin, then — because an await may have straddled a reload or a
   * shutdown — a liveness check immediately before `manager.spawn`. Returns the id and the
   * pin's custom-id warning, which the caller over the bus has no UI to receive otherwise.
   */
  const spawnTopLevelChecked = async (piRef: ExtensionAPI, ctxRef: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): Promise<SpawnOutcome> => {
    const prepared = prepareTopLevel(ctxRef, type, options);
    const unauthed = prepared.unauthed;
    if (unauthed) {
      if ((await modelRuntimeOf(ctxRef.modelRegistry)?.checkAuth(unauthed.provider)) === undefined) {
        throw new Error(noApiKeyMessage(unauthed.provider, unauthed.pin));
      }
      prepared.options.model = unauthed.model;
      prepared.options.thinkingLevel = unauthed.thinkingLevel;
    }
    // The RPC handler may have awaited a string model before calling this, so the check runs on
    // every call, whether or not this one awaited. A torn-down activation spawns nothing.
    if (shutDown || currentCtx !== ctxRef) throw new Error("session ended");
    const id = manager.spawn(piRef, ctxRef, prepared.type, prompt, prepared.options);
    return prepared.pinWarning ? { id, warnings: [prepared.pinWarning] } : { id };
  };
  const registryEntry = {
    waitForAll: () => manager.waitForAll(),
    hasRunning: () => manager.hasRunning(),
    spawn: spawnTopLevel,
    // `listAgents` stays unfiltered on purpose: the roster lists every agent in the
    // process, parents included, so an owner can be named.
    getRecord: (id: string) => {
      const record = manager.getRecord(id);
      return record?.parentAgentId ? undefined : record;
    },
    listAgents: () => manager.listAgents(),
  };
  // Slot calls wait for adoptHandovers, which counts the holders the old roots hand over before any admission.
  let openSlots: () => void = () => {};
  const slotsAdopted = new Promise<void>((resolve) => {
    openSlots = resolve;
  });
  // What this activation put on the process-wide root route, so a load that claimed it without being the root can
  // give it back at its own start (see verifyRootRole), and so its own shutdown can withdraw it.
  let publication: ImplPublication | undefined;
  /** Claims the process root route for this activation: the impl nested closures call and the manager registry. */
  function claimRootRoute(): ImplPublication {
    // Children reloaded by the new code route their gate, onError and nested calls here.
    return publishImpl(
      () => ({ manager, pi }),
      (agentId) => {
        const state = agentActivity.get(agentId);
        return state ? (activity) => applyToolActivity(state, activity) : undefined;
      },
      {
        acquireSlot: (agentId, signal) => slotsAdopted.then(() => manager.acquireSlot(agentId, signal)),
        releaseSlot: (agentId) => void slotsAdopted.then(() => manager.releaseSlot(agentId)),
      },
      registryEntry,
    );
  }
  if (isRoot) publication = claimRootRoute();

  /**
   * Whether this activation is its session's ROOT. The factory-time `isRoot` is an async-context hint: it reads ROOT
   * for a load that runs inside a *finished* subagent construction (child-context.ts), and a subagent's load takes
   * that path — it would claim the manager registry and the impl route with its own empty manager and its own pi.
   * Every nested tool resolves that route per call, so the whole process would list an empty roster, and pi
   * invalidating the leaked activation's runner at that session's dispose would fail every other child's SendMessage
   * to main with "This extension ctx is stale after session replacement or reload".
   *
   * What settles the role is the process's own record of the sessions it built as children (child-sessions.ts): every
   * child session is registered before its extensions bind, and a transcript that merely records a role is not one —
   * a main session that opens a subagent transcript stays the root. The hint is checked against that record once per
   * activation, at session_start, and a load that turns out to be a child's gives the route and the registry back.
   */
  let rootActivation = isRoot;
  function verifyRootRole(ctx: ExtensionContext): boolean {
    if (!isRoot) return false;
    if (!isChildSession(ctx.sessionManager)) {
      rootActivation = true;
      return true;
    }
    rootActivation = false;
    if (publication !== undefined && retractImpl(publication)) publication = undefined;
    ctx.ui?.notify(
      `pi-subagents: subagent session ${ctx.sessionManager.getSessionId()} loaded inside a finished construction's async context and claimed the main session's route; the route was given back. Please report this.`,
      "warning",
    );
    return false;
  }

  /**
   * Register a parent-facing tool — never in a subagent session.
   *
   * A subagent session re-activates this extension in the same process, and its
   * local manager is empty: an `Agent` registered there could only spawn into a
   * manager nobody reads. Worse, an opted-in child receives the nested `Agent`
   * as an SDK custom tool, so registering ours too would put two definitions of
   * the same name in one registry and leave the survivor to pi's precedence.
   * Skipping the child activation makes the child's single `Agent` a
   * construction-time guarantee. Every other child has these names stripped from
   * its allowlist (EXCLUDED_TOOL_NAMES), so nothing changes for them.
   *
   * Subagent spend does not ride here either: a read books it as a pi usage entry (`bookSpend`),
   * so no tool result carries it and no surface has to wait for one.
   */
  const registerParentTool = (tool: ToolDefinition): void => {
    if (isRoot) pi.registerTool(tool);
  };

  // --- Cross-extension RPC via pi.events ---
  let currentCtx: ExtensionContext | undefined;
  // RPC handlers + the `subagents:ready` broadcast are wired on `session_start`
  // (a bound lifecycle event), not at factory time. pi runs every extension
  // factory before the `extensions:` filter and only fires lifecycle events for
  // survivors, so a child session that filtered pi-subagents out never reaches
  // session_start — and must not advertise or answer RPC it can't service
  // (currentCtx would stay undefined → spawn always "No active session"). Gating
  // here makes a filtered session behave like an absent one (#142).
  let rpcHandle: RpcHandle | undefined;

  // ---- Subagent scheduler ----
  // Session-scoped: store is constructed inside session_start once sessionId
  // is available. Mirrors pi-chonky-tasks's session-scoped task store —
  // schedules reset on /new, restore on /resume.
  const scheduler = new SubagentScheduler();

  function startScheduler(ctx: ExtensionContext) {
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;  // sessionId not yet available — try again on next event
      const path = resolveStorePath(ctx.cwd, sessionId);
      const store = new ScheduleStore(path);
      scheduler.start(pi, ctx, manager, store);
      pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
    } catch (err) {
      // Scheduling is non-essential — log and move on so the rest of the
      // extension keeps working if e.g. .pi/ is unwritable.
      console.warn("[pi-subagents] Failed to start scheduler:", err);
    }
  }

  // ---- Usage accounting (issue #215, rewritten for pi.appendUsage in #272) ----
  /** The totals the startup walk found, reused by the booking half once crashed runs have been adopted. */
  let recoveredUsageTotals = new Map<string, LifetimeUsage>();
  /** What the file already booked per id — its v2 seeds and its own `kind: "subagent"` usage entries. */
  let recoveredBookedUsage = new Map<string, LifetimeUsage>();

  /** Add `total` into the booked accumulator of one id, keeping both sides' breakdowns. */
  function addBooked(booked: Map<string, LifetimeUsage>, id: string, total: LifetimeUsage): void {
    const into = booked.get(id);
    if (!into) {
      booked.set(id, { ...total });
      return;
    }
    addUsage(into, total);
  }

  /**
   * Recovery steps 0-3: read what the file already booked, walk the surviving children, and stamp the
   * file as this build's — with a seed per spawn when it predates the stamp.
   *
   * Runs on every root session_start, before the hand-over is adopted. "Booked" is the sum of the v2
   * seeds plus every `kind: "subagent"` usage entry this session wrote itself, so the gap startup books
   * is exactly what no read has told the parent yet.
   */
  function seedUsageAccounting(reason: SessionStartEvent["reason"], ctx: ExtensionContext): void {
    // A host that cannot list its entries has nothing to recover from, and no file to stamp.
    const entries = ctx.sessionManager?.getEntries?.();
    if (!entries) return;
    const own = ownEntries(ctx.sessionManager.getHeader?.() ?? null, entries);
    const { claims: seeds, stamped } = readAccounted(own);
    const spawns = spawnsOf(own);
    // A file with spawns and no stamp predates the stamp: reading its missing claims as zero would book
    // every surviving child's whole lifetime at once, on this start and every start after it. The stamp,
    // not a claim, is the discriminator: a stamped file whose children have no claim yet is this build's.
    const legacy = isLegacyUsageFile(spawns, stamped);
    // On reload only the legacy branch consumes the walk, so a stamped file opens no child session.
    recoveredUsageTotals = legacy || reason === "startup" || reason === "resume" ? walkUsageTotals(spawns) : new Map();
    recoveredBookedUsage = bookedSubagentUsage(own);
    for (const [id, seed] of seeds) addBooked(recoveredBookedUsage, id, seed.total);
    const legacySeedsOut: Record<string, AccountedTotal> = {};
    if (legacy) {
      Object.assign(legacySeedsOut, legacySeeds(recoveredUsageTotals));
      // The seeds written below are this start's claim: without counting them, the booking half would
      // take the whole walked lifetime for unbooked spend and bill it.
      for (const [id, total] of recoveredUsageTotals) addBooked(recoveredBookedUsage, id, total);
    }
    // Every root start, every reason. A fork copies its source's stamp and `ownEntries` drops it, so a
    // fork that wrote none would look legacy on its next start and re-book the lifetimes it copied.
    manager.stampUsageAccounting(legacySeedsOut);
  }

  /**
   * Recovery steps 4-7: book what the file says the parent was never told. Only on startup and resume —
   * a reload's live runs book in the activation that handed them over — and only the gap: a child's
   * walked total past what its own usage entries already cover.
   */
  function bookRecoveredUsage(): void {
    for (const [id, total] of recoveredUsageTotals) {
      const booked = recoveredBookedUsage.get(id) ?? { input: 0, output: 0, cacheWrite: 0 };
      // A record recovered but no longer in the manager has no invocation left: its walked breakdown's
      // own keys name the accounts, and the unattributed fallback needs no model.
      bookSpend(manager.getRecord(id) ?? { id }, excessUsage(total, booked));
      manager.applyRecoveredUsage(id, total);
    }
  }

  // Capture ctx from session_start for RPC spawn handler + start the scheduler.
  // This also wires the RPC handlers and broadcasts readiness — on the first
  // bound session_start, so a filtered-out activation never advertises (#142).
  async function runSessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void> {
    currentCtx = ctx;
    // What this session IS, before anything below acts as the root: the route it claimed at factory time depends on it.
    const root = verifyRootRole(ctx);
    // Only the root TUI has a FleetView row a human can answer a parked dialog from. Print, JSON and
    // RPC hosts must not queue one at all: the child's await would never settle and the process could
    // never exit. A child activation's own manager never spawns, so it stays false there.
    manager.setDialogsAnswerable(root && ctx.hasUI && ctx.mode === "tui");
    if (leakedChildContext && root) {
      const frames = leakedChildContext.split("\n").slice(1, 8).join("\n");
      ctx.ui.notify(`pi-subagents: this load ran inside a finished subagent construction's async context and was loaded as the main session. Please report:\n${frames}`, "warning");
      leakedChildContext = undefined;
    }
    manager.clearCompleted(true);
    // Guard mirrors the `!scheduler.isActive()` pattern below: session_start
    // fires once per activation, but a double-bind must not leak listeners.
    if (!rpcHandle) {
      rpcHandle = registerRpcHandlers({
        events: pi.events,
        pi,
        getCtx: () => currentCtx,
        // Same capability boundary as the manager registry: a cross-extension
        // caller cannot forge nested ownership. `stop` and `steer` act as main and
        // reach a nested child; `consume` keeps the top-level guard, because its
        // object is a notification addressed to main.
        manager: {
          spawn: spawnTopLevelChecked,
          resolveRecord: (idOrPrefix) => manager.resolveRecord(idOrPrefix),
          refusalOf: (id) => manager.refusalOf(id),
          abort: (id, mode, by) => manager.abort(id, mode, by),
          // A caller that already showed the model a settled agent's result —
          // pi-tasks' TaskOutput is the one in practice — marks it read here, so
          // the completion notification is not delivered on top of it and does not
          // cost the parent a turn.
          consumeResult: (id) => {
            // Ownership is the RPC layer's job (assertOwned); settledness is not —
            // it never looks at status. Consuming a running agent would set
            // resultConsumed and suppress the completion notification it is still
            // owed.
            const record = manager.getRecord(id);
            if (!record) return false;
            if (record.status === "running" || record.status === "queued") return false;
            record.resultConsumed = true;
            record.resultDelivered = true;
            // A record that paused nested children keeps the nudge that carries their pointer: pause is nested-only,
            // and RPC ownership is top-level.
            if (!manager.pausedChildrenNotice(record.id)) cancelNudge(record.id);
            return true;
          },
          steer: (id, message, options) => manager.steer(id, message, options),
        },
      });
      // Broadcast readiness so extensions loaded alongside us can discover us.
      // Emitting after all factories have run (rather than at factory time)
      // also avoids the race where a consumer loaded after us misses the event.
      pi.events.emit("subagents:ready", {});
    }
    if (isSchedulingEnabled() && !scheduler.isActive()) startScheduler(ctx);
    if (root) {
      // Cross-session messaging (#306): the endpoint binds with the session, before any adoption, so a peer that
      // starts sending now finds it. The settings are read once here, as the registration-time gates are.
      const peerSettings = loadSettings(ctx.cwd);
      if (peerSettings.peerMessaging === false) {
        notePeerMessagingOff();
      } else {
        guardInitVoid("peer-listener", () => {
          peerListener?.stop();
          // pi's manager always has the name; a context that carries only the id (a harness's) must still bind its
          // endpoint, because a throw here would be reported as an init failure the session can do without.
          const name = typeof ctx.sessionManager.getSessionName === "function" ? ctx.sessionManager.getSessionName() : undefined;
          peerListener = startPeerListener({
            pi,
            sessionId: ctx.sessionManager.getSessionId(),
            ...(name === undefined ? {} : { name }),
            cwd: ctx.cwd,
            policy: peerSettings.peerInbound ?? "accept",
            isShuttingDown: () => shutDown,
          });
        });
      }
      // A zero-line below-editor widget is the capture point for pi's terminal: pi calls the factory
      // synchronously on registration and adds no spacer for an empty below widget (an above widget
      // would add a line). Captured once per activation and kept until shutdown — the reporter must
      // outlive the FleetView, whose own widget unmounts whenever the list empties.
      if (ctx.hasUI) {
        guardInitVoid("program-status", () => {
          ctx.ui.setWidget(PROGRAM_STATUS_WIDGET_KEY, (tui) => {
            // pi-tui keeps `programStatusSupported` private in its type; the field is a normal property
            // at runtime, and it is the only way to read the support flag. Absent reads as unsupported.
            programStatus?.attach(tui.terminal);
            return { render: () => [], invalidate: () => {} };
          }, { placement: "belowEditor" });
          programStatusUi = ctx;
        });
      }
      // The getter reads the live root registry per listing, so a reload's replacement is picked up.
      const getSource = () => (globalThis as Record<symbol, BackgroundWorkSource | undefined>)[MANAGER_KEY];
      guardInitVoid("background-work", () => {
        registerSubagentProvider(event.reason, getSource);
        registerSubagentDisplayProvider(event.reason, getSource);
      });
      // The root activation's writer for accounted entries, re-pointed here at every start (reload included):
      // a nested record's ledger writer is rebound to an intermediate parent's file, which a removal unlinks.
      manager.setAccountedWriter({ appendEntry: (customType, data) => pi.appendEntry(customType, data) });
      // Steps 0-3 before any adoption: what the file already booked must be known before a recovered run can
      // be booked from its walked total.
      guardInitVoid("usage-accounting", () => { seedUsageAccounting(event.reason, ctx); });
      try {
        await guardInitAsync("handover-adoption", () => adoptHandovers(ctx));
      } finally {
        openSlots();
      }
      guardInitVoid("stranded", () => { stopStranded(ctx.sessionManager.getSessionId()); });
      if (event.reason === "startup" || event.reason === "resume") recoverCrashed(ctx);
      // After recoverCrashed: the booking sets the row of a run it just adopted, and it is not inside that
      // function's early return, which a settled-and-removed run never reaches.
      if (event.reason === "startup" || event.reason === "resume") guardInitVoid("usage-recovery", bookRecoveredUsage);
      if (mainProfile) await guardInitAsync("agent-profile", () => startProfile(mainProfile, ctx, event.reason));
    }
  }

  pi.on("session_start", async (event, ctx) => {
    try {
      await runSessionStart(event as SessionStartEvent, ctx);
    } catch (error) {
      recordInitFailure("session_start", error);
      throw error;
    } finally {
      // Root activation only: `failures` is process-wide, so a child activation — which runs this
      // same wrapper — would drain the root's failures into the child's session and leave the root
      // with nothing to report. `rootActivation` is what `verifyRootRole` settled on this start.
      if (rootActivation) reportInitFailures(event as SessionStartEvent, ctx);
    }
  });

  pi.on("session_before_switch", () => {
    manager.clearCompleted(true);
    scheduler.stop();
  });

  // A rename rewrites the endpoint's metadata, so a sender resolves the new name without either session restarting.
  pi.on("session_info_changed", (event) => {
    peerListener?.rename(event.name);
  });

  // On shutdown, abort all agents immediately and clean up.
  // If the session is going down, there's nothing left to consume agent results.
  pi.on("session_shutdown", async (event, ctx) => {
    // Very first: the endpoint is the only thing another process can reach, so it stops answering and its accepted
    // sockets are destroyed before any other teardown runs — a throw further down would otherwise leave it listening
    // into a session that is going away, and the reload's replacement would find its own path taken.
    shutDown = true;
    peerListener?.stop();
    peerListener = undefined;
    // Then deactivate, unsubscribe and restore the wrappers before an abort below can fire a completion.
    // `quit` never paints; `reload` only re-attaches the host container.
    nativeView?.close(event.reason === "reload" ? "reload" : event.reason === "quit" ? "quit" : "session");
    rpcHandle?.unsubSpawn();
    rpcHandle?.unsubStop();
    rpcHandle?.unsubPing();
    rpcHandle?.unsubConsume();
    rpcHandle?.unsubSteer();
    rpcHandle = undefined;
    currentCtx = undefined;
    scheduler.stop();
    const nudged = [...(nudgeBatch?.records.keys() ?? [])].map((id) => ({ id, target: manager.getRecord(id)?.parentAgentId }));
    if (event.reason === "reload") {
      // Nothing is aborted: runs still going move to the reloaded activation (reload-handover.ts).
      if (rootActivation) {
        for (const h of held) h.detach();
        // Everything read so far is booked before the session is replaced (#335): a delta still pending in
        // this activation would otherwise be read by an append that lands in the successor's file, or lost
        // when the old pi goes stale. Reads after the hand-over are relayed as `usage` events instead.
        flushPendingSpend();
        // Nested results still waiting in a batch ride the hand-over as targeted nudges, so the new activation delivers them.
        const handoverNudges = [...nudged, ...manager.takeNestedPending()];
        // No pooled spend rides along: every read was booked into this session, in this activation or the
        // draining one that still owns the run (#272), and the settle and hand-over flush cover the batched
        // remainder (#335).
        publishHandovers(ctx.sessionManager.getSessionId(), [...held, manager.beginDrain(handoverNudges, new Map(agentActivity))]);
        held = [];
        // This activation's route is handed over with them: it leaves the set so a later retraction cannot restore
        // a root that is gone, while the keys keep naming it until the successor publishes.
        if (publication !== undefined && retireImpl(publication)) publication = undefined;
      }
    } else {
      // A `usage` event that arrives after `stop` is spend the draining run read once this activation had begun
      // to go: the sink gives it the consumer a live event has, so it is booked and emitted like any other read.
      for (const h of held) {
        h.stop(replayStoppedUsage);
        h.draining.abortAll();
        h.draining.dispose();
      }
      held = [];
      // Only the root activation owns the registry entry and the route; a child's shutdown must not withdraw them.
      if (rootActivation && publication !== undefined && retractImpl(publication)) publication = undefined;
      manager.abortAll();
      try {
        // A stop settles every run, and its settle flush books the tail.
        await manager.dispose(rootActivation);
      } finally {
        // A remainder no settle reached (a read that landed after its record settled) is booked before the
        // session is replaced, even if the dispose threw (#335).
        flushPendingSpend();
      }
    }
    // After the abort: a completion the abort settles arms a nudge, and the shutdown must clear it.
    clearTimeout(nudgeBatch?.timer);
    nudgeBatch = undefined;
    mainTurnActive = false;
    fleet.dispose();
    // Clear the OSC 7501 child records after the FleetView let go of its widget, then remove the
    // capture point. `quit` writes nothing: pi stops the terminal before this handler runs, and its
    // root-less clear already removed every record (see ProgramStatusReporter.dispose).
    programStatus?.dispose(event.reason);
    programStatusUi?.ui.setWidget(PROGRAM_STATUS_WIDGET_KEY, undefined);
    programStatusUi = undefined;
    // Every agent is stopped and every child session has shut down, so no more
    // `subagents:usage` can arrive from THIS session. A ledger flushing in its
    // own `session_shutdown` may have run before this handler aborted the agents
    // (handlers run in load order) and missed their last messages; this is the
    // point after which a synchronous final flush is complete.
    //
    // Not only an exit: pi also emits `session_shutdown` for `resume`, `reload`,
    // `/new` and `/fork`, where the process lives on and the next session starts
    // emitting `subagents:usage` again. The reason is carried so a listener can
    // tell a final flush from a mid-process one.
    // A `reload` is a mid-process dispose: the process keeps running, and a run still draining moves to
    // the reloaded activation (reload-handover.ts), which keeps reporting its usage on this bus.
    // Root only: a child session's shutdown is not the process's final flush.
    if (rootActivation) pi.events.emit("subagents:disposed", { reason: event.reason });
  });

  // ---- Reload hand-over (root activation; see reload-handover.ts) ----
  // Every handover is taken before any is attached: a pool retired during the
  // replay would otherwise drop items that were not taken yet. No pooled spend
  // crosses this boundary: the shutdown flushed every batched remainder (#335),
  // and a read after the hand-over reaches the new activation as a `usage` event.
  async function adoptHandovers(ctx: ExtensionContext): Promise<void> {
    held = takeHandovers(ctx.sessionManager.getSessionId());
    for (const h of held) manager.adoptSlotHolders(slotHoldersOf(h));
    openSlots();
    manager.setDrainingPools(held.map((h) => h.draining));
    if (held.length > 0) {
      // A draining run has no activity entry in this activation: take the one it had at the hand-over, or seed one.
      fleet.setUICtx(ctx.ui as FleetUICtx);
      const carried = new Map(held.flatMap((h) => [...h.activity]));
      for (const record of manager.listAgents()) {
        if (record.status !== "running") continue;
        agentActivity.set(record.id, carried.get(record.id) ?? {
          activeTools: new Map(),
          toolUses: record.toolUses,
          turnCount: record.turnCount ?? 1,
          maxTurns: record.effectiveMaxTurns,
          responseText: "",
          session: record.session,
          lifetimeUsage: record.lifetimeUsage,
        });
      }
      fleet.ensureTimer();
    }
    for (const h of held) {
      // The queued specs are taken here, in the loop: this is the activation that spawns them, and a hand-over
      // this loop has not reached must be republished with its queue intact.
      const taken = h.take();
      // Records of an older activation carry no spawnerSessionId or resultDelivered. Found here, fixed after
      // the idle loop, once this hand-over's pending nudges are known.
      const legacyIds = [...h.draining.ownAgents(), ...h.idleItems().map((item) => item.dto)]
        .filter((record) => record.spawnerSessionId === undefined && record.resultDelivered === undefined)
        .map((record) => record.id);
      for (const spec of taken.queued) {
        const options = { ...spec.options, id: spec.id };
        // A name taken while the spec waited costs the name, not the run: it starts unnamed and says so.
        const name = options.name;
        if (name !== undefined && !freeName(name, manager.listAgents(), spec.id)) {
          options.name = undefined;
          options.description = `${options.description} (started without the name "${name}"; it was taken)`;
        }
        try {
          // A re-spawned spec takes spawnerSessionId from this session_start context. takeHandovers is keyed by
          // the same session id, so the record is listed under the key it was handed over under.
          spawnTopLevel(pi, ctx, spec.type, spec.prompt, options);
        } catch (err) {
          // The spec cannot start here (e.g. its cwd is gone): report it as a failed run rather than dropping it.
          manager.adopt({ dto: failedSpecDto(spec, err, manager.listAgents()) }, true, pi);
        }
      }
      for (const item of h.idleItems()) manager.beginAdoption(item.dto.id);
      for (const item of h.idleItems()) {
        if (!(await adoptItem(item, false))) return;
        h.removeItem(item);
      }
      const pending = takeNudgeEntries(h);
      const pendingIds = new Set(pending.map((nudge) => nudge.id));
      for (const id of legacyIds) {
        const record = manager.getRecord(id);
        if (record) fixLegacyRecord(record, ctx, pendingIds);
      }
      // A nested child's result is a wake on its parent, never a nudge on the main session.
      for (const { id, target } of pending) {
        const record = manager.getRecord(id);
        if (!record) continue;
        if (target) manager.deliverNested(record, settledNotification(record));
        else sendIndividualNudge(record);
      }
    }
    for (const h of held) h.attach((event) => onHandoverEvent(h, event));
    retireDrained();
  }

  /**
   * Adopts one handed-over record. A live session from an older activation is torn down by `manager.adopt`, not reloaded.
   * Returns false once this activation has begun to shut down: the record stays in the hand-over for the next one.
   */
  async function adoptItem(item: HandoverItem, notify: boolean): Promise<boolean> {
    if (shutDown) return false;
    try {
      manager.adopt(item, notify, pi);
    } finally {
      manager.endAdoption(item.dto.id);
    }
    // The item's relayed tail is already in this activation's pending spend (#335), and a nested child the
    // draining activation announced is `notified`, so the adopt's completion callback is suppressed: flush
    // the remainder here, at the adoption, instead of leaving it to the 60-second window.
    flushSpend(item.dto.id);
    agentActivity.delete(item.dto.id);
    fleet.onAgentFinished(item.dto.id);
    return true;
  }

  /** Gives a record of an older activation, which carries neither, its spawner key and its delivery state. */
  function fixLegacyRecord(record: AgentRecord | HandoverItem["dto"], ctx: ExtensionContext, pendingIds: ReadonlySet<string>): void {
    record.spawnerSessionId = record.parentAgentId ? manager.getRecord(record.parentAgentId)?.sessionId : sessionKey(ctx.sessionManager);
    record.resultDelivered = legacyDelivered(record, pendingIds);
  }

  /** A draining run settled, or reported usage: the reloaded activation takes it over. */
  function onHandoverEvent(h: ReloadHandover, event: HandoverEvent): void {
    // The items have left the old manager: their input is parked until each one is adopted.
    if (event.kind === "settled") for (const item of event.items) manager.beginAdoption(item.dto.id);
    handoverQueue = handoverQueue
      .then(async () => {
        if (event.kind === "settled") {
          for (const [i, item] of event.items.entries()) {
            // A run of an older activation that settled before this one attached left its pool before adoption
            // fixed it up: fix it here, before adopt reads it. Its nudge is this adoption's, so none is pending.
            if (item.dto.spawnerSessionId === undefined && item.dto.resultDelivered === undefined && currentCtx) {
              fixLegacyRecord(item.dto, currentCtx, new Set());
            }
            if (!(await adoptItem(item, i === 0))) {
              // The items already left the old manager: they go back into the hand-over for the next activation.
              h.keepItems(event.items.slice(i));
              return;
            }
          }
        } else if (event.kind === "usage") {
          manager.replayUsage(fromDto(event.dto), event.usage);
        }
        retireDrained();
      })
      .catch((err) => console.warn("[pi-subagents] Could not take over a draining subagent after reload:", err));
  }

  /**
   * Re-derives the settings of a recovered run from what its ledger entries kept. A worktree record is
   * recreated before these settings are built, so `runCwd` exists and the copy's scoping survives: a worktree
   * agent never falls back to the parent's cwd. A missing agent type, or a worktree that cannot be recreated,
   * cannot resume.
   *
   * The selection is not re-derived (#264): the ledger keeps the spawn's model and level, while the
   * session file is what a resume restores, so these settings request neither and the scope is all
   * this resolution contributes beyond the agent itself.
   */
  async function recoveredSettings(record: AgentRecord): Promise<ChildSessionSettings> {
    const ctx = currentCtx;
    if (!ctx) throw new Error(`Cannot resume "${record.description}": no session is active.`);
    if (!getAgentConfig(record.type)) {
      throw new Error(`Agent type "${record.type}" is no longer defined; the interrupted run cannot resume.`);
    }
    const parentCwd = record.cwd ?? ctx.cwd;
    const cwd = record.runCwd && existsSync(record.runCwd) ? record.runCwd : parentCwd;
    // A fork's tool set survives the crash with its file: the marker is what says the prefix was copied, so
    // the rebuild carries the parent's spawn pair exactly as the spawn did (#267 F1, §6).
    const forkedSession = record.sessionFile !== undefined &&
      readForkEntry(openChildSession(record.sessionFile, cwd)?.getEntries() ?? []) !== undefined;
    // A recovered parent gets its nested tools back, exactly as the live path hands them down. A top-level record
    // is depth 1; a nested entry that recorded no depth predates the field and is treated as at the cap — the
    // messaging-pair-only state it has today, so no old ledger entry gains a spawn tool it never had.
    const depth = record.depth ?? (record.parentAgentId === undefined ? 1 : Number.POSITIVE_INFINITY);
    const settings = await resolveChildSettings(ctx, record.type, {
      pi,
      agentId: record.id,
      parentAgentId: record.parentAgentId,
      nestedRuntime: {
        manager,
        parentAgentId: record.id,
        depth,
        maxSubagentDepth: record.maxSubagentDepth,
        rootCwd: record.rootCwd,
      },
      cwd,
      configCwd: record.configCwd && existsSync(record.configCwd) ? record.configCwd : cwd,
      worktree: record.worktree && existsSync(record.worktree.path) ? { path: record.worktree.path, parentCwd } : undefined,
      forResume: true,
      ...(forkedSession ? { forkedSession: true } : {}),
    });
    return settings;
  }

  /**
   * Lists the runs a crashed pi, or a quit, left in this session's ledger. Never on reload: live runs are handed over
   * instead.
   */
  function recoverCrashed(ctx: ExtensionContext): void {
    const options: ReplayOptions = {
      host: localOwnerHost(),
      isLiveHere: (id) => manager.getRecord(id) !== undefined,
      lastActivity: lastActivityOf,
      now: Date.now(),
    };
    const spawnerSessionId = sessionKey(ctx.sessionManager);
    // A fork's copied ledger is its source session's: only the source recovers those runs.
    const entries = ownEntries(ctx.sessionManager.getHeader(), ctx.sessionManager.getEntries());
    const crashed = replayLedger(entries, options);
    for (const record of crashed) record.spawnerSessionId = spawnerSessionId;
    // A run the quit stopped before its spawn entry has no transcript, so replayLedger cannot recover it: the batch names it.
    const stops = shutdownStops(entries);
    const adopted = manager.adoptInterrupted(crashed, pi);
    const policy = readPolicy(ctx.cwd);
    // The quit interrupted it once, as it did a run it stopped mid-flight: the same first-interruption decision.
    const stopsDecision = crashRecoveryDecision(1, policy);
    // A settled top-level run comes back when its session file still owes a pause (#333): the file is kept while it
    // holds a descendant's unsettled ledger, and `replayLedger` drops the run that owns it.
    const settled = adoptSettledPauses(settledRuns(entries), options, stopsDecision);
    if (adopted.length === 0 && stops.length === 0 && settled.length === 0) return;
    if (stops.length > 0) openNudgeBatch().unstarted = { stops, decision: stopsDecision };
    for (const record of adopted) {
      seedRecoveredSelection(record, ctx);
      scheduleNudge(record, crashRecoveryDecision(record.crashCount ?? 1, policy));
      listCrashedChildren(record, options, stopsDecision);
    }
    // The children a settled run's end paused are named here: nothing resumes a finished parent on its own, and only
    // that parent's record can continue them, so this notice is the one place their owner learns of them.
    for (const record of settled) {
      seedRecoveredSelection(record, ctx);
      scheduleNudge(record, crashRecoveryDecision(record.crashCount ?? 1, policy));
    }
    // No tool has run yet in a reopened session, so the surfaces have no UI context: give it here, so the
    // interrupted rows show at once instead of after the main agent's first tool call.
    if (ctx.hasUI) {
      fleet.setUICtx(ctx.ui as FleetUICtx);
    }
    fleet.update();
  }

  /**
   * Brings back a settled run whose session file still owes a pause, with the paused children it owes (#333). A
   * nested run's ledger is its parent's file, that file is kept while the pause is in it, and `replayLedger` drops
   * the run because its settle closed it: the file is reached from the spawn entry alone, so the record that owns it
   * comes back with it — settled, since nothing about it runs, and it is the only agent that can continue the
   * children its end paused. A settled child's own file is walked the same way, so a pause any depth below comes back
   * through the settled chain that owns it, each link with the parent its spawn entry names.
   */
  function adoptSettledPauses(closed: Map<string, ClosedRun>, options: ReplayOptions, stopsDecision: CrashRecoveryDecision, parentId?: string): AgentRecord[] {
    const paused: AgentRecord[] = [];
    for (const run of closed.values()) {
      // At the top level this skips a nested entry an older release left in main's file: it is not main's to rebuild.
      if (run.spawned.parentId !== parentId || manager.getRecord(run.spawned.id) !== undefined) continue;
      const childSessions = openChildSession(run.spawned.sessionFile);
      if (!childSessions) continue;
      // A fork's copied ledger belongs to its source, exactly as it does one level up: only the source recovers those
      // runs, or two parents continue one child transcript (#267 D9).
      const childEntries = ownEntries(childSessions.getHeader(), childSessions.getEntries());
      // Depth first: the runs this file settled own files of their own, and a pause they left is only reachable
      // through them. Nothing is adopted unless one turns up, so a settled run that paused nothing stays gone.
      const deeper = adoptSettledPauses(settledRuns(childEntries), options, stopsDecision, run.spawned.id);
      // Only a pause comes back: a crash under a finished parent is a run nobody may continue (decision 3), and
      // rebuilding one is the row #333 removes. The cause is the end this file cannot carry — the parent's own settle
      // went into the file that spawned it.
      const found = replayLedger(childEntries, { ...options, parentEnd: { parentId: run.spawned.id, endedAt: run.completedAt, description: run.spawned.description } })
        .filter((record) => record.endedBy === "pause");
      if (found.length === 0 && deeper.length === 0) continue;
      const parent = manager.adoptInterrupted([settledRecord(run)], pi)[0];
      // A run the quit stopped before its spawn entry is in this file too. No replay rebuilds it, and this parent is
      // the one session whose context still holds its prompt, so its resume names it (#333).
      const stops = shutdownStops(childEntries);
      if (stops.length > 0) parent.stoppedChildren = { stops, askUser: !stopsDecision.triggerTurn };
      const spawnerSessionId = sessionKey(childSessions);
      for (const record of found) record.spawnerSessionId = spawnerSessionId;
      for (const record of manager.adoptInterrupted(found)) {
        paused.push(record);
        listCrashedChildren(record, options, stopsDecision);
      }
      // Every settled link of the chain is back by now: it owns the file the pause lives in, and the pause can only be
      // continued down the chain.
      paused.push(...deeper);
    }
    return paused;
  }

  /**
   * Lists the nested runs a crashed parent left in its own session file. They are reported when the parent resumes. A
   * run the quit stopped before its spawn entry is in that file too, and no replay rebuilds it: it is named in the
   * parent's own resume note, recursively at every depth, because the parent is the only reader whose context still
   * has its prompt (#333).
   */
  function listCrashedChildren(parent: AgentRecord, options: ReplayOptions, stopsDecision: CrashRecoveryDecision): void {
    if (!parent.sessionFile) return;
    const childSessions = openChildSession(parent.sessionFile);
    if (!childSessions) {
      console.warn(`[pi-subagents] ${parent.id}: session file ${parent.sessionFile} cannot be read; its nested runs are not listed`);
      return;
    }
    // A fork's copied ledger belongs to its source, exactly as it does one level up: only the source
    // recovers those runs, or two parents resume one child transcript (#267 D9).
    const entries = ownEntries(childSessions.getHeader(), childSessions.getEntries());
    const stops = shutdownStops(entries);
    if (stops.length > 0) parent.stoppedChildren = { stops: [...(parent.stoppedChildren?.stops ?? []), ...stops], askUser: !stopsDecision.triggerTurn };
    const children = replayLedger(entries, options);
    const spawnerSessionId = sessionKey(childSessions);
    for (const child of children) child.spawnerSessionId = spawnerSessionId;
    for (const child of manager.adoptInterrupted(children)) {
      if (currentCtx) seedRecoveredSelection(child, currentCtx);
      listCrashedChildren(child, options, stopsDecision);
    }
  }

  /**
   * Seeds a replayed record's display from its own session file, so its row and the resume's surfaces name
   * what it last ran on rather than the model the ledger recorded at spawn (#264). An unreadable file keeps
   * the ledger's values.
   */
  function seedRecoveredSelection(record: AgentRecord, ctx: ExtensionContext): void {
    if (!record.sessionFile) return;
    const selection = sessionSelection(record.sessionFile);
    if (!selection) return;
    const model = selection.model ? ctx.modelRegistry.find(selection.model.provider, selection.model.modelId) : undefined;
    record.invocation = {
      ...record.invocation,
      ...(model ? describeModel(model) : {}),
      ...(selection.thinkingLevel ? { thinking: selection.thinkingLevel } : {}),
    };
  }

  /** Stops the runs of handovers no activation adopted: their session has been replaced, so nothing will take them over. */
  function stopStranded(sessionId: string): void {
    for (const h of takeStrandedHandovers(sessionId)) {
      // A `usage` event the stop replays is booked by the sink like any other read; nothing was pooled.
      h.stop(replayStoppedUsage);
      h.draining.abortAll();
      h.draining.dispose();
    }
  }

  /**
   * The one consumer a `usage` event has once no activation will adopt its hand-over: the hook a live event goes
   * through (`onHandoverEvent`), so the spend is booked and the `subagents:usage` ledger event is emitted exactly as
   * for a message that arrives while draining.
   */
  function replayStoppedUsage(dto: AgentDto, usage: LifetimeUsage): void {
    manager.replayUsage(fromDto(dto), usage);
  }

  /** Drops a draining pool once its last record has left it: a settled parent waits for its unwinding child to hand over. */
  function retireDrained(): void {
    for (const h of held) {
      if (h.draining.ownAgents().length > 0) continue;
      h.detach();
      h.draining.dispose();
    }
    held = held.filter((h) => h.draining.ownAgents().length > 0);
    manager.setDrainingPools(held.map((h) => h.draining));
    fleet.update();
  }

  // Claude Code-style FleetView: navigable list of main + subagents below the editor.
  function reportInitFailures(event: SessionStartEvent, ctx: ExtensionContext): void {
    const failures = takeInitFailures();
    if (failures.length === 0) return;
    const labels = failures.map((f) => f.label).join(", ");
    // The append is not guarded through recordInitFailure: a throw there would leave an
    // "init-error-entry" failure in the array, which the next activation would drain and
    // report under the wrong label. The failure is already drained; only the entry is lost.
    let written = true;
    try {
      pi.appendEntry("subagents:init-error", { reason: event.reason, failures });
    } catch {
      written = false;
    }
    guardInitVoid("init-error-notify", () => {
      ctx.ui.notify(
        "pi-subagents: init failed for " +
          labels +
          "; the rest of the extension kept working. " +
          (written ? "Details in the transcript." : "The transcript entry could not be written."),
        "warning",
      );
    });
  }

  const fleet = new FleetList(manager, agentActivity, isShowCostEnabled, isShowModelEnabled, fleetKeys);
  fleet.setNativeView(nativeView);

  // Master switch for the schedule subagent feature. Defaults to enabled.
  // Read once at extension init (before tool registration) so the Agent tool's
  // param schema reflects the persisted setting. Runtime toggles via /agents
  // → Settings short-circuit the menu entry + the execute-time addJob path
  // immediately, but the schema-level removal only takes effect on next
  // extension load (next pi session). Documented in CHANGELOG/README.
  let schedulingEnabled = true;
  function isSchedulingEnabled(): boolean { return schedulingEnabled; }
  function setSchedulingEnabled(b: boolean) { schedulingEnabled = b; }

  // ---- Scope models configuration ----
  // The enable flag and the validation policy live in model-scope.ts, so the
  // nested delegation tools enforce the same allowlist the top-level Agent tool
  // does. Off by default; opt-in via `/agents → Settings`. See the
  // SubagentsSettings.scopeModels docstring for the warn-and-proceed policy.

  // ---- Failure preview configuration ----
  let failurePreviewMaxChars = DEFAULT_FAILURE_PREVIEW_MAX_CHARS;
  function setFailurePreviewMaxChars(chars: number): void { failurePreviewMaxChars = chars; }

  // ---- Disable default agents configuration ----
  // When enabled, the three hardcoded default agents (general-purpose, Explore,
  // Plan) are not registered. User-defined agents from project/global custom
  // agent dirs are completely unaffected — only DEFAULT_AGENTS are suppressed.
  // Defaults to false; opt-in via `/agents → Settings` or subagents.json.
  // State lives in agent-types.ts (isDefaultsDisabled) because registerAgents
  // needs it; this wrapper just re-registers after flipping it.
  function setDisableDefaultAgents(b: boolean): void {
    setDefaultsDisabled(b);
    reloadCustomAgents(); // re-register with new setting
  }

  // ---- Agent tool description mode ----
  // "full" (default) keeps the rich Claude Code-style description; "compact"
  // swaps in a ~75% smaller one for small/local models (#91). The state and the
  // builder live in agent-tools-text.ts, so a child's Agent tool reads the same
  // mode as the main session's. Read at registration — flipping it applies on
  // the next pi session.
  //
  // Reset per instantiation, as the module's default was: the settings applier
  // only writes the keys a file carries, so an activation whose file has no
  // mode (or an invalid one) must not inherit another activation's.
  setToolDescriptionMode("full");

  // Grab UI context from first tool execution. Root only: this fires in every child activation
  // too, and a child's `setUICtx` would register its terminal input handler on the process-global
  // list and overwrite the host's `fleet` widget key (research/2026-10-29-child-ui-proxy-audit.md).
  pi.on("tool_execution_start", async (_event, ctx) => {
    if (!rootActivation) return;
    fleet.setUICtx(ctx.ui as FleetUICtx);
    fleet.update();
  });


  // Apply persisted settings on startup and emit `subagents:settings_loaded`.
  // Global + project merged; missing → defaults; corrupt file emits a warning
  // to stderr and falls back to defaults.
  guardInitVoid("settings-apply", () => { applyAndEmitLoaded(
    {
      setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
      setEvictAfterMinutes: (n) => manager.setEvictAfterMinutes(n),
      setDefaultMaxTurns,
      setGraceTurns,
      setSchedulingEnabled,
      setScopeModels: setScopeModelsEnabled,
      // Root only, for the same reason as the factory-time record above: a child
      // activation re-reads this file, and a value that never reached disk (a
      // `/agents` toggle that failed to save) would be undone for the session.
      setStrictAgentFiles: (enabled) => { if (isRoot) setStrictAgentFiles(enabled); },
      setFailurePreviewMaxChars,
      setDisableDefaultAgents: setDisableDefaultAgents,
      setToolDescriptionMode: setToolDescriptionMode,
      setMaxSubagentDepth: setMaxSubagentDepth,
      setWorktreeIsolation: setWorktreeIsolationEnabled,
      setFallbackSubagent: setFallbackSubagent,
      setShowCost,
      setShowModel,
      setProgramStatus,
      setFleetKeys,
    },
    (event, payload) => pi.events.emit(event, payload),
  );
  });

  guardInitVoid("entry-renderer", () => {
    // A stored entry outlives the code that wrote it, so the renderer has to survive data it
    // did not produce: pi turns a throwing renderer into a bare "[subagents:init-error]
    // renderer failed: …" line, which hides the failure the entry exists to report.
    const renderer: EntryRenderer = (entry, _options, theme) => {
      const lines: string[] = [];
      try {
        const data = entry && typeof entry === "object" && "data" in entry ? entry.data : entry;
        const raw = (data as { failures?: unknown } | null | undefined)?.failures;
        for (const f of Array.isArray(raw) ? raw : []) {
          if (f === null || typeof f !== "object") continue;
          const { label, message } = f as { label?: unknown; message?: unknown };
          if (typeof label !== "string") continue;
          lines.push(dim(theme, label + ": " + (typeof message === "string" ? message : "")));
        }
      } catch {
        // Malformed entry (a proxy with a throwing trap, say): fall through to the plain line.
      }
      return { render: (_width: number) => (lines.length ? lines : [dim(theme, "pi-subagents: init failed")]), invalidate: () => {} };
    };
    pi.registerEntryRenderer("subagents:init-error", renderer);
  });

  guardInitVoid("shutdown-notice-renderer", () => {
    // Draws the dim notice an older release stored as this entry; this release's marker draws nothing, its notice
    // went out as a visible message. Registered at factory time so a reopened session draws a stored one with its
    // first paint. Defensive in the same way as the init-error renderer: a stored entry outlives the code that wrote it.
    const renderer: EntryRenderer = (entry, _options, theme) => {
      try {
        const data = entry && typeof entry === "object" && "data" in entry ? entry.data : entry;
        const stops = noticeStops(data);
        // pi keeps any defined component and inserts a spacer for it, so an empty one draws a blank line.
        if (stops.length === 0) return undefined;
        const lines = formatShutdownNotice(stops).split("\n").map((line) => dim(theme, line));
        return { render: (_width: number) => lines, invalidate: () => {} };
      } catch {
        // Malformed entry (a proxy with a throwing trap, say): draw nothing rather than a failure line.
        return undefined;
      }
    };
    pi.registerEntryRenderer(SHUTDOWN_NOTICE_ENTRY, renderer);
  });

  guardInitVoid("agent-message-renderer", () => {
    // Registered at factory time, like the entry renderers above, so a reopened session draws its stored agent
    // messages with its first paint (#354).
    pi.registerMessageRenderer(AGENT_MESSAGE_TYPE, renderAgentMessage);
  });

  // ---- Agent tool ----

  // `toolDescriptionMode: "custom"`: the user's own description, rendered by the
  // shared builder with this session's live parts. Project file wins over global;
  // missing or empty falls back to "full" (a stale fallback beats a blank tool
  // description). Only the prose is customizable — the schema stays code-owned.
  const loadCustomToolDescription = (): string | undefined => {
    for (const path of [
      join(process.cwd(), ".pi", "agent-tool-description.md"),
      join(getAgentDir(), "agent-tool-description.md"),
    ]) {
      try {
        if (!existsSync(path)) continue;
        const text = readFileSync(path, "utf-8").trim();
        if (text) return text;
        console.warn(`[pi-subagents] ${path} is empty — ignoring`);
      } catch (err) {
        console.warn(`[pi-subagents] failed to read ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  };

  // The Agent tool's description comes from the shared builder with this session's
  // type list and the gates the schema reflects: the isolation param and its prose
  // are dropped together, and so are the schedule param and its prose, so no model
  // is taught a parameter that isn't declared. The nested twin calls the same
  // builder with its branch's types.
  const agentToolDescription = buildAgentToolDescription({
    mode: getToolDescriptionMode(),
    typeList: buildTypeListText(getAvailableTypes(), getAgentConfig),
    compactTypeList: buildCompactTypeListText(getAvailableTypes(), getAgentConfig),
    agentDir: getAgentDir(),
    isolationGuideline: isolationGuidelineText(isWorktreeIsolationEnabled()),
    isolationCompactGuideline: isolationCompactGuidelineText(isWorktreeIsolationEnabled()),
    scheduleGuideline: scheduleGuidelineText(isSchedulingEnabled()),
    customTemplate: loadCustomToolDescription(),
  });

  // The one definition both surfaces use: built here, with this session's mode,
  // type list and the two project gates, then frozen for every child to spread.
  // Root only, like `registerParentTool` and `setStrictAgentFiles`: a child session
  // re-runs this factory in this process and would rebuild the spec from its own
  // reads — its own scheduling flag and description mode — so the next spawn would
  // spread whatever the last activation wrote. The child reads what the root froze.
  const agentToolSpec: AgentToolSpec = {
    name: SUBAGENT_TOOL_NAMES.AGENT,
    label: "Agent",
    description: agentToolDescription,
    promptSnippet: AGENT_PROMPT_SNIPPET,
    promptGuidelines: AGENT_TOOL_GUIDELINES,
    parameters: agentToolParameters({
      isolation: isWorktreeIsolationEnabled(),
      schedule: isSchedulingEnabled(),
    }),
  };
  if (isRoot) setAgentToolSpec(agentToolSpec);

  registerParentTool(defineTool({
    ...agentToolSpec,

    // ---- Custom rendering: Claude Code style ----

    renderCall(args, theme, context) {
      const displayName = typeof args.subagent_type === "string" ? toSingleLine(getDisplayName(args.subagent_type)) : "Agent";
      const desc = typeof args.description === "string" ? headerPreview(toSingleLine(args.description)) : "";
      const marker = context.expanded ? "▾" : "▸";
      let head = marker + " " + theme.fg("toolTitle", theme.bold(displayName));
      if (desc) head += "  " + theme.fg("muted", desc);

      if (context.expanded) {
        const raw = typeof (args as { prompt?: unknown })?.prompt === "string" ? (args as { prompt: string }).prompt : "";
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

    // ---- Execute ----

    execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
      // The schema no longer declares `isolated`, but TypeBox accepts unknown
      // properties and RPC forwards them verbatim — refuse the removed flag here
      // rather than silently spawning an agent that is not hermetic.
      const isolatedError = isolatedParamError(params);
      if (isolatedError) return refusal(isolatedError);

      // Reload custom agents so new project/global .md files are picked up without restart
      reloadCustomAgents();

      const rawType = params.subagent_type as SubagentType;
      // Single decision point for dispatch (#183): unknown, disabled and
      // case-ambiguous types are refused here, BEFORE anything spawns, so a
      // background or scheduled call can't start running the wrong agent while
      // the caller is still unaware. `fallbackSubagent` decides whether an
      // unresolvable type falls back or fails closed.
      const dispatch = resolveSpawnType(rawType);
      if (!dispatch.ok) return refusal(dispatch.message);
      const subagentType = dispatch.ok ? dispatch.type : rawType;
      // What the caller actually asked for, named once: `fellBackFrom` is "" for
      // a blank request, so reading it inline invites the `??`-vs-`||` slip that
      // would persist an empty type into a scheduled job.
      const requestedType = (dispatch.ok && dispatch.fellBackFrom) || subagentType;
      // Computed at resolution rather than after the run, so the schedule and
      // background branches carry it too. Resume deliberately doesn't: it
      // replays the stored session and ignores `subagent_type` entirely, so a
      // note about type substitution would be describing something that didn't
      // happen.
      const fallbackNote = dispatch.ok && dispatch.fellBackFrom
        ? `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${resolveType(subagentType) ? subagentType : "the fallback agent config"}.\n\n`
        : "";

      // Get agent config (if any)
      const customConfig = getAgentConfig(subagentType);

      const resolvedConfig = resolveAgentInvocationConfig(customConfig, params, {
        worktreeAllowed: isWorktreeIsolationEnabled(),
      });

      // The frontmatter level; a pin's `:suffix` (below) can set it when this is unset, but a
      // schedule registration stores this value only (D6) so a later edit of the suffix takes
      // effect, and a custom id never freezes a level.
      const configuredThinking = resolvedConfig.thinking;
      let thinking = configuredThinking;
      const inheritContext = resolvedConfig.inheritContext;
      // The fork point, read before this call awaits anything (#267): pi persists this assistant
      // message at `message_end`, before it runs the message's tools, so by the time the child's
      // session is projected the leaf may already be the spawn's own tool result. The anchor pins the
      // cut to the message before the call; a sibling tool result produced in the same turn goes with it.
      // A scheduled call runs at fire time and has no conversation to cut: it is refused there instead.
      const leafId = inheritContext && !params.schedule ? ctx.sessionManager.getLeafId() : null;
      const forkAnchor = leafId === null ? undefined : { leafId, toolCallId };
      const isolation = resolvedConfig.isolation;
      const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns());

      // Resolve the call's model from agent frontmatter only (no LLM-authored
      // override). Shared by fresh spawns and scheduled registrations: the pin is
      // pi's own (`pi --model`'s resolver), and a pin pi refuses — or whose provider
      // has no auth — refuses the call itself, for a spawn and for a schedule
      // registration alike, before any record or job exists. The returned level is
      // the pin's `:suffix` unless `thinking:` set one.
      let model: Model<any> | undefined;
      let pinWarning: string | undefined;
      if (resolvedConfig.modelInput) {
        const resolved = await resolveSpawnModel(ctx.modelRegistry, resolvedConfig.modelInput, configuredThinking);
        if ("error" in resolved) {
          return refusal(`Agent "${subagentType}" refused: ${resolved.error}`);
        }
        model = resolved.model;
        pinWarning = resolved.warning;
        if (resolved.thinkingLevel) thinking = resolved.thinkingLevel;
      }

      // Scope validation: the effective resolved model is checked against the
      // user's enabledModels list. Policy lives in model-scope.ts so the nested
      // delegation tools apply the same allowlist to a nested spawn.
      //
      // Call this only where the model is accepted for use — after a schedule
      // job is registered, or once a spawn is admitted — so a refused call
      // never warns for work that never happens.
      // A throwing notify is swallowed: the warning is advisory and cannot
      // fail the accepted call.
      const warnOnOutOfScopeModel = async (): Promise<void> => {
        const warning = await modelScopeWarning({
          model,
          cwd: ctx.cwd,
          modelRegistry: ctx.modelRegistry,
          agentLabel: toSingleLine(customConfig?.displayName ?? subagentType),
          modelInput: resolvedConfig.modelInput,
        });
        if (!warning) return;
        try {
          ctx.ui.notify(warning, "warning");
        } catch { /* ignore notification errors */ }
      };
      // pi's custom-id warning, on the same surface and under the same rule: only a call the
      // extension accepted says anything, and a throwing notify cannot fail it.
      const notifyPinWarning = (): void => {
        if (!pinWarning) return;
        try {
          ctx.ui.notify(pinWarning, "warning");
        } catch { /* ignore notification errors */ }
      };

      // Display name for a resolved frontmatter pin, captured in the
      // fresh-spawn invocation snapshot. An unpinned agent has no synchronous
      // winner to display: the settings pivot is resolved inside the spawn. This
      // is the pre-session snapshot — agent-manager overwrites it with the
      // effective values the moment a session reports them.
      const { modelName, modelId } = model ? describeModel(model) : { modelName: undefined, modelId: undefined };

      // ---- Schedule: register a job, don't spawn now ----
      if (params.schedule) {
        if (!isSchedulingEnabled()) {
          return refusal("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
        }
        if (params.inherit_context) {
          return refusal("Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.");
        }
        if (!scheduler.isActive()) {
          return refusal("Scheduler is not active in this session yet. Try again after the session has fully started.");
        }
        try {
          const job = scheduler.addJob({
            name: params.description as string,
            description: params.description as string,
            schedule: params.schedule as string,
            // The caller's own name, not the substitute — the scheduler re-resolves
            // at fire time, and the original is what a user edits.
            subagent_type: requestedType,
            prompt: params.prompt as string,
            thinking: configuredThinking,
            max_turns: effectiveMaxTurns,
            isolation: isolation,
          });
          await warnOnOutOfScopeModel();
          notifyPinWarning();
          const next = scheduler.getNextRun(job.id);
          return textResult(
            `${fallbackNote}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
            `Next run: ${next ?? "(unknown)"}. ` +
            `Manage via /agents → Scheduled jobs.`,
          );
        } catch (err) {
          return refusal(err instanceof Error ? err.message : String(err));
        }
      }

      // Background execution
      {
        const displayName = getDisplayName(subagentType);
        const agentInvocation: AgentInvocation = {
          modelName,
          modelId,
          thinking,
          // Explicit value only — the default fallback would just add noise.
          // Normalize so `0` (unlimited) doesn't surface as a misleading "max turns: 0".
          maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
          inheritContext,
          isolation,
        };
        const { tags } = buildInvocationTags(agentInvocation);
        const detailBase = {
          displayName,
          description: params.description,
          subagentType,
          modelName,
          tags: tags.length > 0 ? tags : undefined,
        };

        const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(() => id, effectiveMaxTurns);

        let id: string;
        const origBgOnSession = bgCallbacks.onSessionCreated;
        bgCallbacks.onSessionCreated = (session) => {
          origBgOnSession(session);
          // FleetView lists a fresh run only once its session exists, and nothing else redraws at that point.
          fleet.update();
        };

        try {
          id = manager.spawn(pi, ctx, subagentType, params.prompt, {
            name: params.name,
            description: params.description,
            model,
            maxTurns: effectiveMaxTurns,
            inheritContext,
            forkAnchor,
            thinkingLevel: thinking,
            isolation,
            invocation: agentInvocation,
            rootSessionId: ctx.sessionManager.getSessionId(),
            ...bgCallbacks,
          });
        } catch (err) {
          return refusal(err instanceof Error ? err.message : String(err));
        }
        const record = manager.getRecord(id);
        // The run reports its session file one await after spawn (after `resolveChildSettings`, before the
        // session exists), so ask the manager for it rather than read the record and race that microtask.
        const sessionFile = await manager.sessionFileOf(id);

        await warnOnOutOfScopeModel();
        notifyPinWarning();

        // A spawned record can settle before spawn returns: a `subagents:started`
        // listener stopping it, or an already-aborted parent signal. The
        // completion callback already removed its activity entry, so re-adding
        // one would render a `↻1` finished row for a run that never executed a
        // turn, and the FleetView timers have no live run to update. The stop
        // notification remains the delivery for these runs.
        if (record && record.settled !== true) {
          agentActivity.set(id, bgState);
          fleet.ensureTimer();
          fleet.update();
          programStatus?.sync();
        }

        // Emit created event
        pi.events.emit("subagents:created", {
          id,
          type: subagentType,
          description: params.description,
        });

        const isQueued = record?.status === "queued";
        return textResult(
          `${fallbackNote}Agent ${isQueued ? "queued" : "started"} in background.\n` +
          `Agent ID: ${id}\n` +
          (record?.name ? `Name: ${record.name}\n` : "") +
          // The type id, not `displayName`: it is the value the caller can pass back as `subagent_type`.
          `Type: ${subagentType}\n` +
          `Description: ${params.description}\n` +
          (sessionFile ? `Session: ${sessionFile} (written with the child's first message)\n` : "") +
          (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
          `\nYou will be notified on subagent completion/failure.\n` +
          `Use ListAgents to see what is still running, or SendMessage to message one.\n` +
          `Do not duplicate this agent's work.`,
          { ...detailBase, toolUses: 0, tokens: "", durationMs: 0, status: "background" as const, agentId: id },
        );
      }

    },
  }));

  // ---- ListAgents tool ----

  // The same factory a subagent's twin registers, so the two surfaces cannot drift. The roster is read per call:
  // after a spawn, before a settle, and after an eviction alike.
  registerParentTool(
    createListAgentsTool(
      () => manager.listAgents(),
      () => peerRoster(activePeer()?.sessionId),
    ),
  );

  // ---- SendMessage tool ----

  type SendOutcome = Exclude<DeliverOutcome, false> | "not-found" | "failed";
  // A refusal is a failed tool result: inside codemode a non-error result resolves instead of rejecting, so a
  // not-found or refused SendMessage would end the script as a success and the model would never learn. `sendOutcome`
  // stays for the renderer's colour. The nested twin answers its refusals this way too.
  const sendResult = (msg: string, sendOutcome: SendOutcome) => ({
    ...textResult(msg, { sendOutcome }),
    isError: sendOutcome === "not-found" || sendOutcome === "failed",
  });

  registerParentTool(defineTool({
    name: SUBAGENT_TOOL_NAMES.SEND_MESSAGE,
    label: "SendMessage",
    description: SEND_MESSAGE_TOOL.description,
    promptSnippet: SEND_MESSAGE_TOOL.snippet,
    parameters: SEND_MESSAGE_TOOL.parameters,

    renderCall(args, theme, context) {
      const a = (args ?? {}) as { to?: unknown; message?: unknown };
      const agentId = typeof a.to === "string" ? a.to : "";
      const raw = typeof a.message === "string" ? a.message : "";
      const state = context.state as { sendDesc?: string };

      // Freeze the first resolved description so record eviction cannot flip the row.
      if (!state.sendDesc && agentId) {
        // Resolve, like every other path that takes a caller's id: a row keyed by the 8
        // characters the transcript prints must still freeze the agent's description.
        const resolved = manager.resolveRecord(agentId);
        const desc = toSingleLine(resolved && "record" in resolved ? resolved.record.description : undefined);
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

    execute: async (_toolCallId, params) => {
      const target = await resolveAddress(params.to, {
        records: manager.listAgents(),
        sender: "main",
        peers: await listPeers(),
        refresh: () => listPeers({ refresh: true }),
        selfSessionId: activePeer()?.sessionId,
      });
      if (target.kind === "peer") {
        // Local agents were asked first, so a peer is only ever the fall-through or a forced "session:" address.
        const outcome = await sendToPeer(target.peer, params.message);
        return sendResult(outcome.text, outcome.ok ? "delivered" : "failed");
      }
      if (target.kind === "wildcard") {
        if (target.targets.length === 0) {
          return sendResult(wildcardNoMatchText(params.to, manager.listAgents()), "not-found");
        }
        // Sequential, in listAgents() order; every wildcard delivery refuses to resume, so a target that settled
        // since the snapshot is reported, never reopened.
        const results: BroadcastResult[] = [];
        for (const record of target.targets) {
          const outcome = await manager.steer(record.id, params.message, {
            from: MAIN_SENDER,
            sender: "main",
            allowResume: false,
          });
          results.push({ record, outcome, reason: outcome === false ? manager.refusalOf(record.id) : undefined });
        }
        const broadcast = broadcastText(results);
        return sendResult(broadcast.text, broadcast.isError ? "failed" : "delivered");
      }
      // "main" is refused by the resolver itself, so no send path here answers for it twice.
      // An id in its adoption window has no record yet, but its input is parked, not lost.
      const adopting = target.kind === "refused" ? manager.adoptingIdsFor(params.to) : [];
      if (target.kind === "refused" && adopting.length === 0) return sendResult(target.reason, "not-found");
      if (adopting.length > 1) {
        return sendResult(
          `Agent id "${params.to}" matches ${adopting.length} agents handing over after a reload: ${adopting.map(shortAgentId).join(", ")}. Use more characters.`,
          "not-found",
        );
      }
      const record = target.kind === "agent" ? target.record : undefined;
      // An adopting id has no record to name yet; the resolved adopting id is the key its parked input answers to.
      const targetId = record?.id ?? adopting[0] ?? params.to;
      const { state: sendState, callbacks: sendCallbacks } = createActivityTracker(() => targetId, record?.effectiveMaxTurns);
      const outcome = await manager.steer(targetId, params.message, {
        from: MAIN_SENDER,
        sender: "main",
        callbacks: sendCallbacks,
      });
      if (outcome === false) return sendResult(deliveryText(targetId, false, manager.refusalOf(targetId)), "failed");
      const current = manager.getRecord(targetId);
      // A resumed run already has its session: seed the row's activity, as the Agent resume path did.
      if ((outcome === "resumed" || outcome === "resumedAfterCrash") && current?.session) {
        sendState.session = current.session;
        agentActivity.set(targetId, sendState);
      }
      // pi's restore warning for the reopen this delivery made, read once: the parent model has to
      // know its child woke on another model than the one its session asked for (#264).
      const modelFallback = outcome === "resumed" || outcome === "resumedAfterCrash" ? manager.modelFallbackOf(targetId) : undefined;
      const withFallback = (text: string): string => (modelFallback ? `${text}\nWarning: ${modelFallback}` : text);
      if (!current) return sendResult(withFallback(deliveryText(targetId, outcome)), outcome);
      const stateParts: string[] = [];
      const tokens = formatLifetimeTokens(current);
      if (tokens) stateParts.push(tokens);
      stateParts.push(`${current.toolUses} tool ${current.toolUses === 1 ? "use" : "uses"}`);
      const contextPercent = current.session ? getSessionContextPercent(current.session) : null;
      if (contextPercent !== null) stateParts.push(`context ${Math.round(contextPercent)}% full`);
      if (current.compactionCount) stateParts.push(`${current.compactionCount} compaction${current.compactionCount === 1 ? "" : "s"}`);
      return sendResult(withFallback(`${deliveryText(current.id, outcome)}\nCurrent state: ${stateParts.join(" · ")}`), outcome);
    },
  }));

  // ---- TaskStop tool ----

  // The same factory a subagent's twin registers: the definition is identical by construction, and only the caller
  // differs. Declared after SendMessage so the four orchestration tools keep the same relative order on both
  // surfaces.
  registerParentTool(
    createTaskStopTool({
      records: () => manager.listAgents(),
      caller: () => "main",
      adopting: (query) => manager.adoptingIdsFor(query),
      stop: (id, by) => manager.abort(id, "stop", by),
    }),
  );

  // ---- /agents interactive menu ----

  const projectAgentsDir = () => join(process.cwd(), ".pi", "agents");
  const workspaceAgentsDir = () => join(process.cwd(), ".agents", "agents");
  const personalAgentsDir = () => join(getAgentDir(), "agents");

  /** Find the file path of a custom agent by name, in discovery-precedence order (project, workspace, then global). */
  function findAgentFile(name: string): { path: string; location: "project" | "workspace" | "personal" } | undefined {
    const projectPath = join(projectAgentsDir(), `${name}.md`);
    if (existsSync(projectPath)) return { path: projectPath, location: "project" };
    const workspacePath = join(workspaceAgentsDir(), `${name}.md`);
    if (existsSync(workspacePath)) return { path: workspacePath, location: "workspace" };
    const personalPath = join(personalAgentsDir(), `${name}.md`);
    if (existsSync(personalPath)) return { path: personalPath, location: "personal" };
    return undefined;
  }

  function getModelLabel(type: string, registry?: ModelRegistry): string {
    return agentModelLabel(getAgentConfig(type)?.model, registry);
  }

  async function showAgentsMenu(ctx: ExtensionCommandContext) {
    reloadCustomAgents();
    const allNames = getAllTypes();

    // Build select options
    const options: string[] = [];

    // Running agents entry (only if there are active agents)
    const agents = manager.listAgents();
    if (agents.length > 0) {
      const running = agents.filter(a => a.status === "running" || a.status === "queued").length;
      const done = agents.filter(a => a.status === "completed" || a.status === "steered").length;
      options.push(`Running agents (${agents.length}) — ${running} running, ${done} done`);
    }

    // Agent types list
    if (allNames.length > 0) {
      options.push(`Agent types (${allNames.length})`);
    }

    // Scheduled jobs entry (always present when scheduler is active)
    if (scheduler.isActive()) {
      const jobCount = scheduler.list().length;
      options.push(`Scheduled jobs (${jobCount})`);
    }

    // Actions
    options.push("Create new agent");
    options.push("Settings");

    const noAgentsMsg = allNames.length === 0 && agents.length === 0
      ? "No agents found. Create specialized subagents that can be delegated to.\n\n" +
        "Each subagent has its own context window, custom system prompt, and specific tools.\n\n" +
        "Try creating: Code Reviewer, Security Auditor, Test Writer, or Documentation Writer.\n\n"
      : "";

    if (noAgentsMsg) {
      ctx.ui.notify(noAgentsMsg, "info");
    }

    const choice = await ctx.ui.select("Agents", options);
    if (!choice) return;

    if (choice.startsWith("Running agents (")) {
      await showRunningAgents(ctx);
      await showAgentsMenu(ctx);
    } else if (choice.startsWith("Agent types (")) {
      await showAllAgentsList(ctx);
      await showAgentsMenu(ctx);
    } else if (choice.startsWith("Scheduled jobs (")) {
      await showSchedulesMenu(ctx, scheduler);
      await showAgentsMenu(ctx);
    } else if (choice === "Create new agent") {
      await showCreateWizard(ctx);
    } else if (choice === "Settings") {
      await showSettings(ctx);
      await showAgentsMenu(ctx);
    }
  }

  async function showAllAgentsList(ctx: ExtensionCommandContext) {
    const allNames = getAllTypes();
    if (allNames.length === 0) {
      ctx.ui.notify("No agents.", "info");
      return;
    }

    // Source indicators: defaults unmarked, custom agents get • (project) or ◦ (global)
    // Disabled agents get ✕ prefix
    const sourceIndicator = (cfg: AgentConfig | undefined) => {
      const disabled = cfg?.enabled === false;
      if (cfg?.source === "project") return disabled ? "✕• " : "•  ";
      if (cfg?.source === "global") return disabled ? "✕◦ " : "◦  ";
      if (disabled) return "✕  ";
      return "   ";
    };

    // One row per agent (name in the left column, model on the right); the
    // full description renders below the highlighted row via SettingsList,
    // exactly like the Settings menu — so long descriptions never wrap the list.
    const items: SettingItem[] = allNames.map(name => {
      const cfg = getAgentConfig(name);
      const disabled = cfg?.enabled === false;
      const model = getModelLabel(name, ctx.modelRegistry);
      const displayName = toSingleLine(name);
      return {
        id: name,
        label: `${sourceIndicator(cfg)}${displayName}`,
        currentValue: toSingleLine(model),
        description: disabled ? "(disabled)" : toSingleLine(cfg?.description ?? name),
        // Single-value list so Enter "activates" the row (fires onChange with the
        // agent's id) without offering anything to actually cycle. The value is
        // the sanitized display copy: SettingsList copies values[0] back into
        // currentValue on activation, so a raw label would reappear.
        values: [toSingleLine(model)],
      };
    });

    const hasCustom = allNames.some(n => { const c = getAgentConfig(n); return c && !c.isDefault && c.enabled !== false; });
    const hasDisabled = allNames.some(n => getAgentConfig(n)?.enabled === false);
    const legendParts: string[] = [];
    if (hasCustom) legendParts.push("• = project  ◦ = global");
    if (hasDisabled) legendParts.push("✕ = disabled");

    const selected = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
      const slTheme = getSettingsListTheme();
      const list = new SettingsList(
        items,
        Math.min(items.length, 12),
        slTheme,
        id => done(id), // Enter/Space on a row → return that agent's name
        () => done(undefined), // Esc → cancel
      );
      const container = new Container();
      container.addChild(new Text("Agent types", 0, 0));
      if (legendParts.length) container.addChild(new Text(slTheme.hint(legendParts.join("  ")), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(list);
      return {
        render: (w: number) => container.render(w),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => list.handleInput?.(data),
      };
    });

    if (selected && getAgentConfig(selected)) {
      await showAgentDetail(ctx, selected);
      await showAllAgentsList(ctx);
    }
  }

  async function showRunningAgents(ctx: ExtensionCommandContext) {
    // Same tree order as FleetView (parents first, children indented); every nested record is listed.
    const rows = treeOrder(manager.listAgents(), () => true);
    if (rows.length === 0) {
      ctx.ui.notify("No agents.", "info");
      return;
    }

    const options = rows.map(({ record: a, depth }) => {
      const dn = toSingleLine(getDisplayName(a.type));
      const dur = formatDuration(a.startedAt, a.completedAt);
      return `${nestIndent(depth)}${dn} (${toSingleLine(a.description)}) · ${a.toolUses} tools · ${toSingleLine(a.status)} · ${dur}`;
    });

    const choice = await ctx.ui.select("Running agents", options);
    if (!choice) return;

    // Find the selected agent by matching the option index
    const idx = options.indexOf(choice);
    if (idx < 0) return;
    const record = rows[idx].record;

    await viewAgentConversation(ctx, record);
    // Back-navigation: re-show the list
    await showRunningAgents(ctx);
  }

  async function viewAgentConversation(ctx: ExtensionCommandContext, record: AgentRecord) {
    const session = record.session ?? manager.settledTranscript(record.id);
    if (!session) {
      ctx.ui.notify(`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`, "info");
      return;
    }

    const { ConversationViewer, VIEWPORT_HEIGHT_PCT } = await import("./ui/conversation-viewer.js");
    const activity = agentActivity.get(record.id);

    await ctx.ui.custom<undefined>(
      (tui, theme, keybindings, done) => {
        return new ConversationViewer(tui, session, record, activity, theme, done, () => {
          if (manager.abort(record.id)) {
            ctx.ui.notify(`Stopped "${toSingleLine(record.description)}".`, "info");
          }
        }, keybindings, (message: string) => {
          void manager.steer(record.id, message).then((outcome) => ctx.ui.notify(deliveryText(record.id, outcome, manager.refusalOf(record.id)), outcome === false ? "warning" : "info"));
        }, showCost);
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "90%", maxHeight: `${VIEWPORT_HEIGHT_PCT}%` },
      },
    );
  }

  async function showAgentDetail(ctx: ExtensionCommandContext, name: string) {
    const cfg = getAgentConfig(name);
    if (!cfg) {
      ctx.ui.notify(`Agent config not found for "${toSingleLine(name)}".`, "warning");
      return;
    }

    const file = findAgentFile(name);
    const isDefault = cfg.isDefault === true;
    const disabled = cfg.enabled === false;

    let menuOptions: string[];
    if (disabled && file) {
      // Disabled agent with a file — offer Enable
      menuOptions = isDefault
        ? ["Enable", "Edit", "Reset to default", "Delete", "Back"]
        : ["Enable", "Edit", "Delete", "Back"];
    } else if (isDefault && !file) {
      // Default agent with no .md override
      menuOptions = ["Eject (export as .md)", "Disable", "Back"];
    } else if (isDefault && file) {
      // Default agent with .md override (ejected)
      menuOptions = ["Edit", "Disable", "Reset to default", "Delete", "Back"];
    } else {
      // User-defined agent
      menuOptions = ["Edit", "Disable", "Delete", "Back"];
    }

    const choice = await ctx.ui.select(toSingleLine(name), menuOptions);
    if (!choice || choice === "Back") return;

    if (choice === "Edit" && file) {
      const content = readFileSync(file.path, "utf-8");
      const edited = await ctx.ui.editor(`Edit ${toSingleLine(name)}`, content);
      if (edited !== undefined && edited !== content) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(file.path, edited, "utf-8");
        reloadCustomAgents();
        ctx.ui.notify(`Updated ${toSingleLine(file.path)}`, "info");
      }
    } else if (choice === "Delete") {
      if (file) {
        const confirmed = await ctx.ui.confirm("Delete agent", `Delete ${toSingleLine(name)} from ${file.location} (${toSingleLine(file.path)})?`);
        if (confirmed) {
          unlinkSync(file.path);
          reloadCustomAgents();
          ctx.ui.notify(`Deleted ${toSingleLine(file.path)}`, "info");
        }
      }
    } else if (choice === "Reset to default" && file) {
      const confirmed = await ctx.ui.confirm("Reset to default", `Delete override ${toSingleLine(file.path)} and restore embedded default?`);
      if (confirmed) {
        unlinkSync(file.path);
        reloadCustomAgents();
        ctx.ui.notify(`Restored default ${toSingleLine(name)}`, "info");
      }
    } else if (choice.startsWith("Eject")) {
      await ejectAgent(ctx, name, cfg);
    } else if (choice === "Disable") {
      await disableAgent(ctx, name);
    } else if (choice === "Enable") {
      await enableAgent(ctx, name);
    }
  }

  /** Eject a default agent: write its embedded config as a .md file. */
  async function ejectAgent(ctx: ExtensionCommandContext, name: string, cfg: AgentConfig) {
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${toSingleLine(targetPath)} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    // Build the .md file content
    const fmFields: string[] = [];
    fmFields.push(`description: ${JSON.stringify(cfg.description)}`);
    if (cfg.displayName) fmFields.push(`display_name: ${cfg.displayName}`);
    fmFields.push(`tools: ${cfg.builtinToolNames?.join(", ") || "all"}`);
    if (cfg.model) fmFields.push(`model: ${cfg.model}`);
    if (cfg.thinking) fmFields.push(`thinking: ${cfg.thinking}`);
    if (cfg.maxTurns) fmFields.push(`max_turns: ${cfg.maxTurns}`);
    fmFields.push(`prompt_mode: ${cfg.promptMode}`);
    if (cfg.extensions === false) fmFields.push("extensions: false");
    else if (Array.isArray(cfg.extensions)) fmFields.push(`extensions: ${cfg.extensions.join(", ")}`);
    if (cfg.excludeExtensions?.length) fmFields.push(`exclude_extensions: ${cfg.excludeExtensions.join(", ")}`);
    if (cfg.skills === false) fmFields.push("skills: false");
    else if (Array.isArray(cfg.skills)) fmFields.push(`skills: ${cfg.skills.join(", ")}`);
    if (cfg.disallowedTools?.length) fmFields.push(`disallowed_tools: ${cfg.disallowedTools.join(", ")}`);
    if (cfg.inheritContext) fmFields.push("inherit_context: true");
    if (cfg.memory) fmFields.push(`memory: ${cfg.memory}`);
    if (cfg.isolation) fmFields.push(`isolation: ${cfg.isolation}`);
    if (cfg.allowedSubagents !== undefined) {
      fmFields.push(`allowed_subagents: ${cfg.allowedSubagents === "all" ? "all" : cfg.allowedSubagents.join(", ")}`);
    }
    if (cfg.maxSubagentDepth !== undefined) fmFields.push(`max_subagent_depth: ${cfg.maxSubagentDepth}`);

    const content = `---\n${fmFields.join("\n")}\n---\n\n${cfg.systemPrompt}\n`;

    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, content, "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Ejected ${toSingleLine(name)} to ${toSingleLine(targetPath)}`, "info");
  }

  /** Disable an agent: set enabled: false in its .md file, or create a stub for built-in defaults. */
  async function disableAgent(ctx: ExtensionCommandContext, name: string) {
    const file = findAgentFile(name);
    if (file) {
      // Existing file — set enabled: false in frontmatter (idempotent)
      const content = readFileSync(file.path, "utf-8");
      if (content.includes("\nenabled: false\n")) {
        ctx.ui.notify(`${toSingleLine(name)} is already disabled.`, "info");
        return;
      }
      const updated = content.replace(/^---\n/, "---\nenabled: false\n");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(file.path, updated, "utf-8");
      reloadCustomAgents();
      ctx.ui.notify(`Disabled ${toSingleLine(name)} (${toSingleLine(file.path)})`, "info");
      return;
    }

    // No file (built-in default) — create a stub
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, "---\nenabled: false\n---\n", "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Disabled ${toSingleLine(name)} (${toSingleLine(targetPath)})`, "info");
  }

  /** Enable a disabled agent by removing enabled: false from its frontmatter. */
  async function enableAgent(ctx: ExtensionCommandContext, name: string) {
    const file = findAgentFile(name);
    if (!file) return;

    const content = readFileSync(file.path, "utf-8");
    const updated = content.replace(/^(---\n)enabled: false\n/, "$1");
    const { writeFileSync } = await import("node:fs");

    // If the file was just a stub ("---\n---\n"), delete it to restore the built-in default
    if (updated.trim() === "---\n---" || updated.trim() === "---\n---\n") {
      unlinkSync(file.path);
      reloadCustomAgents();
      ctx.ui.notify(`Enabled ${toSingleLine(name)} (removed ${toSingleLine(file.path)})`, "info");
    } else {
      writeFileSync(file.path, updated, "utf-8");
      reloadCustomAgents();
      ctx.ui.notify(`Enabled ${toSingleLine(name)} (${toSingleLine(file.path)})`, "info");
    }
  }

  async function showCreateWizard(ctx: ExtensionCommandContext) {
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();

    const method = await ctx.ui.select("Creation method", [
      "Generate with Claude (recommended)",
      "Manual configuration",
    ]);
    if (!method) return;

    if (method.startsWith("Generate")) {
      await showGenerateWizard(ctx, targetDir);
    } else {
      await showManualWizard(ctx, targetDir);
    }
  }

  async function showGenerateWizard(ctx: ExtensionCommandContext, targetDir: string) {
    // The generator is the extension's own spawn of general-purpose, outside
    // `resolveSpawnType` (see below), so the fallback policy never sees it: with a
    // registered-but-disabled general-purpose it would build exactly the hybrid
    // #142 is about — that file's prompt and model on the all-tools tier. Refuse
    // here rather than being the one route that still runs it.

    const gpProblem = implicitFallbackProblem();
    if (gpProblem !== undefined) {
      ctx.ui.notify(
        `Cannot generate agents: general-purpose is ${gpProblem}. ` +
          `Keep exactly one enabled "general-purpose" agent and try again.`,
        "warning",
      );
      return;
    }
    const description = await ctx.ui.input("Describe what this agent should do");
    if (!description) return;

    const name = await ctx.ui.input("Agent name (filename, no spaces)");
    if (!name) return;

    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${toSingleLine(targetPath)} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    ctx.ui.notify("Generating agent definition...", "info");

    const generatePrompt = `Create a custom pi sub-agent definition file based on this description: "${description}"

Write a markdown file to: ${targetPath}

The file format is a markdown file with YAML frontmatter and a system prompt body:

\`\`\`markdown
---
description: <one-line description shown in UI>
tools: <comma-separated built-in tools: read, bash, edit, write, grep, find, ls. Use "none" for no tools. Omit for all tools>
model: <optional model as "provider/modelId", e.g. "anthropic/claude-haiku-4-5". Omit to use pi's settings default>
thinking: <optional thinking level: ${THINKING_LEVELS.join(", ")}. Omit to use pi's settings default resolution>
max_turns: <optional max agentic turns. 0 or omit for unlimited (default)>
prompt_mode: <"replace" (body IS the full system prompt) or "append" (body is appended to default prompt). Default: replace>
extensions: <true (inherit all MCP/extension tools), false (none), or comma-separated names. Default: true>
skills: <true (inherit all), false (none), or comma-separated skill names to preload into prompt. Default: true>
disallowed_tools: <comma-separated tool names to block, even if otherwise available. Omit for none>
inherit_context: <true to fork the parent conversation into the agent: the child is pi's own fork of this session, so it sees the chat history with its tool calls and results and its first request repeats the parent's prefix (the provider cache hits). Default: false. Only for a child that would get the parent's tools and prompt: it is refused for a child at the depth cap, an agent with its own tools: or prompt, and a worktree or different cwd.>
memory: <"user" (global), "project" (per-project), or "local" (gitignored per-project) for persistent memory. Omit for none>${
      // Offering the field on a project that turned worktrees off would bake a
      // request that is refused at spawn time into a file that outlives the
      // session. Built per invocation, so this read is live.
      isWorktreeIsolationEnabled()
        ? `\nisolation: <"worktree" to run in isolated git worktree; "off" to refuse one even when the caller asks. Omit for normal>`
        : ""
    }
allowed_subagents: <"all", a comma-separated list of agent types this agent may delegate to, or omit for no nested delegation>
max_subagent_depth: <optional per-agent nesting cap; can only lower the project's maxSubagentDepth>
---

<system prompt body — instructions for the agent>
\`\`\`

Guidelines for choosing settings:
- For read-only tasks (review, analysis): tools: read, bash, grep, find, ls
- For code modification tasks: include edit, write
- Use prompt_mode: append if the agent should keep the default system prompt and add specialization on top
- Use prompt_mode: replace for fully custom agents with their own personality/instructions
- Set inherit_context: true only if the agent needs the parent's conversation (tool calls and results included) and would keep the parent's tools and prompt; a restricted tools: list or its own prompt makes the call refused. It runs on the parent's model and thinking level unless the agent pins them; a model: pin resolves its own thinking level too, as a non-fork spawn does
- To keep an agent hermetic (no MCP/extension tools, no skills), set extensions: false and skills: false, and omit allowed_subagents
- Only include frontmatter fields that differ from defaults — omit fields where the default is fine

Write the file using the write tool. Only write the file, nothing else.`;

    let id: string;
    try {
      // Deliberately outside `resolveSpawnType`: this is the extension's own
      // generator, not a caller-supplied spawn, and it wants the all-tools tier.
      // Routing it through `fallbackSubagent: none` would break the wizard for
      // users who opted into strict dispatch.
      id = manager.spawn(pi, ctx, "general-purpose", generatePrompt, {
        description: `Generate ${name} agent`,
        maxTurns: WIZARD_MAX_TURNS,
      });
    } catch (err) {
      ctx.ui.notify(`Generation failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
      return;
    }
    const record = manager.getRecord(id)!;
    // Stop polling when the record settles (stopped/error) or leaves the
    // manager entirely — dispose() clears the map without touching the
    // status, so the identity check keeps this from spinning forever.
    while (manager.getRecord(id) === record && record.status === "queued") {
      await new Promise((r) => setTimeout(r, WIZARD_QUEUE_POLL_MS));
    }
    // The record left the manager without settling (a dispose() that clears
    // the map without aborting first): the run never started, so report the
    // cancellation instead of toasting a completed-then-missing file. Real
    // teardown aborts before it disposes — this keeps a dispose-without-abort
    // eviction from falling through to the created/not-created toast.
    if (manager.getRecord(id) !== record) {
      ctx.ui.notify("Generation cancelled.", "info");
      return;
    }
    await record.promise;                       // undefined when stopped-while-queued → resolves
    if (record.status === "error") { ctx.ui.notify(`Generation failed: ${toSingleLine(record.error)}`, "warning"); return; }
    if (record.status === "stopped") { ctx.ui.notify("Generation cancelled.", "info"); return; }

    reloadCustomAgents();

    if (existsSync(targetPath)) {
      ctx.ui.notify(`Created ${toSingleLine(targetPath)}`, "info");
    } else {
      ctx.ui.notify("Agent generation completed but file was not created. Check the agent output.", "warning");
    }
  }

  async function showManualWizard(ctx: ExtensionCommandContext, targetDir: string) {
    // 1. Name
    const name = await ctx.ui.input("Agent name (filename, no spaces)");
    if (!name) return;

    // 2. Description
    const description = await ctx.ui.input("Description (one line)");
    if (!description) return;

    // 3. Tools
    const toolChoice = await ctx.ui.select("Tools", ["all", "none", "read-only (read, bash, grep, find, ls)", "custom..."]);
    if (!toolChoice) return;

    let tools: string;
    if (toolChoice === "all") {
      tools = BUILTIN_TOOL_NAMES.join(", ");
    } else if (toolChoice === "none") {
      tools = "none";
    } else if (toolChoice.startsWith("read-only")) {
      tools = "read, bash, grep, find, ls";
    } else {
      const customTools = await ctx.ui.input("Tools (comma-separated)", BUILTIN_TOOL_NAMES.join(", "));
      if (!customTools) return;
      tools = customTools;
    }

    // 4. Model
    const modelChoice = await ctx.ui.select("Model", [
      "settings default",
      "haiku",
      "sonnet",
      "opus",
      "custom...",
    ]);
    if (!modelChoice) return;

    let modelLine = "";
    if (modelChoice === "haiku") modelLine = "\nmodel: anthropic/claude-haiku-4-5";
    else if (modelChoice === "sonnet") modelLine = "\nmodel: anthropic/claude-sonnet-4-6";
    else if (modelChoice === "opus") modelLine = "\nmodel: anthropic/claude-opus-4-6";
    else if (modelChoice === "custom...") {
      const customModel = await ctx.ui.input("Model (provider/modelId)");
      if (customModel) modelLine = `\nmodel: ${customModel}`;
    }

    // 5. Thinking
    // "settings default" is a UI-only pseudo-choice (omit the field); the rest mirror pi.
    const thinkingChoice = await ctx.ui.select("Thinking level", ["settings default", ...THINKING_LEVELS]);
    if (!thinkingChoice) return;

    let thinkingLine = "";
    if (thinkingChoice !== "settings default") thinkingLine = `\nthinking: ${thinkingChoice}`;

    // 6. System prompt
    const systemPrompt = await ctx.ui.editor("System prompt", "");
    if (systemPrompt === undefined) return;

    // Build the file
    const content = `---
description: ${description}
tools: ${tools}${modelLine}${thinkingLine}
prompt_mode: replace
---

${systemPrompt}
`;

    mkdirSync(targetDir, { recursive: true });
    const targetPath = join(targetDir, `${name}.md`);

    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${toSingleLine(targetPath)} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, content, "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Created ${toSingleLine(targetPath)}`, "info");
  }

  function snapshotSettings(): SubagentsSettings {
    return {
      maxConcurrent: manager.getMaxConcurrent(),
      evictAfterMinutes: manager.getEvictAfterMinutes(),
      // 0 = unlimited — per SubagentsSettings.defaultMaxTurns docstring and
      // normalizeMaxTurns() in agent-runner.ts (which maps 0 → undefined).
      defaultMaxTurns: getDefaultMaxTurns() ?? 0,
      graceTurns: getGraceTurns(),
      maxSubagentDepth: getMaxSubagentDepth(),
      schedulingEnabled: isSchedulingEnabled(),
      scopeModels: isScopeModelsEnabled(),
      strictAgentFiles: isStrictAgentFilesEnabled(),
      failurePreviewMaxChars,
      disableDefaultAgents: isDefaultsDisabled(),
      toolDescriptionMode: getToolDescriptionMode(),
      worktreeIsolation: isWorktreeIsolationEnabled(),
      // Deliberately NOT `?? "general-purpose"`: every settings change writes the
      // whole snapshot, and materializing the implicit default would turn it into
      // explicit configuration — which then fails loudly if general-purpose later
      // goes away. undefined is dropped by JSON.stringify.
      fallbackSubagent: getFallbackSubagent(),
      showCost: isShowCostEnabled(),
      showModel: isShowModelEnabled(),
      programStatus: isProgramStatusEnabled(),
      // Same implicit-default rule as fallbackSubagent: absent means shipped defaults, and a menu
      // save must not materialize them — or a hand-edited value must not be rewritten away.
      ...(fleetKeysConfig ? { fleetKeys: fleetKeysConfig } : {}),
    };
  }

  const NUMERIC_IDS = new Set(["maxConcurrent", "evictAfterMinutes", "defaultMaxTurns", "graceTurns", "maxSubagentDepth", "failurePreviewMaxChars"]);

  async function showSettings(ctx: ExtensionCommandContext) {
    function buildItems(): SettingItem[] {
      const mc = manager.getMaxConcurrent();
      const ev = manager.getEvictAfterMinutes();
      const dmt = getDefaultMaxTurns() ?? 0;
      const gt = getGraceTurns();
      const msd = getMaxSubagentDepth();
      // Label what unset actually does — it targets general-purpose even when
      // that is unregistered (the permissive hardcoded tier), so showing "none"
      // there would advertise strict dispatch for the most permissive state.
      // `values` still offers only resolvable targets, so the user cannot
      // persist a fallback that would hard-error on every dispatch.
      // The row must never show a value that is absent from `values`: pi-tui's
      // cycle handler computes `values.indexOf(currentValue)` and writes
      // `values[0]` on -1, so a missing current value turns one Enter into a
      // silent rewrite to whatever happens to be first — a custom agent, once the
      // defaults are disabled. Including the current value makes Enter mean
      // "cycle from what is shown", which is what every other row means.
      const fallback = fallbackRow(getFallbackSubagent(), getAvailableTypes(), NO_FALLBACK, isFallbackResolvable);
      const fallbackValue = fallback.value;
      const fallbackValues = fallback.values;
      const fallbackUnresolvable = fallback.unresolvable;

      return [
        {
          id: "maxConcurrent",
          label: "Max concurrency",
          description: "Max concurrent background agents (Enter to type)",
          currentValue: String(mc),
          values: [String(mc)],
        },
        {
          id: "evictAfterMinutes",
          label: "Evict after minutes",
          description: "Minutes a settled run stays resumable before its record is removed (Enter to type)",
          currentValue: String(ev),
          values: [String(ev)],
        },
        {
          id: "defaultMaxTurns",
          label: "Default max turns",
          description: "Default max turns before wrap-up (0 = unlimited, Enter to type)",
          currentValue: String(dmt),
          values: [String(dmt)],
        },
        {
          id: "graceTurns",
          label: "Grace turns",
          description: "Grace turns after wrap-up steer (Enter to type)",
          currentValue: String(gt),
          values: [String(gt)],
        },
        {
          id: "maxSubagentDepth",
          label: "Nested depth",
          description: "Hard cap on nested delegation — main is 0, its subagents 1 (0/1 = nesting off, Enter to type)",
          currentValue: String(msd),
          values: [String(msd)],
        },
        {
          id: "schedulingEnabled",
          label: "Scheduling",
          description: "Schedule subagent feature (off removes `schedule` param from Agent tool spec on next pi session)",
          currentValue: isSchedulingEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "scopeModels",
          label: "Scope models",
          description: "Validate subagent models against scoped models (/scoped-models)",
          currentValue: isScopeModelsEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "strictAgentFiles",
          label: "Strict agent files",
          description: "Fail startup on an unreadable/unparseable agent .md instead of skipping it with a warning",
          currentValue: isStrictAgentFilesEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "failurePreviewMaxChars",
          label: "Failure preview max chars",
          description: "Max chars for failure preview before truncation (Enter to type)",
          currentValue: String(failurePreviewMaxChars),
          values: [String(failurePreviewMaxChars)],
        },
        {
          id: "disableDefaultAgents",
          label: "Disable defaults",
          description: "Hide built-in agents (general-purpose, Explore, Plan) — custom agents are unaffected",
          currentValue: isDefaultsDisabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "worktreeIsolation",
          label: "Worktree isolation",
          description:
            "Allow isolation: worktree to copy the repo. Off refuses worktrees on every path immediately — for repos where a copy costs too much time or disk — and drops the `isolation` param from the Agent tool spec on next pi session.",
          currentValue: isWorktreeIsolationEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "fallbackSubagent",
          label: "Fallback agent",
          description:
            `Agent used when subagent_type is unknown, disabled, or ambiguous; "${NO_FALLBACK}" rejects the call instead (strict dispatch)` +
            (fallbackUnresolvable
              ? " — currently unresolvable: that agent is deleted, disabled, or a default with Disable defaults on, so unknown types are refused"
              : ""),
          currentValue: fallbackValue,
          values: fallbackValues,
        },
        {
          id: "showCost",
          label: "Show cost",
          description:
            "Show an estimated `~$0.0042` beside subagent token counts in FleetView, conversation viewer, results and notifications. Priced by pi from the model's rates — omitted entirely for a model it has no rates for.",
          currentValue: isShowCostEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "showModel",
          label: "Show model",
          description:
            "Name the model driving each agent, and the thinking level it is running at, on FleetView's running rows. The conversation viewer shows the pair either way — this adds it to FleetView, where the row is already dense.",
          currentValue: isShowModelEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "programStatus",
          label: "Program status",
          description:
            "Report each subagent to the terminal as an OSC 7501 child record (Program Status Protocol), so a supporting terminal lists `subagents/<id>` rows beside pi's own session status. Applied live; turning it off clears the rows.",
          currentValue: isProgramStatusEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "toolDescriptionMode",
          label: "Tool description",
          description: "Agent tool description sent to the LLM: full (rich, default), compact (~75% fewer tokens, for small/local models), or custom (.pi/agent-tool-description.md with {{placeholders}})",
          currentValue: getToolDescriptionMode(),
          values: ["full", "compact", "custom"],
        },
      ];
    }

    function applyValue(id: string, value: string) {
      if (id === "maxConcurrent") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          manager.setMaxConcurrent(n);
          notifyApplied(ctx, `Max concurrency set to ${n}`);
        }
      } else if (id === "evictAfterMinutes") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          manager.setEvictAfterMinutes(n);
          notifyApplied(ctx, `Evict after minutes set to ${n}`);
        }
      } else if (id === "defaultMaxTurns") {
        const n = parseInt(value, 10);
        if (n === 0) {
          setDefaultMaxTurns(undefined);
          notifyApplied(ctx, "Default max turns set to unlimited");
        } else if (n >= 1) {
          setDefaultMaxTurns(n);
          notifyApplied(ctx, `Default max turns set to ${n}`);
        }
      } else if (id === "graceTurns") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          setGraceTurns(n);
          notifyApplied(ctx, `Grace turns set to ${n}`);
        }
      } else if (id === "maxSubagentDepth") {
        const n = parseInt(value, 10);
        if (n >= 0) {
          setMaxSubagentDepth(n);
          notifyApplied(
            ctx,
            n <= 1
              ? "Nested delegation disabled"
              : `Nested depth set to ${n}. Applies to agents started from now on.`,
          );
        }
      } else if (id === "schedulingEnabled") {
        const enabled = value === "on";
        if (enabled === isSchedulingEnabled()) {
          ctx.ui.notify(`Scheduling already ${enabled ? "enabled" : "disabled"}.`, "info");
        } else {
          setSchedulingEnabled(enabled);
          if (!enabled) scheduler.stop();  // immediate kill — outstanding fires stop ticking
          notifyApplied(
            ctx,
            `Scheduling ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`,
          );
        }
      } else if (id === "scopeModels") {
        const enabled = value === "on";
        setScopeModelsEnabled(enabled);
        notifyApplied(ctx, `Scope models ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "strictAgentFiles") {
        const enabled = value === "on";
        setStrictAgentFiles(enabled);
        notifyApplied(ctx, `Strict agent files ${enabled ? "enabled" : "disabled"}. Takes effect on next pi session.`);
      } else if (id === "worktreeIsolation") {
        const enabled = value === "on";
        setWorktreeIsolationEnabled(enabled);
        // The refusal is live, but the tool schema is built at registration, so
        // the isolation parameter only appears/disappears next session.
        notifyApplied(
          ctx,
          `Worktree isolation ${enabled ? "enabled" : "disabled"}. Tool parameter updates on next pi session.`,
        );
      } else if (id === "fallbackSubagent") {
        // The row's value list is built when the menu opens, so a toggle in the
        // same menu (Disable defaults) can leave it stale. Persisting a fallback
        // that dispatch would then refuse is the one outcome to avoid: keep the
        // current value and say why, rather than writing a broken one.
        if (fallbackRow(value, getAvailableTypes(), NO_FALLBACK, isFallbackResolvable).unresolvable) {
          // pi-tui has already written the refused value into the row, so put the
          // real one back or the next Enter cycles past a value the user can no
          // longer select.
          list?.updateValue("fallbackSubagent", getFallbackSubagent() ?? IMPLICIT_FALLBACK);
          ctx.ui.notify(`Agent "${value}" is not available — fallback unchanged.`, "warning");
          return;
        }
        setFallbackSubagent(value);
        notifyApplied(
          ctx,
          value === NO_FALLBACK
            ? "Unknown or disabled agent types will now be rejected"
            : `Unknown agent types will fall back to ${value}`,
        );
      } else if (id === "failurePreviewMaxChars") {
        const n = parseInt(value, 10);
        if (n >= 1 && n <= FAILURE_PREVIEW_MAX_CHARS_CEILING) {
          setFailurePreviewMaxChars(n);
          notifyApplied(ctx, `Failure preview max chars set to ${n}`);
        }
      } else if (id === "disableDefaultAgents") {
        const enabled = value === "on";
        // The setter re-registers the registry itself, so the next spawn already
        // sees the toggle; this applier only has to report what it orphaned.
        setDisableDefaultAgents(enabled);
        const fallback = getFallbackSubagent() ?? IMPLICIT_FALLBACK;
        const orphaned = fallbackRow(getFallbackSubagent(), getAvailableTypes(), NO_FALLBACK, isFallbackResolvable)
          .unresolvable;
        notifyApplied(
          ctx,
          `Default agents ${enabled ? "disabled" : "enabled"}. Tool spec change takes effect on next pi session.` +
            (orphaned
              ? ` Fallback agent "${fallback}" no longer resolves — unknown agent types will be refused until it is changed.`
              : ""),
        );
      } else if (id === "toolDescriptionMode") {
        setToolDescriptionMode(value as ToolDescriptionMode);
        notifyApplied(ctx, `Tool description set to ${value}. Takes effect on next pi session.`);
      } else if (id === "showCost") {
        const enabled = value === "on";
        setShowCost(enabled);
        notifyApplied(ctx, `Cost display ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "showModel") {
        const enabled = value === "on";
        setShowModel(enabled);
        notifyApplied(ctx, `Model display ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "programStatus") {
        const enabled = value === "on";
        setProgramStatus(enabled);
        notifyApplied(ctx, `Program status reporting ${enabled ? "enabled" : "disabled"}`);
      }
    }

    let list: SettingsList | undefined;
    // Track current selection index directly (SettingsList doesn't expose it).
    // Updated on arrow keys so Enter knows which field is selected immediately.
    let currentIndex = 0;

    const result = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
      const items = buildItems();

      list = new SettingsList(
        items,
        items.length + 2,
        getSettingsListTheme(),
        (id, newValue) => {
          applyValue(id, newValue);
        },
        () => done(undefined as undefined),
      );

      const container = new Container();
      container.addChild(new Text("⚙  Subagent Settings", 0, 0));
      container.addChild(new Spacer(1));
      if (list) container.addChild(list);

      return {
        render: (w: number) => container.render(w),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => {
          // Track navigation so Enter knows the current field
          if (matchesKey(data, "up")) {
            currentIndex = Math.max(0, currentIndex - 1);
          } else if (matchesKey(data, "down")) {
            currentIndex = Math.min(items.length - 1, currentIndex + 1);
          }

          // Enter on numeric field → close and prompt for typed input
          if (matchesKey(data, Key.enter) && NUMERIC_IDS.has(items[currentIndex].id)) {
            done(items[currentIndex].id);
            return;
          }
          list?.handleInput?.(data);
        },
      };
    });

    // If a numeric field ID was returned, prompt for typed input
    if (result && NUMERIC_IDS.has(result)) {
      const numericPrompt: Record<string, { current: string; label: string }> = {
        maxConcurrent: { current: String(manager.getMaxConcurrent()), label: "Max concurrency (1+)" },
        evictAfterMinutes: { current: String(manager.getEvictAfterMinutes()), label: "Evict after minutes (1+)" },
        defaultMaxTurns: { current: String(getDefaultMaxTurns() ?? 0), label: "Default max turns (0 = unlimited)" },
        graceTurns: { current: String(getGraceTurns()), label: "Grace turns (1+)" },
        maxSubagentDepth: { current: String(getMaxSubagentDepth()), label: "Nested depth (0/1 = nesting off)" },
        failurePreviewMaxChars: { current: String(failurePreviewMaxChars), label: "Failure preview max chars (1+)" },
      };
      const { current, label } = numericPrompt[result];

      // Loop until user enters a valid integer or cancels (Esc / null).
      // Silently trims whitespace; rejects non-numeric input by re-prompting.
      let input: string | undefined = await ctx.ui.input(label, current);
      while (input != null) {
        const trimmed = input.trim();
        const n = Number(trimmed);
        if (trimmed !== "" && Number.isInteger(n)) {
          applyValue(result, String(n));
          await showSettings(ctx);
          return;
        }
        // Invalid — re-prompt with the user's last entry so they can edit it
        input = await ctx.ui.input(label, trimmed);
      }
    }
  }

  // Persist the current snapshot, emit `subagents:settings_changed`, and surface
  // the right toast. Successful saves show info; persistence failures downgrade
  // to warning so users aren't silently reverted on restart. Event fires regardless
  // of outcome so listeners see the in-memory change.
  function notifyApplied(ctx: ExtensionCommandContext, successMsg: string) {
    const { message, level } = saveAndEmitChanged(
      snapshotSettings(),
      successMsg,
      (event, payload) => pi.events.emit(event, payload),
    );
    ctx.ui.notify(message, level);
  }

  // Root only: a child that gains a real `ctx.ui` (the per-child proxy) could otherwise have its
  // own `/agents` open the host's menu and mutate process-global settings.
  if (isRoot) {
    pi.registerCommand("agents", {
      description: "Manage agents",
      handler: async (_args, ctx) => { await showAgentsMenu(ctx); },
    });
  }

  // ---- Agent profile: /agent, ctrl+space and the editor label (#265) ----

  /** The foreign-editor warning, once per activation. */
  let editorOwnerWarned = false;
  /** Every main-session apply goes through here: the session_start restore, `/agent`, the picker and ctrl+space. */
  const mainApplies = new ApplyQueue();

  /**
   * Root session_start: back to `default`, then the labelled editor
   * (pi clears custom editors on extension reset and reload, so every start reinstalls it), then the
   * pick this session file last persisted. A restore that cannot apply whole says so and applies nothing.
   *
   * `/reload` keeps the same session, so its model, thinking and scope survived it — pi's own `/reload`
   * never changes the model. Only the name comes back there; nothing is written, and a model the user
   * switched to before the reload stays (the label says `(custom)`). Every other start replays the pick
   * as the scope write and the name alone: pi restores the model and thinking level from the session
   * file itself, so the restore writing either could only override the user's own later state.
   *
   * The editor slot is one per pi: an editor another extension installed is never replaced. The label
   * is then hidden, said once per activation; `/agent` and ctrl+space do not need it.
   */
  async function startProfile(profile: MainProfile, ctx: ExtensionContext, reason: SessionStartEvent["reason"]): Promise<void> {
    profile.reset();
    if (ctx.mode === "tui" && ctx.hasUI) {
      const current = ctx.ui.getEditorComponent();
      if (current && !isProfileEditorFactory(current)) {
        if (!editorOwnerWarned) {
          editorOwnerWarned = true;
          ctx.ui.notify("Another extension owns the prompt editor: the agent profile label is hidden. /agent and ctrl+space still work.", "warning");
        }
      } else {
        ctx.ui.setEditorComponent(markProfileEditorFactory((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) =>
          new ProfileEditor(tui, theme, keybindings, () => profile.label(), (text) => ctx.ui.theme.fg("dim", text), { embedWorkingStatus: true })));
      }
    }
    const saved = latestProfileEntry(ctx.sessionManager.getEntries());
    if (typeof saved !== "string") return;
    const type = resolveEnabledType(saved);
    if (!type) {
      ctx.ui.notify(`Agent profile ${toSingleLine(saved)} is not an enabled agent type; this session stays on default`, "warning");
      return;
    }
    if (reason === "reload") {
      profile.name = type;
      return;
    }
    // pi restores the model and thinking level from the session file only when the branch holds a
    // message (hasExistingSession in pi's sdk.ts). A fork to before the first message carries the
    // pick's entry but no message — pi writes the file only once a conversation exists — and there
    // pi starts on the settings default as in any new session, so the pick is not restored either.
    if (ctx.sessionManager.buildSessionProjection().messages.length === 0) return;
    // Queued like any apply: a ctrl+space pressed while the restore is in flight cycles from the restored profile.
    await mainApplies.run(async () => {
      const outcome = await profile.apply(type, { restore: true });
      for (const warning of outcome.warnings) ctx.ui.notify(warning, "warning");
      if (!outcome.ok) ctx.ui.notify(`Agent profile ${toSingleLine(type)} not restored: ${outcome.reason}`, "warning");
    });
  }

  /** Apply a profile to the main session and say what happened. Callers queue it on `mainApplies`. */
  async function applyMainProfile(profile: MainProfile, ctx: ExtensionContext, type: string): Promise<boolean> {
    const outcome = await profile.apply(type);
    for (const warning of outcome.warnings) ctx.ui.notify(warning, "warning");
    if (!outcome.ok) {
      ctx.ui.notify(`Agent profile ${toSingleLine(type)}: ${outcome.reason}`, "error");
      return false;
    }
    ctx.ui.notify(profileSummary(type, profile.state()), "info");
    return true;
  }

  /** `/agent <type>`: `default`, or exactly one enabled agent type. No fallback: this is a user command, not a spawn. */
  function resolveProfileArg(arg: string): string | undefined {
    return arg.toLowerCase() === DEFAULT_PROFILE ? DEFAULT_PROFILE : resolveEnabledType(arg);
  }

  // Root only and mode-independent: outside the TUI `/agent <type>` still applies model and thinking.
  if (mainProfile) {
    pi.registerCommand("agent", {
      description: "Run the main session as an agent profile (model, thinking, scoped_models)",
      getArgumentCompletions: (prefix) => {
        const lower = prefix.trim().toLowerCase();
        const items = [DEFAULT_PROFILE, ...getAvailableTypes()].filter((name) => name.toLowerCase().startsWith(lower)).map((name) => ({ value: name, label: toSingleLine(name) }));
        return items.length ? items : null;
      },
      handler: async (args, ctx) => {
        const arg = args.trim();
        if (arg) {
          const type = resolveProfileArg(arg);
          if (type) await mainApplies.run(() => applyMainProfile(mainProfile, ctx, type));
          else ctx.ui.notify(`Unknown or disabled agent type "${toSingleLine(arg)}". Available: ${[DEFAULT_PROFILE, ...getAvailableTypes()].map(toSingleLine).join(", ")}`, "error");
          return;
        }
        if (ctx.mode !== "tui" || !ctx.hasUI) {
          ctx.ui.notify(`Usage: /agent <type>. Available: ${[DEFAULT_PROFILE, ...getAvailableTypes()].map(toSingleLine).join(", ")}`, "info");
          return;
        }
        const settingsModel = settingsDefaultModel(pi.getSettings()) ?? "(not set)";
        const picked = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
          const list = profilePicker(getAvailableTypes(), getAgentConfig, mainProfile.name, (id) => done(id), () => done(undefined), settingsModel);
          const container = new Container();
          container.addChild(new Text("Agent profile", 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(list);
          return {
            render: (w: number) => container.render(w),
            invalidate: () => container.invalidate(),
            handleInput: (data: string) => list.handleInput?.(data),
          };
        });
        if (picked) await mainApplies.run(() => applyMainProfile(mainProfile, ctx, picked));
      },
    });
    // A refused step (say, `default` with no default model in settings) must not pin the cycle on
    // itself: the next press moves past it. Valid only while the active profile is unchanged.
    let refusedStep: { from: string; step: string } | undefined;
    pi.registerShortcut("ctrl+space", {
      description: "Cycle the agent profile",
      // The next profile is computed inside the queued step, after the previous apply settled.
      handler: (ctx) => mainApplies.run(async () => {
        const from = refusedStep?.from === mainProfile.name ? refusedStep.step : mainProfile.name;
        const next = nextProfile(mainProfile.cycleOrder(getAvailableTypes()), from);
        if (!next) return;
        const name = mainProfile.name;
        refusedStep = (await applyMainProfile(mainProfile, ctx, next)) ? undefined : { from: name, step: next };
      }),
    });
  }
}
