/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * Background agents are subject to a configurable concurrency limit (default: 4).
 * Excess agents are queued and auto-started as running agents complete.
 * Nested children are pool members too. Nothing blocks on a child: a parent that spawns one ends its turn,
 * is woken when the child settles, and waits holding no slot. The provider gate holds only requests; the main
 * session is never counted (see `occupiesPoolSlot`).
 * Resumes take no slot at spawn: their first provider request waits at the
 * gate like any other run's, so the pool limit counts every sending run.
 */

import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type BackgroundWorkPolicy, listBackgroundWorkProviders, readBackgroundWorkPolicy, sessionIdentityForms, sessionKey } from "@cad0p/pi-background-work";
import { getCurrentSystemMessage, type Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type FileEntry,
  SessionManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { canResume, endedParentText, parentEndedResumeText, resumeOwnerText } from "./agent-access.js";
import { type AgentResolution, resolveAgentRecord } from "./agent-id.js";
import { agentRef, assertAgentName } from "./agent-name.js";
import {
  attachSessionLifecycle,
  type ChildSessionSettings,
  captureParentHandles,
  createChildSession,
  getDefaultMaxTurns,
  isDiagnosticActivity,
  normalizeMaxTurns,
  type ParentHandles,
  type RunObserver,
  type RunOutcome,
  resumeAgent,
  resumeForkSettings,
  runAgent,
  type SessionLifecycle,
  type ToolActivity,
  teardownChildSession,
} from "./agent-runner.js";
import { getAgentConfig } from "./agent-types.js";
import { cacheMissNoticeText, detectCacheMiss } from "./cache-miss.js";
import { isForkType } from "./default-agents.js";
import { type ForkAnchor, forkSpawnRefusal } from "./fork.js";
import { routedReleaseSlot, type SlotOutcome } from "./impl-route.js";
import { ACCOUNTED_ENTRY, ACCOUNTED_VERSION, type AccountedTotal, LEDGER_VERSION, type LedgerWriter, openChildSession, resumedEntry, SHUTDOWN_NOTICE_ENTRY, spawnedEntry } from "./ledger.js";
import { AGENT_MESSAGE_TYPE, crossSessionFrame, sendToMain as frameSendToMain } from "./message-frame.js";
import { describeModel } from "./model-resolver.js";
import { getMaxSubagentDepth } from "./nested-tools.js";
import { currentOwnerStamp } from "./owner-identity.js";
import { targetTrustRefusal } from "./project-trust.js";
import {
  type DrainingPool,
  fromDto,
  type HandoverItem,
  type NudgeEntry,
  type QueuedSpec,
  ReloadHandover,
  toDto,
  toSpawnData,
} from "./reload-handover.js";
import { readForkEntry, writeRoleEntry } from "./session-role.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentConfig, AgentInvocation, AgentRecord, DeliverOutcome, EffectiveThinkingLevel, IsolationMode, QueuedInput, SubagentType, ThinkingLevel } from "./types.js";
import type { AgentActivity } from "./ui/agent-display.js";
import { clearChildUI, dropChildDialogs } from "./ui/child-ui.js";
import { addUsage, excessUsage, isEmptyUsage, type LifetimeUsage, readSessionUsage, type SessionLike } from "./usage.js";
import { cleanupWorktree, createWorktree, isWorktreeIsolationEnabled, pruneWorktrees, realOrSelf, recreateWorktree, validateWorktree, type WorktreeCleanupResult, } from "./worktree.js";

/** Quiet time the finish check needs, observed on two ticks, before it finishes an idle record. Tests shorten it. */
let quietMs = 1000;

export function setQuietMs(ms: number): void {
  quietMs = ms;
}

/** Custom message type of the fork's own wakes: queued input, held input, nested results, the continue notice. */
const WAKE_TYPE = "pi-subagents-wake";
/** The custom message that carries a finished run's result to its parent or to the main session. */
const NOTIFICATION_TYPE = "subagent-notification";

/** Grace window between an agent settling and its completion notification being sent, so a batch that settles together goes out as one message. Nested results settling in it share one message. */
export const NUDGE_HOLD_MS = 200;

/** Failed sends of one parent's nested batch before its nested results stop being sent: they stay pullable and are named at its finish. */
export const NESTED_SEND_ATTEMPTS = 3;

/** A parent's nested results waiting for its window to close. The window opens at the first settle and sends one message. */
interface NestedBatch {
  entries: { child: AgentRecord; content: string }[];
  timer: ReturnType<typeof setTimeout>;
}

/** The batch id a fork-sent custom message carries in `details`, or undefined. */
function batchOf(details: unknown): string | undefined {
  return typeof details === "object" && details !== null && "batch" in details && typeof details.batch === "string" ? details.batch : undefined;
}

/** Longest a delivered prompt may stay unreported before its preflight stops counting against finish (a deferred re-run that throws never reports). */
const PREFLIGHT_TIMEOUT_MS = 30_000;

/** A run cap steers two minutes before its boundary and interrupts one minute after that, or, under three
 *  minutes, steers halfway and interrupts a quarter of the way before the boundary. */
const CAP_STEER_LEAD_MS = 120_000;
const CAP_INTERRUPT_LEAD_MS = 60_000;
const CAP_FULL_LEAD_MINUTES = 3;

/** Attempts one interval gets before it gives up on a cap event: report notices sent, and re-checks of a waking slot
 *  another send holds. */
const CAP_GIVE_UP_ATTEMPTS = 3;

/** How long a cap send that started no run may stay unannounced before it counts as failed. */
const CAP_SEND_DEADLINE_MS = 30_000;

/** Named in the result when the notice budget runs out. The cap writes no status, so this note carries the cause. */
const CAP_NOTICE_GAVE_UP = `The time cap cut this run and its report notice could not be delivered after ${CAP_GIVE_UP_ATTEMPTS} attempts.`;

/** Named in the result when a waking slot another send holds never clears and the interrupt stage gives up on it. */
const CAP_INTERRUPT_GAVE_UP = `The time cap could not interrupt this run: a message another send held was never read after ${CAP_GIVE_UP_ATTEMPTS} re-checks.`;

/** Distinct background-work policy warnings already logged, so a warning is shown once per process. */
const policyWarnings = new Set<string>();

/** The background-work policy at `cwd`. Its config warnings are logged once per process, whichever reader asks. */
export function readPolicy(cwd: string): BackgroundWorkPolicy {
  const { policy, warnings } = readBackgroundWorkPolicy({ cwd });
  for (const warning of warnings) {
    if (policyWarnings.has(warning)) continue;
    policyWarnings.add(warning);
    console.warn(`[pi-subagents] ${warning}`);
  }
  return policy;
}

/** Wake text for a finished subagent that has queued input or background work to pick up. */
const CONTINUE_NOTICE =
  "Input or background work you were waiting on is ready. Continue your task. When you are done, your final message is your result; restate anything from before the wait that the parent needs.";

/** The cap's first stage: the report it asks for goes to the owner, and the run continues either way. */
const CAP_REPORT_STEER =
  "Time cap: send your report to @parent now with SendMessage. Say what is done, what is left and what you are doing next. Your run continues.";

/** The cap's second stage, after the tool in flight was cut: the same report, and the command is not restarted. */
const CAP_REPORT_NOTICE =
  "The time cap interrupted the command you had running -- its result is an abort, not the command's own failure. Send your report to @parent now with SendMessage. Do not restart the command: your run continues, and this repeats if no report arrives.";

/**
 * Open run lifecycle of one record. It runs from admission until the finish check settles the record, which
 * can span several runs (a wake reopens it). It lives off the record: the timer and the last outcome are
 * owned here.
 */
interface Life {
  /** Set once the lifecycle's observer reported a run; a runner that resolves without one reports its result directly. */
  observed: boolean;
  lastRun?: RunOutcome;
  failed?: { error: unknown };
  quiet?: { runSeq: number; at: number };
  /** When this interval's report steer was sent: the deadline a report has to beat. Unset while no steer stands. */
  capSteerAt?: number;
  /** The last accepted report to this run's owner, compared against capSteerAt. */
  reportAt?: number;
  /** Set while the report notice is owed: the notice opens the report turn the record must stay open for, so decide
   *  must not finish it first. Cleared when the notice is observed, or by the interval close that gives up on it. */
  capNoticeOwed?: boolean;
  /** Whether the owed notice was queued behind a streaming run instead of starting one. Only a queued notice can be
   *  left behind in the session's queue by a run that ends before its next steering poll. */
  capNoticeQueued?: boolean;
  /** Report notices sent this interval. The budget runs out on a send that keeps failing, and the interval gives up. */
  capNoticeAttempts?: number;
  /** Re-checks the interrupt stage spent on a waking slot another send holds. A slot that never clears reaches give-up. */
  capSlotChecks?: number;
  /** Why this interval gave up on its cap event, named in the result: the cap writes no status of its own. */
  capNote?: string;
  tick: ReturnType<typeof setInterval>;
  /** Writes the terminal status and result, and returns the result text. */
  finish(run: RunOutcome, failed: { error: unknown } | undefined): string;
  resolve(text: string): void;
}

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
/**
 * Fired by `steer()` once a message is delivered or queued. Every steer path
 * that goes through the manager reports through it — the fleet
 * list, the conversation viewer, and the cross-extension RPC. The SendMessage
 * tools (index.ts and its nested twin) call `deliver` directly and emit nothing.
 */
export type OnAgentSteered = (record: AgentRecord, message: string) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
/**
 * Fired once per read that found growth, for EVERY agent this manager owns —
 * top-level and nested alike, spawns and resumes. `usage` is that read's delta:
 * the growth of the record's own session totals since the previous read, so a
 * source read twice in one turn contributes nothing the second time.
 *
 * The one place where each delta is seen exactly once. `AgentRecord.lifetimeUsage`
 * is deliberately double-booked into ancestors (see `readRecordUsage`) so a hidden
 * child's spend shows up on the record a human can see, which makes those records
 * useless as a basis for anything that must not count a delta twice —
 * parent-session accounting above all.
 */
export type OnAgentUsage = (record: AgentRecord, usage: LifetimeUsage, source: "seed" | "growth") => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

/** Default max concurrent background agents. */
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_EVICT_AFTER_MINUTES = 60;

/**
 * The existence half of the `cwd` checks: at the spawn, and again when a queued spawn starts, since the directory
 * may be gone by then. Curated errors instead of TypeErrors from fs internals.
 */
function assertSpawnCwdExists(cwd: string): void {
  let isDirectory = false;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    throw new Error(`\`cwd\` does not exist: "${cwd}"`);
  }
  if (!isDirectory) {
    throw new Error(`\`cwd\` is not a directory: "${cwd}"`);
  }
}

/** What a `cwd` may not be combined with, as the spawn resolved it. */
interface SpawnCwdContext {
  /** The spawning session's directory: a relative `cwd` resolves here, and naming it is refused. */
  baseCwd: string;
  isolation: IsolationMode | undefined;
  /** The agent file's own `isolation:`, which wins over the call's. */
  fileIsolation: IsolationMode | undefined;
  type: SubagentType;
  fork: boolean;
}

/**
 * Resolve and check a caller's `cwd` (#360): one rule for the Agent tool on every surface, the cross-extension RPC
 * and a schedule registration. `undefined`/`null` mean unset (RPC callers send arbitrary JSON). Returns the absolute
 * path the run, the queue, the ledger and a job all carry, or throws the refusal.
 */
export function normalizeSpawnCwd(cwd: unknown, context: SpawnCwdContext): string | undefined {
  if (cwd == null) return undefined;
  if (typeof cwd !== "string") throw new Error(`\`cwd\` must be a path: "${String(cwd)}"`);
  const target = resolve(context.baseCwd, cwd);
  assertSpawnCwdExists(target);
  if (realOrSelf(target) === realOrSelf(context.baseCwd)) throw new Error("`cwd` is this session's own directory; omit it.");
  if (context.isolation === "worktree" && isWorktreeIsolationEnabled()) {
    throw new Error(
      context.fileIsolation === "worktree"
        ? `\`cwd\` cannot be combined with isolation "worktree": agent "${context.type}" sets isolation: worktree in its file.`
        : '`cwd` cannot be combined with isolation "worktree".',
    );
  }
  if (context.fork) throw new Error("`cwd` cannot be combined with a fork.");
  const refusal = targetTrustRefusal(target);
  if (refusal) throw new Error(refusal);
  return target;
}

/**
 * Whether a record occupies one of the `maxConcurrent` slots. Every run does, nested children included. A parent
 * holds its slot for its turn; it ends that turn to wait (`decide` releases the slot when it parks), so a child
 * queued behind a full pool is admitted then. The main session is not a pool member and never has a record here.
 *
 * The depth cap limits how DEEP nesting goes, not how WIDE: a parent may queue any number of children, each spawn
 * costing it one Agent call in its turn.
 */
function occupiesPoolSlot(_record: Pick<AgentRecord, "parentAgentId">): boolean {
  return true;
}

interface SpawnArgs {
  pi: ExtensionAPI;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
  /**
   * The two values the manager itself needs at start, read in `spawn()` where the call is live: a start can
   * come after the parent's run ended and its session was retired (#287).
   */
  base: { cwd: string; uiTheme?: Theme };
  /**
   * Where the run's parent handles come from. A spawn that starts immediately runs on the caller's live ctx,
   * exactly where it read them before. A QUEUED spawn carries the snapshot taken in `spawn()`: its start can
   * be minutes later, after the parent's run ended and every getter of that ctx throws.
   */
  origin: { ctx: ExtensionContext } | { handles: ParentHandles };
}

/** A run waiting at the provider gate for a pool slot. `resolve` ends the wait; `detach` removes its abort listener. */
interface GateEntry {
  kind: "gate";
  id: string;
  resolve: (outcome: SlotOutcome) => void;
  detach: () => void;
}

/** A pool member waiting for a slot: a queued spawn, or a run at the gate. */
type SlotEntry = { kind: "spawn"; id: string; args: SpawnArgs } | GateEntry;

/** A parent's paused children: the ones it can still continue, and the ones whose transcript is gone (#361). */
interface PausedChildren {
  open: AgentRecord[];
  gone: AgentRecord[];
}

/**
 * Write a session's resolved model and thinking level back to its record, so every surface reads
 * one place instead of re-deriving "session, else the request". Extracted because the native view
 * calls it when the child's session reports a switch (`onSessionEvent`, on `model_change` or
 * `thinking_level_changed`): a model change made inside a child view has to reach the record, or the
 * FleetView row, the usage ledger and the settled footer keep naming the old model.
 */
export function adoptSessionModel(record: AgentRecord, session: AgentSession): void {
  if (!session.model) return;
  record.invocation ??= {};
  // Read the kept request first: a caller's level survives being clamped
  // AND, one line later, being replaced by the effective one.
  const requested = record.invocation.requestedThinking ?? record.invocation.thinking;
  Object.assign(record.invocation, describeModel(session.model));
  // Guarded: a session that reports no level keeps the request rather
  // than losing it. Overwriting unconditionally would turn a stubbed or
  // older session into a blank `thinking:` tag, which is worse than the
  // stale-but-true value it replaced.
  if (session.thinkingLevel) {
    record.invocation.thinking = session.thinkingLevel;
    if (requested && requested !== session.thinkingLevel) {
      record.invocation.requestedThinking = requested;
    }
  }
}

/**
 * Bind a live session to its record: identity, the persistent lifecycle and the model and
 * thinking write-back. Spawn and reopen both call this, so a reopened child is recorded the
 * same way as a fresh one.
 */
function bindSession(record: AgentRecord, session: AgentSession, lifecycle: SessionLifecycle): void {
  record.session = session;
  record.lifecycle = lifecycle;
  record.sessionId = session.sessionId;
  record.sessionFile = session.sessionManager.getSessionFile();
  adoptSessionModel(record, session);
  // Flush any steers that arrived before the session was ready
  if (record.pendingSteers?.length) {
    for (const input of record.pendingSteers) {
      if (input.from) queueCustom(record, session, input.text, input.from, input.fromId);
      else session.steer(input.text).catch(() => {});
    }
    record.pendingSteers = undefined;
  }
}

/**
 * Frozen stats of a settled session, so readers never hold the live session after settle.
 *
 * The entries and the header ride along because a fork's spend is its own entries (#267): the frozen
 * read applies the same boundary the live one took, so the footer, the fleet row and a ledger claim
 * all count what the child itself spent.
 */
function snapshotSession(session: AgentSession): SessionLike | undefined {
  try {
    const stats = session.getSessionStats();
    const sessionManager = session.sessionManager;
    const entries = sessionManager.getEntries();
    const header = sessionManager.getHeader();
    return { getSessionStats: () => stats, sessionManager: { getEntries: () => entries, getHeader: () => header } };
  } catch {
    return undefined;
  }
}

/**
 * Entries that rebuild an in-memory child (no session file) when it is reopened. Undefined for a
 * file-backed child, which reopens from its file.
 */
function captureMemoryEntries(session: AgentSession): FileEntry[] | undefined {
  const sm = session.sessionManager;
  if (sm.getSessionFile()) return undefined;
  const header = sm.getHeader();
  return header ? [header, ...sm.getEntries()] : undefined;
}

export interface SpawnOptions {
  /** Fixed id: a queued spawn re-spawned after a reload keeps its id. */
  id?: string;
  /** Readable address for the agent. Validated, trimmed and reserved by `spawn`. */
  name?: string;
  description: string;
  model?: Model<any>;
  maxTurns?: number;
  /**
   * The fork point of a `fork` spawn, captured by the calling tool before it awaits
   * anything (#267): the parent's leaf and the spawn's own tool call. Undefined for a caller that
   * has no live session, which a fork refuses rather than guessing a cut.
   */
  forkAnchor?: ForkAnchor;
  thinkingLevel?: ThinkingLevel;
  /**
   * Skip the maxConcurrent queue check for this spawn — start immediately even
   * if the configured concurrency limit would otherwise queue it. Used by the
   * scheduler so a fired job can't be deferred past its trigger window.
   */
  bypassQueue?: boolean;
  /** Isolation mode — "worktree" creates a temp git worktree for the agent. */
  isolation?: IsolationMode;
  /**
   * Directory to run the agent in, as if pi had started there (#360): its tools,
   * config (extensions, settings, skills, memory, MCP) and AGENTS.md are that
   * directory's. A relative path resolves against the parent session's cwd.
   * `normalizeSpawnCwd` refuses a directory pi would not trust without asking,
   * the parent's own directory, worktree isolation and a fork. Default: the
   * parent session's cwd.
   */
  cwd?: string;
  /** Resolved invocation snapshot captured for UI display. */
  invocation?: AgentInvocation;
  /**
   * Parent abort signal — when aborted, the subagent is also stopped.
   * Intended for in-process callers holding the manager directly (e.g. through
   * the manager registry). Cross-extension RPC callers should pass serializable
   * option values: `signal` is not part of the documented RPC surface and may
   * not survive a serialized boundary. The `Agent` tool no longer forwards its
   * tool-call signal to child runs.
   */
  signal?: AbortSignal;
  /** Called on tool start/end with activity info (for streaming progress to UI). */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /** Called when the agent session is created (for accessing session stats). */
  onSessionCreated?: (session: AgentSession) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called when the run's session may have appended usage; the manager reads the session's totals. */
  onUsage?: (delta: LifetimeUsage) => void;
  /** Called when the session successfully compacts. */
  onCompaction?: (info: CompactionInfo) => void;
  /** Nesting depth: a top-level subagent is 1. */
  depth?: number;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /** Config-discovery root inherited by nested launches when it differs from the working directory. */
  configCwd?: string;
  /** Root session id, inherited by nested launches so transcripts stay grouped. */
  rootSessionId?: string;
  /**
   * Config already resolved by the caller's own registry. A nested spawn reads
   * its branch's config root, which may differ from the process-global registry
   * `getAgentConfig` reads; without this the run would resolve the type again
   * and could fall back to the unknown-type default.
   */
  agentConfig?: AgentConfig;
}

/**
 * One line of the cap diagnostic channel: when the interval's steer was sent, when its interrupt cut a tool, when a
 * report reached the child's owner, when the lifecycle settled. Nothing here ends a run, so a settle line carries a
 * time limit only for a record an older release wrote one on.
 */
export type CapEvent =
  | { kind: "headsUp"; id: string; at: number; startedAt: number; capMinutes?: number }
  | { kind: "interrupt"; id: string; at: number; startedAt: number; capMinutes?: number; pendingTools: number; abortMs: number }
  | { kind: "report"; id: string; at: number; startedAt?: number; capMinutes?: number }
  | { kind: "settle"; id: string; at: number; startedAt: number; capMinutes?: number; status: string; limitReason?: "time"; timeLimit?: "wrapped" | "stopped" };

/** The five activity callbacks a resumed run forwards to its caller. */
export type ResumeCallbacks = Pick<
  SpawnOptions,
  "onToolActivity" | "onTextDelta" | "onTurnEnd" | "onUsage" | "onCompaction"
>;

/** Who asked: `"main"`, a subagent, or the human at a UI surface (absent). */
export type Sender = "main" | { agentId: string };

/** One delivery's inputs: who sent it, who may resume it, and the callbacks that observe a resumed run. */
export interface DeliverOptions {
  /** The sender's frame value: `main`, or an agent's name or short id. Absent = an untagged text. */
  from?: string;
  /** The sending agent's short id, written as the frame's `from-id`; `from` is left out when it repeats this value. */
  fromId?: string;
  /** Absent = the human at a UI surface, who may resume unless the record is nested and its parent has ended
   *  (`endedParentText`: a child never runs while its parent is finished, decision 3). */
  sender?: Sender;
  /** False for a wildcard target: steer it if it is running or queued, never reopen it. */
  allowResume?: boolean;
  callbacks?: ResumeCallbacks;
}

/** One parked input as it reaches pi: framed when an agent sent it, plain when the owner typed it. */
function renderInput(input: QueuedInput): string {
  return input.from ? crossSessionFrame(input.from, input.text, { id: input.fromId }) : input.text;
}

/**
 * Queues an agent message on a session without starting a run. `bindSession` is its only caller: the spawn's
 * own prompt is issued next, and `sendCustomMessage` would either start a second run or append the message
 * before the task. The cost is that pi does not list the message in its queued-input display; the loop still
 * pulls it before the next request.
 */
function queueCustom(record: AgentRecord, session: AgentSession, text: string, from: string, fromId?: string): void {
  session.agent.steer({
    role: "custom",
    customType: AGENT_MESSAGE_TYPE,
    content: crossSessionFrame(from, text, { id: fromId }),
    display: true,
    details: { from, batch: `${record.id}:${randomUUID()}` },
    timestamp: Date.now(),
  });
}

/**
 * The prefix a resumed interrupted run carries: what cut it short (a crash, or pi shutting down) and when. A worktree
 * the resume had to recreate is named, with the source its contents come from; a leftover copy says nothing. The run
 * never falls back to the parent's cwd.
 */
function interruptionNote(record: AgentRecord, text: string, recreated: boolean): string {
  // An empty text composes the notice alone: a framed resume puts the sender's message ahead of it, and a
  // trailing blank line would be all this function's text part left behind.
  // A run its parent's settle paused is not a run the crash cut short: say which of the two it was (#298).
  const paused = record.endedBy === "pause";
  const event = paused ? "pause" : record.stoppedAtShutdown ? "stop" : "crash";
  const when =
    record.crashedAt === undefined
      ? `The ${event} time is unknown; it was detected at ${new Date(record.interruptedAt ?? record.startedAt).toISOString()}.`
      : `Your last saved activity was at ${new Date(record.crashedAt).toISOString()}; the ${event} came after it.`;
  const source = record.worktreeResult?.branch ? `branch \`${record.worktreeResult.branch}\`` : "the base commit";
  const gone = recreated && record.worktree
    ? ` Its worktree was recreated at ${record.worktree.path} from ${source}; uncommitted changes made before the interruption are not in it.`
    : "";
  const cause = paused ? "paused when your parent's run ended" : record.stoppedAtShutdown ? "stopped when pi shut down" : "interrupted by a crash";
  const notice = `You were ${cause}. ${when} A command may have been killed midway; check state before continuing.${gone}`;
  return text.length > 0 ? `${notice}\n\n${text}` : notice;
}

export class AgentManager {
  /** Read through a hand-over (`DrainingPool.deliverTakesSender`): this manager's `deliver` takes the sender. */
  readonly deliverTakesSender = true;
  private agents = new Map<string, AgentRecord>();
  /** In-flight reopens by agent id, so concurrent restores share one session. */
  private reopening = new Map<string, Promise<AgentSession | undefined>>();
  /**
   * Worktrees a resume recreated and no run has taken over yet, with the settle
   * state that resurrection replaced. Presence is the mark: only a marked id's
   * copy is released, so a later eviction cannot remove a run's worktree.
   */
  private recreatedWorktrees = new Map<string, { prior: AgentRecord["worktreeResult"]; anchor: string }>();
  /** Why the last delivery to a record was refused, so every route can name it instead of listing the causes. */
  private refusals = new Map<string, string>();
  /**
   * What pi said when a reopen could not restore the session's model (#264): `Could not restore
   * model …`, delivered to the next tool that reads it and cleared at the next delivery.
   */
  private modelFallbacks = new Map<string, string>();
  /**
   * The root session each top-level record's ledger entries go through: the `pi` that spawned it, or the one the
   * activation that adopted it writes with. A nested record's entries go to its parent's session file instead,
   * resolved on every write (see `appendToParent`), so nothing nested ever lands in the root's file (#333).
   */
  private rootLedgerWriters = new Map<string, LedgerWriter>();
  /** Supplied by the extension: re-derives the child settings of a recovered record, which has none until its run starts. */
  resolveSettings?: (record: AgentRecord) => Promise<ChildSessionSettings>;
  /**
   * Whether a human can reach a child's parked dialog: only the root TUI's FleetView can answer one.
   * The extension sets it once per activation from the root's context; it stays false in every
   * headless host (print, JSON, RPC), where a parked dialog would hang the child and the process.
   */
  private dialogsAnswerable = false;
  /**
   * Supplied by the extension: the live root theme, read when a settled record's session is reopened.
   * Without it a resumed child's `ctx.ui.theme` falls back to the identity stand-in.
   */
  uiTheme?: () => Theme | undefined;
  /**
   * Diagnostic sink (#112 item 4): the cap's steer, interrupt, report and settle. The extension always assigns it; the
   * PI_SUBAGENTS_DEBUG gate lives inside the sink, so each emit site builds the payload and its `Date.now()` and the
   * sink discards them when the gate is off.
   */
  onCapEvent?: (event: CapEvent) => void;
  /**
   * Supplied by the extension: a reopen could not restore the record's model and pi fell back to
   * another one (#264). Shown as pi shows it on the main session — a warning naming both models.
   */
  onModelFallback?: (record: AgentRecord, message: string) => void;
  /**
   * Supplied by the extension (#372): whether a child's cache misses are shown on the main session (pi's
   * `notices.cacheMisses` there), asked on each assistant message of every live child, and where a notice goes.
   */
  cacheMissNotices?: { enabled(): boolean; show(record: AgentRecord, text: string): void };
  /** Records whose shutdown stop already wrote its settle entry (abortAll), so the settle does not write it twice. */
  private stopLedgered = new Set<string>();
  private cleanupInterval: ReturnType<typeof setInterval>;
  private onComplete?: OnAgentComplete;
  private onStart?: OnAgentStart;
  private onCompact?: OnAgentCompact;
  private onUsage?: OnAgentUsage;
  private onSteered?: OnAgentSteered;
  /**
   * Supplied by the extension: a record is about to be removed. The removal takes its session file with
   * it, so this is the last point at which spend still pending can be booked (#335).
   */
  onRemove?: (record: AgentRecord) => void;
  private maxConcurrent: number;
  private evictAfterMinutes = DEFAULT_EVICT_AFTER_MINUTES;
  /** Base repos worktrees were created from — so dispose() can prune them all,
   *  not just the parent repo (a `cwd` child's own worktree spawns land in its target's repo). */
  private worktreeRepos = new Set<string>();

  /** Pool members waiting for a slot, in arrival order: queued spawns and runs waiting at the gate. */
  private slotFifo: SlotEntry[] = [];
  /** Ids of the runs holding a pool slot. beginDrain hands this set over, so a draining root's releases reach it. */
  private slotHolders = new Set<string>();
  /** Open run lifecycles, keyed by record id. A record has at most one; `abort()` and `dispose()` reach it here. */
  private lives = new Map<string, Life>();
  /**
   * Records with a wake in flight: sent, and no run has started yet. `decide` treats them as busy. The value is the
   * raw text a held batch carries, named in the result if the record finishes before that batch is observed.
   */
  private waking = new Map<string, string | undefined>();
  /** Nested results queued per parent. `flushNested` sends a parent's batch when its window closes or its decide runs. */
  private nestedBatches = new Map<string, NestedBatch>();
  /**
   * Child records whose result is in a sent nested batch that the parent has not yet observed. A child that runs again
   * leaves the set while its earlier run's batch is still unobserved (`dropNestedNotice`), so that batch lands unmarked.
   */
  private nestedInFlight = new Set<AgentRecord>();
  /** Parents whose wake pi accepted (queued, or deferred behind agent_settled) and that have not observed it. The session still runs it, so this activation's listener observes it. */
  private acceptedWakes = new Set<string>();
  /**
   * One "the run's session file is known" agreement per record, created at spawn and settled the first time the
   * run reports it (with `undefined` when the child has none), so a caller that asks after the report gets the
   * answer instead of a waiter nothing will resolve. Dropped when the record is removed.
   */
  private sessionFiles = new Map<string, { known: Promise<string | undefined>; report: (file: string | undefined) => void }>();
  /** Consecutive failed nested sends per parent. Reset by an observed send and when the parent finishes. */
  private nestedSendFailures = new Map<string, number>();
  /** Run-cap timers per record: one interval's steer, the interrupt that follows it, and the deadline of a send it waits
   *  on. Cleared at the final settle, teardown and dispose. */
  private capTimers = new Map<
    string,
    { steer: ReturnType<typeof setTimeout>; interrupt?: ReturnType<typeof setTimeout>; deadline?: ReturnType<typeof setTimeout>; due: number }
  >();
  /** Pools of older activations whose runs still count against `maxConcurrent`. */
  private drainingPools: DrainingPool[] = [];
  /** Ids whose hand-over item is being adopted: input for them is parked here until `endAdoption`. */
  private adopting = new Map<string, QueuedInput[]>();
  /** Background-work provider names already warned about this activation, so a broken provider warns once, not on every check. */
  private brokenProviders = new Set<string>();
  /** Set once this activation shuts down for a reload: its draining runs settle into it. */
  private handover?: ReloadHandover;
  /**
   * Where accounted entries go: the root activation's writer. Never a record's ledger writer, which for a nested
   * child is an intermediate parent's session file — a file removeRecord unlinks.
   */
  private accountedWriter?: LedgerWriter;

  constructor(
    onComplete?: OnAgentComplete,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    onStart?: OnAgentStart,
    onCompact?: OnAgentCompact,
    onUsage?: OnAgentUsage,
    onSteered?: OnAgentSteered,
  ) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.onCompact = onCompact;
    this.onUsage = onUsage;
    this.onSteered = onSteered;
    this.maxConcurrent = maxConcurrent;
    // Evict settled agents after evictAfterMinutes (but keep sessions for resume)
    this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
    this.cleanupInterval.unref();
  }

  /** Update the max concurrent background agents limit. */
  setMaxConcurrent(n: number) {
    this.maxConcurrent = Math.max(1, n);
    // Start queued agents if the new limit allows
    this.drainQueue();
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  /** Update how long a settled record stays resumable before eviction removes it. */
  setEvictAfterMinutes(n: number) {
    this.evictAfterMinutes = Math.max(1, n);
  }

  getEvictAfterMinutes(): number {
    return this.evictAfterMinutes;
  }

  /** Whether a human can answer a child's parked dialogs. See `dialogsAnswerable`. */
  setDialogsAnswerable(answerable: boolean): void {
    this.dialogsAnswerable = answerable;
  }

  /**
   * Spawn an agent and return its ID immediately (for background use).
   * If the concurrency limit is reached, the agent is queued.
   */
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    requested: SpawnOptions,
  ): string {
    // Resolved and checked before the queue branch — a queued spawn should fail at the call, not minutes later at
    // drain. Throw (not warn): programmatic callers can fix and retry; the RPC layer converts throws into error
    // envelopes. The resolved path replaces the caller's, so the queue, a reload hand-over and the ledger carry it.
    const cwd = normalizeSpawnCwd(requested.cwd, {
      baseCwd: ctx.cwd,
      isolation: requested.isolation,
      fileIsolation: (requested.agentConfig ?? getAgentConfig(type))?.isolation,
      type,
      fork: isForkType(type),
    });
    const options: SpawnOptions = { ...requested, cwd };
    // The fork gate: before the queue branch, the name reservation and any record, so a
    // refused fork leaves nothing behind and every caller gets one text.
    if (isForkType(type)) {
      const refusal = forkSpawnRefusal({
        childDepth: options.depth ?? 1,
        maxSubagentDepth: options.maxSubagentDepth ?? getMaxSubagentDepth(),
        isolation: options.isolation,
      });
      if (refusal) throw new Error(refusal);
    }

    const id = options.id ?? randomUUID().slice(0, 17);
    // The one place a name is validated and reserved: a queued spawn keeps the name from this moment, and a
    // re-spawned queued spec skips its own fixed id so its hand-over is not its own holder.
    const name = options.name === undefined ? undefined : assertAgentName(options.name, this.listAgents(), id);
    const abortController = new AbortController();
    // Snapshot everything this spawn will need from the parent's session while the call is still live (#287).
    // A queued spawn starts when a slot frees, and a nested spawn can be re-started by a reload drain; by then
    // the parent's run may have ended, its session been retired, and every one of its ctx getters throw. The
    // manager therefore never stores or reads the parent's ctx: it starts runs from these values.
    //
    // The behavioural choice #287 names, made here instead of falling out of a throw: the cwd a queued spawn
    // runs in is the parent session's cwd AT SPAWN — the same value `startAgent` records as `record.cwd`, and
    // the value a nested child reports as its parent's cwd. It stays that value for the whole wait, even if the
    // parent's session is reopened by a resume meanwhile; the spawn is the one its caller asked for, and a
    // reconsidered cwd would be a re-read of a session this spawn no longer holds.
    const base = { cwd: ctx.cwd, uiTheme: ctx.ui?.theme };
    const parentRecord = options.parentAgentId ? this.getRecord(options.parentAgentId) : undefined;
    const record: AgentRecord = {
      id,
      name,
      type,
      description: options.description,
      // Captured once. A nested record is reported under its parent's child session (the parent's finish
      // check queries that key); every other record under the spawning session. Never the root session:
      // a spawn from a child-session context must not be listed under the main session's key.
      // A nested spawn whose parent record is gone gets no key and is never listed; its parent cannot
      // wait on it anyway.
      spawnerSessionId: options.parentAgentId
        ? parentRecord?.sessionId
        : sessionKey(ctx.sessionManager),
      status: "queued",
      toolUses: 0,
      startedAt: Date.now(),
      abortController,
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      compactionCount: 0,
      // Initialized to 1 at spawn to match AgentRecord.turnCount's contract; see the JSDoc there.
      turnCount: 1,
      // max_turns: 0 (unlimited) maps to undefined; the full fallback chain
      // is resolved here so every spawn path agrees. See AgentRecord.effectiveMaxTurns.
      effectiveMaxTurns: normalizeMaxTurns(
        options.maxTurns ?? (options.agentConfig ?? getAgentConfig(type))?.maxTurns ?? getDefaultMaxTurns(),
      ),
      // Retention is read from the resolved agent config here, at spawn, so the
      // removal path never re-resolves the registry. A resume reuses the record
      // and therefore the decision its first run made.
      persistSession: (options.agentConfig ?? getAgentConfig(type))?.persistSession === true,
      invocation: options.invocation,
      depth: options.depth ?? 1,
      parentAgentId: options.parentAgentId,
      maxSubagentDepth: options.maxSubagentDepth,
      rootSessionId: options.rootSessionId,
      // A nested spawn keeps its branch's root, at any depth, isolated or not: the
      // runner resolves its relative `session_dir` there instead of in an ancestor
      // worktree that cleanup deletes. Derived from the parent record — never from
      // a caller option, which a cross-extension caller could point anywhere. A `cwd`
      // spawn keeps the spawning session's root too: the agent file naming that
      // `session_dir` is the spawning session's, not the target's (#360).
      rootCwd: parentRecord?.rootCwd ?? base.cwd,
      // The trust-checked target this branch runs in (#360): set by a `cwd` spawn, kept by its nested spawns that
      // name no `cwd` of their own, and never carried into a worktree. Never from a caller option.
      cwdRoot: cwd ?? (options.isolation === "worktree" && isWorktreeIsolationEnabled() ? undefined : parentRecord?.cwdRoot),
    };
    this.agents.set(id, record);
    // A top-level record's ledger goes to the root's session. A nested one's goes to its parent's file, resolved at
    // every write: the parent's session may not exist yet, and may be retired before the child's own settle (#333).
    if (record.parentAgentId === undefined) this.rootLedgerWriters.set(id, pi);
    let reportSessionFile!: (file: string | undefined) => void;
    const knownSessionFile = new Promise<string | undefined>((resolved) => { reportSessionFile = resolved; });
    this.sessionFiles.set(id, { known: knownSessionFile, report: reportSessionFile });

    const queued = occupiesPoolSlot(record) && !options.bypassQueue && (this.slotFifo.length > 0 || this.poolFull());
    // A queued spawn has no run yet, so nothing is coming to report: answer its agreement with no file now rather
    // than park the spawn result until a slot frees (the run's own report replaces it when it starts).
    if (queued) this.reportSessionFile(record, record.sessionFile);
    const args: SpawnArgs = {
      pi,
      type,
      prompt,
      options,
      base,
      // Only a queued spawn needs the parent's values as data: its start is unbounded in time. An immediate one
      // reads them from the live ctx at the start, which is where they were read before this change.
      origin: queued ? { handles: captureParentHandles(ctx, { ...options, pi }) } : { ctx },
    };

    if (queued) {
      // Queue it — will be started when a slot frees, in arrival order
      this.slotFifo.push({ kind: "spawn", id, args });
      return id;
    }

    // startAgent can throw (strict worktree-isolation failure, or a throwing
    // `subagents:started` listener after the worktree was created) — reclaim
    // any prologue worktree and drop the record so callers don't see an
    // orphan in `listAgents()`.
    try {
      this.startAgent(id, record, args);
    } catch (err) {
      this.reclaimWorktree(record);
      this.agents.delete(id);
      this.rootLedgerWriters.delete(id);
      // Nothing will report for this id, so answer the session-file agreement before dropping it: a caller that
      // saw the record (a started listener) must not park on a run that will never exist.
      this.reportSessionFile(record, record.sessionFile);
      this.sessionFiles.delete(id);
      throw err;
    }
    return id;
  }

  /** Actually start an agent (called immediately or from queue drain). */
  private startAgent(id: string, record: AgentRecord, { pi, base, origin, type, prompt, options }: SpawnArgs) {
    // An already-aborted parent signal never fires "abort" again — wiring it
    // alone would start a run under a signal its owner considers dead. Settle
    // through the stopped tail before anything is created: no cwd/worktree
    // validation, no started event, no runner call, no slot, one report.
    if (options.signal?.aborted) {
      this.settleStoppedWithoutRun(record);
      return;
    }
    // Re-check a `cwd`: queued spawns can start minutes after spawn()'s check, and the directory may be gone by
    // then (TOCTOU). Same curated errors; drainQueue parks a throw on the record as an error. `spawn()` resolved it.
    const customCwd = options.cwd ?? undefined;
    if (customCwd !== undefined) assertSpawnCwdExists(customCwd);
    const baseCwd = customCwd ?? base.cwd;
    record.cwd = baseCwd;

    // Worktree isolation: try to create a temporary git worktree. Strict —
    // fail loud if not possible (no silent fallback to main tree). Done
    // BEFORE state mutation so a throw doesn't leave the record half-running.
    // The project switch is enforced here as well as at the tool boundary
    // because cross-extension RPC forwards its options unvalidated — a schema
    // that omits the field can't stop a caller that never saw the schema.
    let worktreeCwd: string | undefined;
    let worktreePromptInfo: { path: string; parentCwd: string } | undefined;
    if (options.isolation === "worktree" && isWorktreeIsolationEnabled()) {
      const wt = createWorktree(baseCwd, id);
      if (!wt) {
        throw new Error(
          'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
          'Initialize git and commit at least once, or omit `isolation`.',
        );
      }
      record.worktree = wt;
      worktreeCwd = wt.path;
      worktreePromptInfo = { path: worktreeCwd, parentCwd: baseCwd };
      // The common dir, not the session's cwd: a repo deleted after the settle would otherwise never be pruned.
      this.worktreeRepos.add(wt.commonDir);
    }

    record.status = "running";
    record.startedAt = Date.now();
    this.onStart?.(record);

    // A started listener can stop the record synchronously (an extension
    // reacting to `subagents:started`). Settle it through the stopped tail
    // instead of starting — and counting — a run the user already stopped.
    if (this.stoppedInStartPrologue(record)) {
      this.settleStoppedWithoutRun(record, true);
      return;
    }

    // Wire parent abort signal to stop the subagent when the parent is interrupted
    let detachParentSignal: (() => void) | undefined;
    if (options.signal) {
      const onParentAbort = () => this.abort(id);
      options.signal.addEventListener("abort", onParentAbort, { once: true });
      detachParentSignal = () => options.signal!.removeEventListener("abort", onParentAbort);
    }
    const detach = () => { detachParentSignal?.(); detachParentSignal = undefined; };

    // Increment only after every synchronous throw site (cwd/worktree
    // validation, onStart) — the runner calls are async, so any later throw
    // arrives as a rejection through .catch/.finally and cannot leak the slot.
    if (occupiesPoolSlot(record)) this.slotHolders.add(id);
    record.settled = false;
    record.turnBudget = { turns: 0, softLimitReached: false };
    const life = this.openLife(record, (run, failed) => {
      if (failed) {
        // Don't overwrite status if externally stopped via abort()
        if (record.status !== "stopped") record.status = "error";
        record.error = failed.error instanceof Error ? failed.error.message : String(failed.error);
        record.completedAt ??= Date.now();
        detach();
        // Best-effort worktree cleanup on error
        const anchor = record.worktree?.commonDir;
        if (record.worktree && anchor) {
          try {
            record.worktreeResult = cleanupWorktree(anchor, record.worktree, options.description);
          } catch { /* ignore cleanup errors */ }
        }
        return "";
      }
      // Don't overwrite status if externally stopped via abort()
      if (record.status !== "stopped") {
        // Precedence: a hard abort keeps "aborted"; then a failed final turn
        // (provider error that pi resolved instead of rejecting, #144) is an
        // honest "error" — not a completion with an empty or stale result.
        // A record an older release ended at the time limit was aborted but is a completion, not an abort.
        if (run.aborted && record.limitReason !== "time") {
          record.status = "aborted";
        } else if (run.failure) {
          record.status = "error";
          record.error = run.failure;
        } else {
          record.status = run.steered ? "steered" : "completed";
        }
      }
      record.result = run.text;
      record.completedAt ??= Date.now();
      detach();
      // Clean up worktree if used
      const anchor = record.worktree?.commonDir;
      if (record.worktree && anchor) {
        const wtResult = cleanupWorktree(anchor, record.worktree, options.description);
        record.worktreeResult = wtResult;
        if (wtResult.hasChanges && wtResult.branch) {
          record.result = (record.result ?? "") +
            `\n\n---\nChanges saved to branch \`${wtResult.branch}\`. Merge with: \`git merge ${wtResult.branch}\``;
        }
      }
      return run.text;
    });
    this.armCap(record, life);
    // A queued spawn runs on the snapshot taken in `spawn()` and gets no ctx: its parent may have ended since
    // that call returned, so nothing here (or in the runner it calls) may touch that session (#287).
    const run = runAgent("handles" in origin ? undefined : origin.ctx, type, prompt, {
      pi,
      parent: "handles" in origin ? origin.handles : undefined,
      agentId: id,
      parentAgentId: record.parentAgentId,
      // The child's pi session name, set before onSessionCreated so a hook that paints the child sees it.
      sessionName: record.name,
      model: options.model,
      maxTurns: options.maxTurns,
      inheritContext: isForkType(type),
      forkAnchor: options.forkAnchor,
      thinkingLevel: options.thinkingLevel,
      // Resolved by the caller's own registry (a nested spawn reads its branch's
      // config root), so the run does not re-resolve it against the global one.
      agentConfig: options.agentConfig,
      // A `cwd` and a worktree never meet (`normalizeSpawnCwd` refuses the pair). A `cwd` run loads its target's
      // config, as a pi started there would (#360): no inherited config root, at any depth. Otherwise the root
      // stays undefined unless a nested caller set one, so plain worktree runs keep resolving config (incl.
      // relative extension paths and memory) inside the worktree copy.
      cwd: worktreeCwd ?? customCwd,
      worktree: worktreePromptInfo,
      configCwd: customCwd !== undefined ? undefined : options.configCwd,
      cwdRoot: record.cwdRoot,
      // The agent file is the spawning session's: its relative `extensions:` resolve at that session's config root.
      typeRoot: customCwd !== undefined ? (options.configCwd ?? base.cwd) : undefined,
      signal: record.abortController!.signal,
      turnBudget: record.turnBudget,
      observer: this.observerFor(record, life),
      onChildDialog: (dialog) => {
        record.dialog = dialog;
      },
      uiTheme: base.uiTheme,
      dialogsAnswerable: this.dialogsAnswerable,
      onToolActivity: (activity) => {
        if (isDiagnosticActivity(activity.toolName)) {
          options.onToolActivity?.(activity);
          return;
        }
        if (activity.type === "start") record.currentTool = activity.toolName;
        else if (record.currentTool === activity.toolName) record.currentTool = undefined;
        if (activity.type === "end") record.toolUses++;
        options.onToolActivity?.(activity);
      },
      onTurnEnd: (turnCount) => {
        record.turnCount = turnCount;
        options.onTurnEnd?.(turnCount);
      },
      onTextDelta: options.onTextDelta,
      onUsage: () => {
        const delta = this.readRecordUsage(record);
        if (delta) options.onUsage?.(delta);
      },
      onCompaction: (info) => {
        record.compactionCount++;
        this.onCompact?.(record, info);
        options.onCompaction?.(info);
      },
      nestedRuntime: {
        manager: this,
        parentAgentId: id,
        depth: record.depth ?? 1,
        maxSubagentDepth: record.maxSubagentDepth,
        rootCwd: record.rootCwd,
      },
      onChildSettings: (settings) => {
        record.childSettings = settings;
      },
      // The planned session file, before the child session exists: the spawn result names it, and pi
      // writes it with the run's first message. `bindSession` re-reads it once the session is bound.
      onSessionFile: (file) => this.reportSessionFile(record, file),
      // Shown, not buffered: the fork pre-flight's warning — and a spawn pi could not put on the model the
      // fork copied — reaches the owner while it runs, and no tool text asks for it later. The buffer
      // `noteModelFallback` fills is the SendMessage result's, which only a reopen has (#331 F8).
      onModelFallback: (message) => this.onModelFallback?.(record, message),
      onSessionCreated: (session, lifecycle) => {
        // The lifecycle settled before its session existed (a stop during createChildSession). Nothing
        // else retires this session, so it is torn down here instead of bound to the settled record.
        if (this.lives.get(record.id) !== life) {
          void teardownChildSession(session);
          return;
        }
        bindSession(record, session, lifecycle);
        this.watchCacheMisses(record, session);
        // The same hand-over, for a run that reached its session without reporting first: `bindSession` read
        // the file off the session, which is the value the report would have named.
        this.reportSessionFile(record, record.sessionFile);
        this.readRecordUsage(record);
        if (record.sessionFile) {
          this.writeLedger(record, "subagent-spawned", spawnedEntry(record, record.sessionFile, currentOwnerStamp()));
        }
        options.onSessionCreated?.(session);
      },
    });
    // The session-file agreement is answered the moment the run ends, from a sibling of the completion chain, so
    // a spawn result waits on the run itself rather than on the tail's quiet window — and the chain keeps its
    // exact shape. `reportSessionFile` is idempotent: the runner's own report, made before the session exists,
    // is the answer in the normal case.
    const runEnded = () => this.reportSessionFile(record, record.sessionFile);
    void run.then(runEnded, runEnded);
    run.then(
      (run) => this.runResolved(record, life, { text: run.responseText, aborted: run.aborted, steered: run.steered, failure: run.failure }),
      (error: unknown) => this.runRejected(record, life, error),
    );
  }

  /**
   * Takes a pool slot for a run at the provider gate. Granted at once when the pool has room and no waiter is ahead;
   * otherwise the run waits in the FIFO until `drainQueue` grants it or its signal aborts. "reroute" means this
   * manager was handed over: the caller asks the live root instead. A record this manager does not pool is granted
   * without a count.
   */
  acquireSlot(agentId: string, signal: AbortSignal): Promise<SlotOutcome> {
    if (this.handover) return Promise.resolve("reroute");
    if (signal.aborted) return Promise.resolve("aborted");
    const record = this.getRecord(agentId);
    if (!record || !occupiesPoolSlot(record) || this.slotHolders.has(agentId)) return Promise.resolve("granted");
    if (this.slotFifo.length === 0 && !this.poolFull()) {
      this.slotHolders.add(agentId);
      return Promise.resolve("granted");
    }
    return new Promise((resolve) => {
      const gate: GateEntry = { kind: "gate", id: agentId, resolve, detach: () => signal.removeEventListener("abort", onAbort) };
      const onAbort = () => {
        this.slotFifo = this.slotFifo.filter((entry) => entry !== gate);
        this.endGate(gate, "aborted");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.slotFifo.push(gate);
      record.gated = true;
    });
  }

  /** Frees a pool slot and admits the FIFO head. Idempotent: an id that holds no slot releases nothing. */
  releaseSlot(agentId: string): void {
    if (!this.slotHolders.delete(agentId)) return;
    this.drainQueue();
  }

  /** Frees a run's slot through the live root, which holds it once a reload has handed the run over. */
  private releaseHeld(agentId: string): void {
    routedReleaseSlot(agentId, (id) => this.releaseSlot(id));
  }

  /** Ends a gate wait: the abort listener goes, the record stops reading as gated, and the caller gets its outcome. */
  private endGate(entry: GateEntry, outcome: SlotOutcome): void {
    entry.detach();
    const record = this.getRecord(entry.id);
    if (record) record.gated = false;
    entry.resolve(outcome);
  }

  /**
   * Opens the run lifecycle of one admission. The record's promise settles once `finish` has written the terminal
   * state. `decide` finishes the lifecycle: from the observer, a runner's settle or rejection, abort(), or the tick.
   */
  private openLife(record: AgentRecord, finish: Life["finish"]): Life {
    let resolve: (text: string) => void = () => {};
    record.promise = new Promise<string>((done) => {
      resolve = done;
    });
    const life: Life = {
      observed: false,
      tick: setInterval(() => {
        if (!record.ending) this.decide(record, life);
      }, quietMs),
      finish,
      resolve,
    };
    life.tick.unref();
    this.lives.set(record.id, life);
    return life;
  }

  /**
   * The run boundaries one lifecycle reports. Events from a lifecycle that is no longer the record's open one are
   * ignored: a finished run's session can still emit while it is torn down.
   */
  private observerFor(record: AgentRecord, life: Life): RunObserver {
    const open = () => this.lives.get(record.id) === life;
    return {
      runStarted: () => {
        if (!open()) return;
        life.observed = true;
        life.quiet = undefined;
        record.runSeq = (record.runSeq ?? 0) + 1;
        this.waking.delete(record.id);
        record.waiting = undefined;
      },
      agentEnded: () => {
        if (open()) record.ending = true;
      },
      runSettled: (run) => {
        if (!open()) return;
        life.observed = true;
        life.lastRun = run;
        setImmediate(() => this.decide(record, life));
      },
    };
  }

  /** A runner that resolves without reporting through the observer has its outcome taken from the resolution. */
  private runResolved(record: AgentRecord, life: Life, outcome: RunOutcome): void {
    if (this.lives.get(record.id) !== life) return;
    if (!life.observed) life.lastRun = outcome;
    this.decide(record, life);
  }

  private runRejected(record: AgentRecord, life: Life, error: unknown): void {
    if (this.lives.get(record.id) !== life) return;
    life.failed = { error };
    this.decide(record, life);
  }

  /**
   * Finishes a lifecycle once nothing keeps it running. Stays open while a run is in flight or the session is busy.
   * A failed run finishes at once; a stopped or soft-limited run finishes once idle. Pending background work parks
   * the record as waiting and releases its slot. Otherwise two quiet observations at least QUIET_MS apart, with the
   * same run sequence, finish it.
   */
  private decide(record: AgentRecord, life: Life): void {
    if (this.lives.get(record.id) !== life) return;
    // A stopped run whose runner never reports (its session was torn down) finishes on the tick once idle.
    if (!life.lastRun && !life.failed && !(life.observed && record.status === "stopped")) return;
    record.ending = false;
    if (record.transition) return;
    if (life.failed) {
      this.finalize(record, life);
      return;
    }
    const session = record.session;
    const busy = session !== undefined && (session.isStreaming || session.agent.state.isStreaming);
    if (busy) {
      life.quiet = undefined;
      return;
    }
    // A stopped record does not wait on deliveries: abort() must settle it even if a prompt never reports, or a wake
    // it queued never drains. An aborted loop returns without draining its steering queue, so `waking` may never clear.
    if (record.status === "stopped") {
      this.finalize(record, life);
      return;
    }
    // A report the cap asked for, whose notice is still owed: the record stays open across the report turn the notice
    // starts, which this check would otherwise finish before the child reads it. The stop block above still wins, and
    // the flag clears when the notice lands or its budget runs out.
    if (life.capNoticeOwed) {
      // A run that ends on an error or abort, or on a turn_end `end` decision, returns without another steering poll,
      // and a notice it queued is then still in the session's queue with the session idle and no timer left to send it
      // again. pi polls that queue at the start of a run, so the drain below starts a run that announces it; the only
      // thing left holding the record open would be the notice's own unnamed waking slot, for a poll that cannot come.
      // A notice that started a run cannot be here: that run announces it as its first turn opens, before any model request.
      if (!life.capNoticeQueued || !session?.agent.hasQueuedMessages()) {
        life.quiet = undefined;
        return;
      }
      life.capNoticeOwed = false;
      life.capNoticeQueued = undefined;
      if (this.waking.get(record.id) === undefined) this.waking.delete(record.id);
    }
    // A delivered prompt still in its preflight is not torn down under it, but a soft-limited run finishes once idle.
    if ((record.preflight ?? 0) > 0) {
      life.quiet = undefined;
      return;
    }
    this.flushNested(record.id);
    if (record.turnBudget?.softLimitReached) {
      this.finalize(record, life);
      return;
    }
    if (this.waking.has(record.id)) {
      life.quiet = undefined;
      return;
    }
    if (session && record.held?.length) {
      const held = record.held;
      record.held = undefined;
      this.flushHeld(record, session, held);
      life.quiet = undefined;
      return;
    }
    if (session?.agent.hasQueuedMessages()) {
      this.wake(record, session, CONTINUE_NOTICE);
      life.quiet = undefined;
      return;
    }
    const items = session ? this.pendingWork(session) : [];
    if (items.length > 0) {
      record.waiting = { since: record.waiting?.since ?? Date.now(), items };
      life.quiet = undefined;
      this.releaseHeld(record.id);
      this.drainQueue();
      return;
    }
    record.waiting = undefined;
    const runSeq = record.runSeq ?? 0;
    const now = Date.now();
    if (life.quiet?.runSeq !== runSeq) {
      life.quiet = { runSeq, at: now };
    } else if (now - life.quiet.at >= quietMs) {
      this.finalize(record, life);
    }
  }

  /**
   * Arms the run cap of one lifecycle: `maxBackgroundWait` of wall time from admission or resume, gate time included.
   * One interval steers the run to report before its boundary and interrupts it if no report arrived; nothing here
   * settles the record. Both timers are unref'd and cleared by `clearCap` at the lifecycle's final settle.
   */
  private armCap(record: AgentRecord, life: Life): void {
    const capMinutes = readPolicy(record.cwd ?? process.cwd()).maxBackgroundWait;
    record.capMinutes = capMinutes;
    this.armCapInterval(record, life, capMinutes * 60_000, Date.now() + capMinutes * 60_000);
  }

  /** Arms one interval's steer timer. The leads are derived here, so no caller has to carry them. */
  private armCapInterval(record: AgentRecord, life: Life, capMs: number, due: number): void {
    const leadMs = capMs >= CAP_FULL_LEAD_MINUTES * 60_000 ? CAP_STEER_LEAD_MS : capMs / 2;
    const steer = setTimeout(() => this.capSteer(record, life, capMs, due), Math.max(0, due - leadMs - Date.now()));
    steer.unref();
    this.capTimers.set(record.id, { steer, due });
  }

  /**
   * The interval's first stage: asks the child to report to its owner. Nothing is aborted and nothing is held; a steer
   * sent while a tool runs is read at the run's next loop poll. A parked dialog, a record whose run is not on its
   * session, or a wake already in flight re-checks rather than dropping the event.
   */
  private capSteer(record: AgentRecord, life: Life, capMs: number, due: number): void {
    if (this.lives.get(record.id) !== life || this.capTimers.get(record.id)?.due !== due) return;
    const session = record.session;
    if (record.dialog || record.status !== "running" || !session || this.waking.has(record.id)) {
      this.retryCapEvent(record, life, "steer", () => this.capSteer(record, life, capMs, due));
      return;
    }
    const steerAt = Date.now();
    life.capSteerAt = steerAt;
    this.wake(record, session, CAP_REPORT_STEER, {
      failed: () => {
        life.capSteerAt = undefined;
        this.retryCapEvent(record, life, "steer", () => this.capSteer(record, life, capMs, due));
      },
    });
    this.onCapEvent?.({ kind: "headsUp", id: record.id, at: steerAt, startedAt: record.startedAt, capMinutes: record.capMinutes });
    const interrupt = setTimeout(() => void this.capInterrupt(record, life, capMs, due), this.gapFor(capMs));
    interrupt.unref();
    this.capTimers.set(record.id, { ...this.capTimers.get(record.id)!, interrupt });
  }

  /** The steer-to-interrupt gap: a minute at caps of three minutes or more, a quarter of the cap below that. */
  private gapFor(capMs: number): number {
    return capMs >= CAP_FULL_LEAD_MINUTES * 60_000 ? CAP_STEER_LEAD_MS - CAP_INTERRUPT_LEAD_MS : capMs / 4;
  }

  /**
   * The interval's second stage. A report accepted since the steer satisfies the interval; nothing else does. A run
   * whose tool is in flight is aborted first, because a steer queued before an abort is swallowed by the aborted run:
   * abort, await, re-check, then the notice that requires the report. Nothing here writes a status, a label or a settle.
   */
  private async capInterrupt(record: AgentRecord, life: Life, capMs: number, due: number): Promise<void> {
    if (this.lives.get(record.id) !== life || this.capTimers.get(record.id)?.due !== due) return;
    const close = () => this.closeInterval(record, life, capMs, due);
    const again = () => void this.capInterrupt(record, life, capMs, due);
    // No steer stands (its send failed, or it was never sent): nothing holds the child to a report.
    if (life.capSteerAt === undefined) return close();
    // A report since the steer satisfies the interval: nothing is interrupted.
    if ((life.reportAt ?? 0) >= life.capSteerAt) return close();
    const session = record.session;
    if (record.dialog || record.status !== "running" || !session) {
      this.retryCapEvent(record, life, "interrupt", again);
      return;
    }
    // An unnamed slot is taken as this interval's own, as before: `flushNested` and decide's continuation wake hold
    // unnamed slots too, and the stage's notice follows either. A named slot is a held batch's and is left alone: its
    // texts are recorded there, so the stage re-checks instead of taking or clearing it, and a slot that never clears
    // reaches the give-up rather than re-checking forever.
    if (this.waking.get(record.id) !== undefined) {
      life.capSlotChecks = (life.capSlotChecks ?? 0) + 1;
      if (life.capSlotChecks < CAP_GIVE_UP_ATTEMPTS) {
        this.retryCapEvent(record, life, "interrupt", again);
        return;
      }
      this.giveUpCap(life, CAP_INTERRUPT_GAVE_UP, close);
      return;
    }
    if (!(session.isStreaming || session.agent.state.isStreaming) || session.agent.state.pendingToolCalls.size === 0) {
      // Idle or between steps: the notice alone wakes it, and there is no tool to cut.
      this.capReportNotice(record, life, session, close, again);
      return;
    }
    // The waking slot is held across the await: flushNested and the held-input wake must not start a run in between.
    this.waking.set(record.id, undefined);
    const pendingTools = session.agent.state.pendingToolCalls.size;
    const started = Date.now();
    try {
      await session.abort();
    } catch (error) {
      if (this.lives.get(record.id) === life) this.waking.delete(record.id);
      console.warn(`[pi-subagents] run-cap interrupt failed for ${record.id}: ${error instanceof Error ? error.message : String(error)}`);
      // The abort may have taken effect before it threw: the notice goes anyway, and the owed-report flag keeps the
      // record open across the report turn it starts.
      if (record.status === "running" && record.session === session) {
        this.capReportNotice(record, life, session, close, again);
        return;
      }
      return close();
    }
    // finalize has already cleared the slot; a resumed lifecycle may own it now.
    if (this.lives.get(record.id) !== life) return;
    this.waking.delete(record.id);
    // A user stop, a TaskStop or a parent's end inside the await wins: no notice, and no new timer (clearCap ran).
    if (record.status !== "running" || record.session !== session) return;
    this.onCapEvent?.({ kind: "interrupt", id: record.id, at: started, startedAt: record.startedAt, capMinutes: record.capMinutes, pendingTools, abortMs: Date.now() - started });
    this.capReportNotice(record, life, session, close, again);
  }

  /**
   * Sends the notice that requires the report, and keeps `capNoticeOwed` set until the child observes it: the notice
   * opens the report turn the record must stay open for, which `decide` would otherwise finish before the child reads
   * it. The interval closes when the notice lands. A send that fails -- it throws, or the session takes it and never
   * announces it -- keeps the flag and retries, and `decide` cannot finalize in between, whatever the clock does, until
   * the budget runs out: a session that no longer reads the notice would otherwise keep the run open forever. Only a
   * send that started no run is timed, so a busy child is never spent as an unread one. One attempt fails once,
   * whichever of its two failure signals fires first, so it cannot spend two attempts or arm two re-checks.
   */
  private capReportNotice(record: AgentRecord, life: Life, session: AgentSession, close: () => void, again: () => void): void {
    const attempt = (life.capNoticeAttempts ?? 0) + 1;
    life.capNoticeAttempts = attempt;
    life.capNoticeOwed = true;
    let spent = false;
    const failed = () => {
      if (spent) return;
      spent = true;
      if (attempt < CAP_GIVE_UP_ATTEMPTS) {
        this.retryCapEvent(record, life, "interrupt", again);
        return;
      }
      // Budget spent: the flag clears so the record settles on its own end, and the note names what the cap could not do.
      this.giveUpCap(life, CAP_NOTICE_GAVE_UP, close);
    };
    // A send to a session that is streaming is queued behind the step it is in -- with or without a tool call, since
    // `abort()` returns only once the run is idle -- and announced at that run's next poll, however long it takes: a
    // child that is busy is not a child that stopped reading, so it gets no deadline and waits on the interval's own
    // timers. A send to an idle session starts its run in the same tick, so a session still streaming when the deadline
    // fires has taken the notice: its run announces it once `_prepareRun` returns, however long compaction or the
    // `before_agent_start` hooks take, and the deadline must not spend that send. Only a send that started no run --
    // one deferred behind `agent_settled` -- is still idle there, and that is the send the deadline bounds.
    const queuedBehindRun = session.isStreaming || session.agent.state.isStreaming;
    life.capNoticeQueued = queuedBehindRun;
    const deadline = queuedBehindRun
      ? undefined
      : setTimeout(() => {
          if (this.lives.get(record.id) !== life || this.capTimers.get(record.id)?.deadline !== deadline) return;
          if (session.isStreaming || session.agent.state.isStreaming) return;
          this.waking.delete(record.id);
          failed();
        }, CAP_SEND_DEADLINE_MS);
    if (deadline) {
      deadline.unref();
      this.capTimers.set(record.id, { ...this.capTimers.get(record.id)!, deadline });
    }
    this.wake(record, session, CAP_REPORT_NOTICE, {
      delivered: () => {
        if (deadline) clearTimeout(deadline);
        life.capNoticeOwed = false;
        close();
      },
      failed: () => {
        if (deadline) clearTimeout(deadline);
        failed();
      },
    });
  }

  /**
   * Ends this interval's cap event for good: the record settles on its own end, and `capNote` names the cause in its
   * result. The cap writes no status and no label, so the note is the only thing that tells the owner what happened.
   */
  private giveUpCap(life: Life, note: string, close: () => void): void {
    life.capNote = note;
    life.capNoticeOwed = false;
    close();
  }

  /**
   * Closes an interval and arms the next one: its boundary is one cap after this one. A park that ran past that boundary
   * re-anchors the next interval here instead, so it runs a full cap from now and its steer a full lead from now, rather
   * than firing the moment the park ends.
   */
  private closeInterval(record: AgentRecord, life: Life, capMs: number, due: number): void {
    if (this.lives.get(record.id) !== life) return;
    life.capNoticeOwed = false;
    life.capNoticeQueued = undefined;
    life.capNoticeAttempts = undefined;
    life.capSlotChecks = undefined;
    const now = Date.now();
    this.armCapInterval(record, life, capMs, due + capMs > now ? due + capMs : now + capMs);
  }

  /** How often a cap event this interval skipped re-checks: a parked dialog, a wake in flight, a record with no run. */
  private static readonly PARKED_CAP_RECHECK_MS = 30_000;

  /**
   * Re-arms one cap event this interval could not act on. The interval keeps its boundary; only the event that skipped
   * is replaced, and one that still cannot act at the next check repeats.
   */
  private retryCapEvent(record: AgentRecord, life: Life, which: "steer" | "interrupt", again: () => void): void {
    const timers = this.capTimers.get(record.id);
    if (!timers) return;
    const timer = setTimeout(() => {
      if (this.lives.get(record.id) !== life) return;
      again();
    }, AgentManager.PARKED_CAP_RECHECK_MS);
    timer.unref();
    this.capTimers.set(record.id, which === "steer" ? { ...timers, steer: timer } : { ...timers, interrupt: timer });
  }

  private clearCap(id: string): void {
    const timers = this.capTimers.get(id);
    if (!timers) return;
    clearTimeout(timers.steer);
    if (timers.interrupt) clearTimeout(timers.interrupt);
    if (timers.deadline) clearTimeout(timers.deadline);
    this.capTimers.delete(id);
  }

  /** Counts a SendMessage from `senderAgentId` to its owner as the report the run cap asks for. */
  noteOwnerReport(senderAgentId: string): void {
    const life = this.lives.get(senderAgentId);
    if (!life) return;
    const at = Date.now();
    life.reportAt = at;
    const record = this.agents.get(senderAgentId);
    this.onCapEvent?.({ kind: "report", id: senderAgentId, at, startedAt: record?.startedAt, capMinutes: record?.capMinutes });
  }

  /**
   * Starts a run, or steers the running one, with a custom message the fork owns. The record counts as busy from the
   * send until the message's `message_start` is observed on the session, or until the send throws. `delivered` runs at
   * the observation; `failed` runs when the send throws. The waking slot the send takes names no text of its own: a
   * finish names only what a held batch recorded there. The batch id is random, not a counter: a reloaded activation
   * shares the session with the previous activation's subscriptions, and a counter restarted at 1 would let a stale
   * listener match the new wake, splice itself out during the session's emit, and skip the new listener.
   */
  private wake(
    record: AgentRecord,
    session: AgentSession,
    content: string,
    {
      delivered,
      failed,
      from,
      track = true,
      customType = WAKE_TYPE,
      display = false,
      batch = `${record.id}:${randomUUID()}`,
    }: {
      delivered?: () => void;
      failed?: () => void;
      /** The sender of a framed held input: its details name it, and the custom type is the agent message's. */
      from?: string;
      /**
       * False when a batch of sends tracks the record's waking slot itself; this send then neither sets nor clears it. The
       * accepted-wake account stays the send's own: the batch clears it when its last message is announced or fails.
       */
      track?: boolean;
      customType?: string;
      display?: boolean;
      batch?: string;
    } = {},
  ): void {
    if (track) this.waking.set(record.id, undefined);
    let observed = false;
    const off = session.subscribe((event) => {
      if (observed || event.type !== "message_start" || event.message.role !== "custom") return;
      if (event.message.customType !== customType || batchOf(event.message.details) !== batch) return;
      observed = true;
      // pi's emit walks its live listener array: splicing this listener out mid-emit would skip the one after it.
      queueMicrotask(off);
      if (track) {
        this.waking.delete(record.id);
        this.acceptedWakes.delete(record.id);
      }
      delivered?.();
    });
    session
      .sendCustomMessage(
        { customType, content, display, details: from === undefined ? { batch } : { from, batch } },
        { triggerTurn: true, deliverAs: "steer" },
      )
      .then(() => {
        // An accepted send the session has not announced leaves the record counted as woken-unobserved: the session still
        // runs it, so a hand-over must not hand its nested results on a second time.
        if (!observed) this.acceptedWakes.add(record.id);
      })
      .catch((err: unknown) => {
        off();
        if (track) this.waking.delete(record.id);
        console.warn(`[pi-subagents] wake ${record.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        failed?.();
      });
  }

  /**
   * Wakes a session with the input parked in its ending window, one message per item and in order: a message an agent
   * sent goes out as the agent-message custom type with its sender in `details`, the owner's text stays a wake. The
   * batch owns the record's waking slot until every send is observed or fails, so the finish check cannot settle over
   * a half-sent batch, and the loss report still names the raw texts rather than the frames. It is one wake for the
   * record's accepted-wake account too, and that account ends only with the batch's last message: a send the session took
   * without announcing it keeps the record counted, so the reload hand-over leaves this parent's in-flight nested results
   * on this activation instead of nudging them a second time.
   */
  private flushHeld(record: AgentRecord, session: AgentSession, held: QueuedInput[]): void {
    let pending = held.length;
    this.waking.set(record.id, held.map((input) => input.text).join("\n\n"));
    const settled = () => {
      if (--pending > 0) return;
      this.waking.delete(record.id);
      // The batch's accepted-wake account ends with its last message, not its first announcement: a sibling the session
      // took without announcing it still runs, so the hand-over must not nudge this parent's nested results a second time.
      this.acceptedWakes.delete(record.id);
    };
    for (const input of held) {
      this.wake(record, session, renderInput(input), {
        from: input.from,
        track: false,
        customType: input.from ? AGENT_MESSAGE_TYPE : WAKE_TYPE,
        display: input.from !== undefined,
        delivered: settled,
        failed: settled,
      });
    }
  }

  /**
   * Queues a nested child's result for its owning parent. Results that settle within NUDGE_HOLD_MS of the parent's first
   * queued one go out as one message. A parent that is no longer live takes nothing, so the child stays listed until its
   * own parent settles.
   */
  deliverNested(child: AgentRecord, content: string): void {
    const parentId = child.parentAgentId;
    const parent = parentId ? this.getRecord(parentId) : undefined;
    // An owner abort is the parent's own stop, not a result to hand on.
    if (!parentId || !parent || child.ownerAborted) return;
    // A paused child's parent ended its run: its partial result stays in the record for a pull, and the
    // parent's resume takes it from there. Waking a settled parent for it would be the pause undone.
    if (child.endedBy === "pause") return;
    if (!parent.session) {
      // A settled parent is resumed with the result; its finish is then its one notification to its owner.
      this.resumeNested(parentId, [{ child, content }]);
      return;
    }
    const batch = this.nestedBatches.get(parentId);
    if (batch) {
      batch.entries.push({ child, content });
      return;
    }
    this.nestedBatches.set(parentId, { entries: [{ child, content }], timer: this.armNested(parentId) });
  }

  /**
   * Sends a parent's queued nested results as one notification, dropping children pulled since they settled. While an
   * earlier wake is unobserved the batch waits, since one message is in flight per parent. An emptied batch sends nothing.
   */
  private flushNested(parentId: string): void {
    const batch = this.nestedBatches.get(parentId);
    if (!batch) return;
    clearTimeout(batch.timer);
    if (this.waking.has(parentId)) {
      batch.timer = this.armNested(parentId);
      return;
    }
    this.nestedBatches.delete(parentId);
    const parent = this.getRecord(parentId);
    const entries = batch.entries.filter((entry) => !entry.child.resultDelivered);
    if (!parent || entries.length === 0) return;
    const session = parent.session;
    if (!session) {
      // The parent settled (or drained) while its batch waited: its resume takes the results instead.
      this.resumeNested(parentId, entries);
      return;
    }
    // A parent whose nested sends keep failing takes no more: its children stay pullable and its finish names them.
    if ((this.nestedSendFailures.get(parentId) ?? 0) >= NESTED_SEND_ATTEMPTS) {
      for (const entry of entries) entry.child.nestedStalled = true;
      return;
    }
    for (const entry of entries) this.nestedInFlight.add(entry.child);
    this.wake(parent, session, entries.map((entry) => entry.content).join("\n\n"), {
      customType: NOTIFICATION_TYPE,
      display: true,
      delivered: () => {
        this.nestedSendFailures.delete(parentId);
        // A child the parent's finish already named left the in-flight set: it is not delivered by this observation.
        for (const entry of entries) {
          if (!this.nestedInFlight.delete(entry.child)) continue;
          entry.child.resultDelivered = true;
        }
      },
      failed: () => {
        // A send that never reached the parent: its children go back to a batch, unless the parent's finish named them.
        const live = entries.filter((entry) => this.nestedInFlight.delete(entry.child));
        if (live.length === 0) return;
        const failures = (this.nestedSendFailures.get(parentId) ?? 0) + 1;
        this.nestedSendFailures.set(parentId, failures);
        if (failures < NESTED_SEND_ATTEMPTS) {
          for (const entry of live) this.deliverNested(entry.child, entry.content);
          return;
        }
        for (const entry of live) entry.child.nestedStalled = true;
        const ids = live.map((entry) => entry.child.id).join(", ");
        console.warn(`[pi-subagents] ${parentId} refused nested result(s) ${ids} after ${failures} sends; they stay pullable`);
      },
    });
  }

  /**
   * Reads a session's totals into its record: lifetime, the ancestors' display rows, and the
   * parent's pool. One read, one delta, updated baseline — so two reads in a tick cannot
   * double-report, and a read that arrives before pi's append is picked up by the next one.
   *
   * This is the only place a subagent's spend is read. `getSessionStats()` sums every usage
   * bucket pi counts over the whole session file, so nothing here re-derives pi's buckets.
   */
  private readRecordUsage(record: AgentRecord): LifetimeUsage | undefined {
    const session = record.session;
    if (!session) return undefined;
    let read: { stats: LifetimeUsage; delta: LifetimeUsage };
    try {
      // A retired record has no session (`retireSession` clears it), so the guard above returns for it; the settle
      // read in afterRun already flushed its tail. This catch only keeps a throwing read from failing the caller.
      read = readSessionUsage(session, record.usageBaseline);
    } catch {
      return undefined;
    }
    // An absent baseline seeds and never deltas (readSessionUsage returns a zero delta for it): the file's whole
    // total becomes this record's own part, with the fold added on top because a descendant's spend sits in a
    // different session file. Every object is a fresh copy: the fold below mutates lifetimes, so a lifetime shared
    // with the baseline would inflate that baseline and swallow this record's own next delta.
    if (record.usageBaseline === undefined) {
      record.usageBaseline = { ...read.stats };
      record.lifetimeUsage = { ...read.stats };
      if (record.foldedUsage) addUsage(record.lifetimeUsage, record.foldedUsage);
      // Nothing before this read was watched, so the pool may only raise its frontier to this
      // total: a marker written later must claim it, or a recovery would re-book the file's history.
      this.onUsage?.(record, { input: 0, output: 0, cacheWrite: 0 }, "seed");
      return undefined;
    }
    record.usageBaseline = { ...read.stats };
    if (isEmptyUsage(read.delta)) return undefined;
    addUsage(record.lifetimeUsage, read.delta);
    // The pool's sink, and the live subagents:usage event. Called once per record and before the fold: a record's
    // own lifetime is double-booked into its ancestors, so deriving the pool from records would count it twice.
    this.onUsage?.(record, read.delta, "growth");
    for (let id = record.parentAgentId; id !== undefined; ) {
      const ancestor = this.getRecord(id);
      if (!ancestor) break;
      addUsage(ancestor.lifetimeUsage, read.delta);
      ancestor.foldedUsage ??= { input: 0, output: 0, cacheWrite: 0 };
      addUsage(ancestor.foldedUsage, read.delta);
      id = ancestor.parentAgentId;
    }
    return read.delta;
  }

  /** Resumes a parent that is no longer live with its nested results as one message; each child is delivered once it lands. */
  private resumeNested(parentId: string, entries: { child: AgentRecord; content: string }[]): void {
    const content = entries.map((entry) => entry.content).join("\n\n");
    void this.deliver(parentId, content).then((outcome) => {
      if (outcome) {
        // No child here ran again before this mark: a nested child is not resumed while its parent is not live
        // (`endedParentRefusal`), so the mark cannot land on a later run (#358).
        for (const entry of entries) entry.child.resultDelivered = true;
        return;
      }
      // Left unmarked: each child stays pullable from its own record.
      const ids = entries.map((entry) => entry.child.id).join(", ");
      console.warn(`[pi-subagents] ${parentId} refused nested result(s) ${ids}; they stay pullable`);
    });
  }

  /**
   * Forgets the nested notice of a child's earlier run once the child runs again. One still in its parent's batch is
   * dropped, as the main session's batch drops a resumed record. One already sent stays in the parent's session and
   * lands there, but no longer marks the child delivered, so the new run stays the parent's background work.
   */
  private dropNestedNotice(child: AgentRecord): void {
    this.nestedInFlight.delete(child);
    const parentId = child.parentAgentId;
    const batch = parentId ? this.nestedBatches.get(parentId) : undefined;
    if (!parentId || !batch) return;
    batch.entries = batch.entries.filter((entry) => entry.child !== child);
    if (batch.entries.length > 0) return;
    clearTimeout(batch.timer);
    this.nestedBatches.delete(parentId);
  }

  /**
   * Takes the nested results still waiting for a reload hand-over: those debounced in a batch and those in a wake sent but not
   * observed here. The timers are cleared. A wake pi accepted for a streaming parent sits in that session's queue or is the run it just
   * started; one deferred behind the parent's agent_settled is accepted at once. The session outlives this activation, so this
   * activation's listener still observes either. Such a child
   * stays in flight, since a nudge would deliver it twice. A child that ran again after its batch was sent is in neither
   * structure: its new run reports on its own. Each other one comes back as a `{ id, target }` nudge, so the adopter
   * delivers it to its parent exactly once.
   */
  takeNestedPending(): NudgeEntry[] {
    const taken: NudgeEntry[] = [];
    for (const [parentId, batch] of this.nestedBatches) {
      clearTimeout(batch.timer);
      for (const entry of batch.entries) {
        if (!entry.child.resultDelivered) taken.push({ id: entry.child.id, target: parentId });
      }
    }
    this.nestedBatches.clear();
    for (const child of this.nestedInFlight) {
      const parentId = child.parentAgentId;
      if (parentId && (this.getRecord(parentId)?.session?.isStreaming || this.acceptedWakes.has(parentId))) continue;
      this.nestedInFlight.delete(child);
      if (parentId) taken.push({ id: child.id, target: parentId });
    }
    return taken;
  }

  private armNested(parentId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.flushNested(parentId), NUDGE_HOLD_MS);
    timer.unref();
    return timer;
  }

  /** Background work the session's providers still report. A provider that throws or returns unusable output holds nothing open (warned once per name), and a nested result its parent refused (`nestedStalled`) does not hold the parent open. */
  private pendingWork(session: AgentSession): string[] {
    const sessionIds = sessionIdentityForms(session.sessionManager);
    const context = { sessionId: sessionIds[0] ?? "", sessionIds, nowMs: Date.now() };
    const items: string[] = [];
    for (const provider of listBackgroundWorkProviders()) {
      const own: string[] = [];
      try {
        const listed = provider.listActiveWork(context);
        if (typeof listed?.[Symbol.iterator] !== "function") throw new TypeError("listActiveWork() returned no iterable list");
        for (const work of listed) {
          if (typeof work?.id !== "string") {
            this.warnBrokenProvider(provider.name, "returned an item without a string id; skipping that item");
            continue;
          }
          if (!this.getRecord(work.id)?.nestedStalled) own.push(work.id);
        }
        items.push(...own);
      } catch (err) {
        this.warnBrokenProvider(provider.name, `failed (${err instanceof Error ? err.message : String(err)}); treating it as nothing pending`);
      }
    }
    return items;
  }

  /** Logs a broken provider once per name for this activation. */
  private warnBrokenProvider(name: string, problem: string): void {
    if (this.brokenProviders.has(name)) return;
    this.brokenProviders.add(name);
    console.warn(`[pi-subagents] background-work provider "${name}" ${problem}`);
  }

  /** Ends the lifecycle: the terminal state, then afterRun (slot, teardown), then the record's promise. */
  private finalize(record: AgentRecord, life: Life): void {
    this.lives.delete(record.id);
    clearInterval(life.tick);
    this.clearCap(record.id);
    record.ending = false;
    record.waiting = undefined;
    const unsent = this.waking.get(record.id);
    this.waking.delete(record.id);
    this.acceptedWakes.delete(record.id);
    this.nestedSendFailures.delete(record.id);
    const notes = [this.dropUndelivered(record, unsent), this.nameUnobservedNested(record.id), life.capNote ?? ""].filter(Boolean);
    const finished = life.finish(life.lastRun ?? { text: "", aborted: false, steered: false }, life.failed);
    this.onCapEvent?.({ kind: "settle", id: record.id, at: Date.now(), startedAt: record.startedAt, capMinutes: record.capMinutes, status: record.status, limitReason: record.limitReason, timeLimit: record.timeLimit });
    const text = notes.length > 0 ? [finished, ...notes].join("\n\n") : finished;
    if (notes.length > 0) record.result = text;
    void this.afterRun(record).then(() => life.resolve(text));
  }

  /**
   * Names the nested results a finishing parent never got to deliver: those still debounced in its batch and those in a batch
   * sent but not yet observed. Each leaves its batch or the in-flight set, so nothing delivers it later and a late observation
   * does not mark it delivered; it stays pullable. A child whose result the parent refused after NESTED_SEND_ATTEMPTS sends is
   * named too. Returns a note naming them for the result, or "" when none.
   */
  private nameUnobservedNested(parentId: string): string {
    const ids: string[] = [];
    const batch = this.nestedBatches.get(parentId);
    if (batch) {
      clearTimeout(batch.timer);
      this.nestedBatches.delete(parentId);
      for (const entry of batch.entries) {
        if (!entry.child.resultDelivered) ids.push(entry.child.id);
      }
    }
    for (const child of this.nestedInFlight) {
      if (child.parentAgentId !== parentId) continue;
      this.nestedInFlight.delete(child);
      ids.push(child.id);
    }
    for (const child of this.listAgents()) {
      if (child.parentAgentId === parentId && child.nestedStalled && !child.resultDelivered) ids.push(child.id);
    }
    return ids.length > 0 ? `Nested results not delivered because the agent finished first: ${ids.join(", ")}.` : "";
  }

  /**
   * Drops input a finishing record will never run: parked input, input queued before the session existed, and the
   * session's queued messages, and the input an unobserved wake carried. Returns a note naming them for the result, or
   * "" when nothing was dropped.
   */
  private dropUndelivered(record: AgentRecord, unsent?: string): string {
    const lost = [...(unsent ? [unsent] : []), ...(record.held ?? []).map((input) => input.text), ...(record.pendingSteers ?? []).map((input) => input.text)];
    // A framed steer never enters the session's own prompt queue, so `clearQueue` cannot report it: `sentFramed` holds
    // every one pi has not started, which is why the report does not read the agent's queue preview — that preview is
    // one message long on pi's default one-at-a-time steering mode.
    lost.push(...(record.sentFramed ?? []).map((sent) => sent.content));
    record.held = undefined;
    record.pendingSteers = undefined;
    record.sentFramed = undefined;
    const queued = record.session?.clearQueue();
    if (queued) lost.push(...queued.steering, ...queued.followUp);
    if (lost.length === 0) return "";
    const quoted = lost.map((text) => `"${text}"`).join(", ");
    return `Input not delivered because the agent finished first: ${quoted}.`;
  }

  /**
   * Announces a settled run to the completion surface, once per run. A hand-over carries `notified`, so the
   * activation that adopts a settled subtree does not announce a parent the old activation already reported.
   * A draining manager announces no top-level record: the adopter does. A nested result still reaches its parent here.
   */
  private notifyCompleted(record: AgentRecord, shutdown = false): void {
    if (!this.onComplete || record.notified) return;
    if (this.handover && !record.parentAgentId) return;
    record.notified = true;
    // A shutdown stop already wrote its settle entry (abortAll); every other settle writes it here. A paused
    // child writes none: its spawn entry stays open, so a crash rebuilds it as `interrupted`, the resumable status
    // — with the pause cause on that entry, so recovery does not report it as a crash victim (#298).
    if (!this.stopLedgered.delete(record.id)) {
      if (record.endedBy === "pause") this.ledgerPause(record);
      else this.ledgerSettle(record, shutdown);
    }
    try { this.onComplete(record); } catch { /* ignore completion side-effect errors */ }
  }

  /**
   * A resumed parent reports the children that crashed with it now: an interrupted child's settle entry, then the
   * wake. Its resume needs no re-pointing here — a child's writer follows the parent's live session on every write.
   */
  private reportCrashedChildren(parentId: string): void {
    for (const child of this.agents.values()) {
      if (child.parentAgentId !== parentId) continue;
      // A paused child is not a crash to report: the parent's resume names it in the paused-children note, and a
      // nested delivery is dropped for it anyway (#298).
      if (child.status === "interrupted" && child.endedBy !== "pause" && !child.notified) this.notifyCompleted(child);
    }
  }

  /**
   * Shows a live child's cache miss on the main session, as pi shows one on its own (#372): checked on each completed
   * assistant message of the session a spawn or a reopen bound, so a resumed child is watched as a fresh one is. An
   * aborted or failed request is skipped, as pi skips it. The listener goes with the session. A throw stays here: it
   * must not break pi's walk over the session's listeners.
   */
  private watchCacheMisses(record: AgentRecord, session: AgentSession): void {
    session.subscribe((event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      if (event.message.stopReason === "aborted" || event.message.stopReason === "error") return;
      try {
        const sink = this.cacheMissNotices;
        if (!sink?.enabled()) return;
        const miss = detectCacheMiss(session.sessionManager.getEntries(), event.message, session.modelRuntime);
        const text = miss && cacheMissNoticeText(agentRef(record), miss);
        if (text) sink.show(record, text);
      } catch (err) {
        console.warn(`[pi-subagents] cache-miss check for ${record.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /**
   * Appends a ledger entry to the record's ledger: the parent's session file for a nested record, the root session
   * for a top-level one. A failed write is logged; recovery's same-process rule covers it.
   */
  private writeLedger(record: AgentRecord, customType: string, data: object): void {
    try {
      if (record.parentAgentId !== undefined) {
        this.appendToParent(record.parentAgentId, customType, data);
        return;
      }
      this.rootLedgerWriters.get(record.id)?.appendEntry(customType, data);
    } catch (err) {
      console.warn(`[pi-subagents] ledger write ${customType} for ${record.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Appends a nested record's entry to its parent's session file: through the parent's live session when it has one,
   * else by opening the file its record names. A parent's settle tail pauses its children before `retireSession`, so
   * a child's own settle and its pause rewrite can land with no session left behind the parent (#333).
   */
  private appendToParent(parentId: string, customType: string, data: object): void {
    const parent = this.getRecord(parentId);
    const sessionManager = parent?.session?.sessionManager ?? (parent?.sessionFile ? openChildSession(parent.sessionFile) : undefined);
    if (!sessionManager) throw new Error(`its parent ${parentId} has no session file`);
    sessionManager.appendCustomEntry(customType, data);
  }

  /** The root activation's writer for accounted entries, re-pointed at every root session_start (reload included). */
  setAccountedWriter(writer: LedgerWriter | undefined): void {
    this.accountedWriter = writer;
  }

  /**
   * Writes one accounted entry through the root writer. Returns whether it landed: a failed append is
   * logged and continues, because this runs on a hot path — every root session start — where a throw
   * would cost the session. A missing stamp costs at most one over-book at the next recovery.
   */
  private writeAccounted(agents: Record<string, AccountedTotal>): boolean {
    if (!this.accountedWriter) return false;
    try {
      this.accountedWriter.appendEntry(ACCOUNTED_ENTRY, { v: ACCOUNTED_VERSION, agents });
      return true;
    } catch (err) {
      console.warn(`[pi-subagents] accounted entry write failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Stamps this session's file as written by a build that books its children's spend, and carries the
   * legacy seeds a pre-#272 file needs. Written on every root session_start, empty when there is nothing
   * to seed: a fork copies its source's stamp and `ownEntries` drops it, so a fork with no stamp of its
   * own would look legacy on its next start and re-book every surviving child's lifetime.
   */
  stampUsageAccounting(seeds: Record<string, AccountedTotal> = {}): boolean {
    return this.writeAccounted(seeds);
  }

  /**
   * Sets a recovered record's spend from its child session file, so its row shows the total and its
   * ancestors fold it once. The parent's own totals are booked separately (`bookSpend`), not here: a
   * record that has already left the manager has no row left to fix.
   */
  applyRecoveredUsage(id: string, total: LifetimeUsage): void {
    const record = this.agents.get(id);
    if (!record) return;
    // The same growth rule as a live read, so a recovered total's per-account split grows the
    // ancestors' breakdowns key by key instead of arriving as an unattributed lump.
    const delta = excessUsage(total, record.usageBaseline ?? { input: 0, output: 0, cacheWrite: 0 });
    record.usageBaseline = { ...total };
    record.lifetimeUsage = { ...total };
    if (record.foldedUsage) addUsage(record.lifetimeUsage, record.foldedUsage);
    for (let ancestorId = record.parentAgentId; ancestorId !== undefined; ) {
      const ancestor = this.getRecord(ancestorId);
      if (!ancestor) break;
      addUsage(ancestor.lifetimeUsage, delta);
      ancestor.foldedUsage ??= { input: 0, output: 0, cacheWrite: 0 };
      addUsage(ancestor.foldedUsage, delta);
      ancestorId = ancestor.parentAgentId;
    }
  }

  /**
   * The ledger trace a pause leaves: no settle entry, and the spawn entry rewritten with `endedBy: "pause"` (#298).
   * The entry stays open, which is what keeps the child resumable; the cause is what keeps recovery from reporting it
   * as a crash victim. An older ledger has no such field, and recovery reads the parent's settle entry instead.
   */
  private ledgerPause(record: AgentRecord): void {
    if (!record.sessionFile) return;
    this.writeLedger(record, "subagent-spawned", spawnedEntry(record, record.sessionFile, currentOwnerStamp()));
  }

  /** The settle entry: the record's final status, written into the spawner's session. A shutdown stop is marked. */
  ledgerSettle(record: AgentRecord, shutdown = false): void {
    this.writeLedger(record, "subagents:record", {
      id: record.id, type: record.type, description: record.description,
      status: record.status, result: record.result, error: record.error,
      startedAt: record.startedAt, completedAt: record.completedAt,
      shutdown: shutdown || undefined,
      // What a resume needs and the record cannot keep across a crash: the branch
      // the settle kept (absent when nothing changed) and the checkout's HEAD.
      worktree: record.worktree ? { branch: record.worktreeResult?.branch, baseSha: record.worktree.baseSha } : undefined,
    });
  }

  /**
   * Records that a nested run stopped before its spawn entry was named: the marker goes into the parent's file, where
   * `shutdownStops` reads the stop, so the next restart names it no more (#333).
   */
  ledgerShutdownNotice(parentId: string, ids: string[]): void {
    try {
      this.appendToParent(parentId, SHUTDOWN_NOTICE_ENTRY, { v: LEDGER_VERSION, ids, visible: true });
    } catch (err) {
      console.warn(`[pi-subagents] shutdown notice for ${parentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Shared completion tail: release the slot, stop orphaned children, snapshot the session, notify, drain,
   * then tear the child session down. The slot is released before the teardown await, so a queued record
   * starts without waiting for it. `settled` flips only after teardown, and `record.promise` resolves then.
   */
  private async afterRun(record: AgentRecord): Promise<void> {
    record.transition = "teardown";
    // A run that ended without reporting a session file answers its agreement with what the record holds, so a
    // caller still waiting is not left on `record.promise` alone.
    this.reportSessionFile(record, record.sessionFile);
    this.releaseHeld(record.id);
    // Children spawned by this run must not outlive it — they are hidden from
    // every surface and reachable only through this agent, so an orphan would
    // burn tokens unseen. Only a deliberate stop kills them; every other end
    // (completion, error, turn limit) pauses them, so the parent
    // alone can continue them. Runs on every settle path, which is what also
    // covers a resumed turn: grandchildren follow transitively, each through its
    // own settle tail.
    // Each step is failure-safe: a throw here would strand `transition` and `settled = false` forever.
    try { this.endOwnedChildren(record, record.endedBy === "stop" ? "stop" : "pause"); } catch { /* keep the completion tail failure-safe */ }
    // The settle flush: the last read of the run's own session, so the completion report and the settled record
    // carry the run's tail (an assistant message's read lagged one object, and nothing follows it).
    // Child aborts start above, but their final deltas may arrive after this report; each still reaches the pool once.
    try { this.readRecordUsage(record); } catch { /* keep the completion tail failure-safe */ }
    const session = record.session;
    if (session) {
      try {
        // The last word on what this run ran on: a session that switched a model without the view
        // (an account rotation, a child extension's setModel) names it here, so every settled
        // surface reads the model the next resume restores (#264).
        adoptSessionModel(record, session);
        record.sessionSnapshot = snapshotSession(session);
        record.memoryEntries = captureMemoryEntries(session);
      } catch { /* the file keeps the transcript; the snapshot is best effort */ }
    }
    this.notifyCompleted(record);
    // A drain escape must not reject an already-fulfilled run promise or strand
    // `settled` — a stuck `settled = false` would refuse every later resume and
    // leave the queued records behind the freed slot unstarted.
    try { this.drainQueue(); } catch { /* keep the completion tail failure-safe */ }
    await this.retireSession(record);
    record.settled = true;
    this.releaseSettled();
    // Input parked during the teardown is delivered only now: a settled record takes a resume, an unsettled one refuses.
    this.endTransition(record);
  }

  /**
   * Detach the lifecycle, drop the session reference, then tear the child session down. `transition` stays set
   * until the teardown resolves, so resume, reopen and hand-over refuse the record meanwhile.
   */
  private async retireSession(record: AgentRecord): Promise<void> {
    dropChildDialogs(record.id);
    record.dialog = undefined;
    record.transition = "teardown";
    record.lifecycle?.detach();
    record.lifecycle = undefined;
    const session = record.session;
    record.session = undefined;
    try {
      if (session) await teardownChildSession(session);
    } finally {
      record.transition = undefined;
    }
  }

  /** Ends a teardown and hands over the input parked during it, as one resume of the finished record. */
  private endTransition(record: AgentRecord): void {
    record.transition = undefined;
    const parked = record.pendingInput;
    record.pendingInput = undefined;
    if (parked) this.flushParked(record.id, parked);
    this.handOverIdle();
  }

  /**
   * Delivers input that was answered "held" earlier, one delivery per item so each keeps its sender: the
   * first resumes a settled record (or steers a running one), the rest steer the run it started. A refusal
   * now cannot reach the sender, so it is reported once for the batch: every item of a hand-over usually dies
   * of the same cause, and a line per item would repeat the reason without adding one.
   */
  private flushParked(id: string, parked: QueuedInput[]): void {
    const reasons: string[] = [];
    const deliveries = parked.map((input) =>
      this.deliver(id, input.text, { from: input.from, fromId: input.fromId }).then(
        (outcome) => {
          if (outcome === false) reasons.push("refused after the hand-over ended");
        },
        (err: unknown) => reasons.push(err instanceof Error ? err.message : String(err)),
      ),
    );
    void Promise.all(deliveries).then(() => {
      if (reasons.length === 0) return;
      console.warn(
        `[pi-subagents] dropped ${reasons.length} of ${parked.length} input(s) parked for ${id}: ${[...new Set(reasons)].join("; ")}`,
      );
    });
  }

  /**
   * Settle a record whose run never started — stopped while queued, or stopped
   * by a `subagents:started` listener before the runner was wired. Reports the
   * stop through the completion surface exactly once and marks the record fully
   * unwound. No counter change: a never-started record never held a slot.
   *
   * `createdWorktree` says this spawn's prologue created the run's worktree.
   * Omit it on paths where it created none (a record stopped while queued, an
   * already-aborted parent signal, or a resume stopped during its start
   * prologue). A resumed record can still carry a worktree — recreate by this
   * resume, or the prior run's — and reclaiming that would clobber the prior
   * run's `worktreeResult`; the resume paths release it through
   * `releaseResumedWorktree` instead.
   */
  private settleStoppedWithoutRun(record: AgentRecord, createdWorktree = false, shutdown = false): void {
    // No run will ever report: a spawn result waiting on the agreement gets the record's own answer.
    this.reportSessionFile(record, record.sessionFile);
    record.status = "stopped";
    record.completedAt ??= Date.now();
    // No turn ever executed — zero the run-local counter so the completion
    // report cannot claim the presumed first turn.
    record.turnCount = 0;
    record.currentTool = undefined;
    // Reclaim a worktree created by the start prologue (a stop issued during
    // the `subagents:started` emit): the run never made changes, so this
    // removes the copy and its git registration outright.
    if (createdWorktree) this.reclaimWorktree(record);
    this.notifyCompleted(record, shutdown);
    record.settled = true;
  }

  /**
   * Best-effort reclamation of a worktree the start prologue created when the
   * run never executed: a throwing started listener on the spawn or queue
   * path, or a stop issued during the `subagents:started` emit. Removes the
   * copy and its git registration from its repo's common dir, records the
   * cleanup outcome, and clears the record's reference so no later path retries
   * it. Cleanup errors are ignored — the failure or stop that triggered the
   * reclaim is the actionable signal.
   */
  private reclaimWorktree(record: AgentRecord): void {
    const anchor = record.worktree?.commonDir;
    if (!record.worktree || !anchor) return;
    try {
      record.worktreeResult = cleanupWorktree(anchor, record.worktree, record.description);
    } catch { /* ignore cleanup errors */ }
    record.worktree = undefined;
  }

  /** True when a started listener stopped the record or aborted its controller
   *  during the synchronous `onStart` emit. */
  private stoppedInStartPrologue(record: AgentRecord): boolean {
    return record.status === "stopped" || record.abortController?.signal.aborted === true;
  }

  /**
   * End the nested children a settled parent owns: killed by a deliberate stop (`mode === "stop"`), paused by
   * any other end. Nested records are hidden from the UI and only their owner can consume them, so a child
   * outliving its parent would burn tokens unseen with no way to reach it. A paused child is the exception the
   * parent can reach: it stays stopped, undelivered and resumable through `deliver`, costs nothing while
   * paused, and is evicted with the parent's subtree once the pause ends. Grandchildren are covered transitively — each
   * end lands in that child's own settle path. A child that had already finished was not stopped: it keeps its
   * file and stays resumable through `deliver`.
   */
  private endOwnedChildren(parent: AgentRecord, mode: "stop" | "pause"): void {
    const stopped: string[] = [];
    for (const [id, record] of this.agents) {
      if (record.parentAgentId !== parent.id) continue;
      // Already paused by an earlier settle: only a removal of this parent's whole subtree may remove it, and a
      // second settle must not mark it delivered — that flag would evict it before the parent, at its own older
      // `completedAt`, while its spawn entry is still open. A pause nobody can continue is ended here, at the
      // parent's end, unless a resume of that parent already ended it with its note (#361); no display or filter path
      // writes (#341).
      if (record.endedBy === "pause") {
        if (!this.reopenable(record)) this.endPause(record);
        continue;
      }
      if (mode === "pause" && record.status === "running") {
        // Flagged before the abort: a settle the abort triggers must already see the pause.
        this.abort(id, "pause");
        continue;
      }
      const live = record.status === "queued" || record.status === "running";
      // Flagged before the abort: a settle the abort triggers must already see the owner's stop.
      if (live) {
        record.ownerAborted = true;
        stopped.push(id);
      }
      // The parent's stopper ended this child too: a model's stop never reads as THE USER on any record.
      this.abort(id, "stop", parent.stoppedBy);
      // The owning parent ended, so no one can pull this child's result: it is delivered, which lets the
      // parent's eviction take it with the subtree.
      record.resultDelivered = true;
    }
    if (stopped.length > 0) {
      const note = `stopped with parent: ${stopped.join(", ")}`;
      parent.result = parent.result ? `${parent.result}\n\n${note}` : note;
    }
  }

  /** Start queued agents up to the concurrency limit. */
  private drainQueue() {
    while (this.slotFifo.length > 0 && !this.poolFull()) {
      const next = this.slotFifo.shift()!;
      if (next.kind === "gate") {
        this.slotHolders.add(next.id);
        this.endGate(next, "granted");
        continue;
      }
      const record = this.agents.get(next.id);
      if (record?.status !== "queued") continue;
      this.startQueued(next.id, record, next.args);
    }
  }

  /** Starts a queued spawn. A throw parks on the record as an error, so the FIFO keeps draining. */
  private startQueued(id: string, record: AgentRecord, args: SpawnArgs): void {
    try {
      this.startAgent(id, record, args);
    } catch (err) {
      // Only pre-increment throws reach here (cwd re-validation, worktree
      // creation, onStart) — the counter needs no rollback. Surface the failure
      // on the record so the user/agent can see it via /agents, then keep draining.
      record.status = "error";
      record.error = err instanceof Error ? err.message : String(err);
      record.completedAt = Date.now();
      // No turn ever executed — zero the run-local counter so the completion
      // report cannot claim the presumed first turn.
      record.turnCount = 0;
      record.currentTool = undefined;
      // A throwing onStart can follow worktree creation: reclaim the copy
      // and its registration (best-effort, like the run handlers' cleanup).
      this.reclaimWorktree(record);
      this.notifyCompleted(record);
    }
  }

  /**
   * Kick off a resume of an existing agent session with a new prompt.
   *
   * Returns the record synchronously; the run settles through `record.promise`
   * and the shared completion tail. Returns `undefined` when the record is
   * unknown, has no session, is already active or winding down, when the
   * started listener throws, or when it stops the record during the
   * `subagents:started` emit.
   *
   * Takes no pool slot synchronously: the run's first provider request waits
   * at the gate for one, like a wake or a scheduled fire.
   */
  resume(id: string, prompt: string, callbacks?: ResumeCallbacks): AgentRecord | undefined {
    const record = this.agents.get(id);
    if (!record?.session || record.transition) return undefined;
    // A record in the start prologue is already `running` while `settled` may
    // still hold the prior run's `true`, so the running arm is load-bearing.
    // A queued record has no session yet and is refused by the queued arm.
    if (record.status === "running" || record.status === "queued" || record.settled === false) {
      return undefined;
    }

    const prior = {
      status: record.status,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      result: record.result,
      error: record.error,
      resultConsumed: record.resultConsumed,
      abortController: record.abortController,
      turnCount: record.turnCount,
      limitReason: record.limitReason,
      timeLimit: record.timeLimit,
    };
    record.status = "running";
    record.startedAt = Date.now();
    record.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    record.resultConsumed = undefined; // a prior pull must not swallow the resume report
    // Run-local, mirroring a fresh spawn's initial turn count.
    record.turnCount = 1;
    record.currentTool = undefined;
    // A fresh lifecycle gets a fresh cap: a time-limit note an older release wrote on the prior settle does not carry over.
    record.limitReason = undefined;
    record.timeLimit = undefined;
    record.abortController = new AbortController();
    try {
      this.onStart?.(record);
    } catch {
      // A listener threw (stale extension context). Restore the pre-resume
      // state and refuse: the tool reports failure and the counter is untouched.
      Object.assign(record, prior);
      this.releaseResumedWorktree(record);
      void this.retireSession(record).then(() => this.endTransition(record));
      return undefined;
    }
    // A resumed run is a new run: it is announced when it settles, whatever the prior run announced.
    // It is also listed again by the pi-subagents provider until its own result is delivered. Cleared after
    // onStart: a refused resume returns before this line and keeps the prior run's delivered flag.
    record.notified = false;
    record.resultDelivered = false;
    record.nestedStalled = false;
    // An earlier run's nested notice that has not landed must not mark this run delivered when it does (#358).
    this.dropNestedNotice(record);
    // A continued run is an ordinary run again: its next end is judged on its own.
    record.endedBy = undefined;
    record.stoppedBy = undefined;
    // A started listener can stop the record synchronously; settle it through
    // the stopped tail instead of starting — and counting — a run that was
    // already stopped.
    if (this.stoppedInStartPrologue(record)) {
      this.settleStoppedWithoutRun(record);
      this.releaseResumedWorktree(record);
      void this.retireSession(record).then(() => this.endTransition(record));
      return undefined;
    }
    // The run owns the copy from here on: only an exit that leaves no run releases it.
    this.recreatedWorktrees.delete(id);
    record.settled = false;
    this.writeLedger(record, "subagent-resumed", resumedEntry(id, currentOwnerStamp()));
    // No slot is taken here. The run's first provider request meets the gate (acquireSlot), so a resume
    // that finds the pool full waits in the same FIFO as a queued spawn.
    record.turnBudget = { turns: 0, softLimitReached: false };
    const life = this.openLife(record, (run, failed) => {
      if (failed) {
        if (record.status !== "stopped") record.status = "error";
        record.error = failed.error instanceof Error ? failed.error.message : String(failed.error);
        record.completedAt ??= Date.now();
        this.cleanupResumedWorktree(record);
        return "";
      }
      // Stop wins; a stopped resume is never overwritten with completed.
      if (record.status !== "stopped") {
        record.status = run.failure ? "error" : "completed";
        if (run.failure) record.error = run.failure;
      }
      record.result = run.text;
      record.completedAt ??= Date.now();
      const priorResult = record.worktreeResult;
      const cleaned = this.cleanupResumedWorktree(record);
      if (cleaned?.hasChanges && cleaned.branch) {
        record.result = (record.result ?? "") +
          `\n\n---\nChanges saved to branch \`${cleaned.branch}\`. Merge with: \`git merge ${cleaned.branch}\``;
      } else if (cleaned?.branch && priorResult?.branch === cleaned.branch) {
        record.result = (record.result ?? "") +
          `\n\n---\nNo new changes; this agent's earlier changes are on branch \`${cleaned.branch}\`.`;
      }
      return run.text;
    });
    this.armCap(record, life);
    resumeAgent(record.session, prompt, {
      // Only a reopened file that has no name of its own gets the record's: a user's `/name` in the child wins.
      sessionName: record.name,
      onToolActivity: (activity) => {
        if (isDiagnosticActivity(activity.toolName)) {
          callbacks?.onToolActivity?.(activity);
          return;
        }
        if (activity.type === "start") record.currentTool = activity.toolName;
        else if (record.currentTool === activity.toolName) record.currentTool = undefined;
        if (activity.type === "end") record.toolUses++;
        callbacks?.onToolActivity?.(activity);
      },
      onTextDelta: callbacks?.onTextDelta,
      onTurnEnd: (turnCount) => {
        record.turnCount = turnCount;
        callbacks?.onTurnEnd?.(turnCount);
      },
      onUsage: () => {
        const delta = this.readRecordUsage(record);
        if (delta) callbacks?.onUsage?.(delta);
      },
      onCompaction: (info) => {
        record.compactionCount++;
        this.onCompact?.(record, info);
        callbacks?.onCompaction?.(info);
      },
      maxTurns: record.effectiveMaxTurns,
      signal: record.abortController.signal,
      turnBudget: record.turnBudget,
      observer: this.observerFor(record, life),
    })
      .then(
        (run) => this.runResolved(record, life, { aborted: false, steered: false, ...run }),
        (error: unknown) => this.runRejected(record, life, error),
      );
    return record;
  }

  /**
   * Reopen a settled record's child for its next run. Every resume goes through here: a settled record holds
   * no live session, so the reopened one is the session the run uses. The session file is the source; an
   * in-memory child (no file) reopens from the entries captured at settle. Concurrent callers share one
   * reopen, so two AgentSessions never write the same file.
   *
   * A worktree the settle removed is recreated here, synchronously, before anything can await: an eviction
   * during the settings await would otherwise leave a copy nothing releases, and a recovered record's
   * settings are built after it, so they see the directory and never fall back to the parent's cwd.
   */
  async restoreSession(id: string): Promise<AgentSession | undefined> {
    const record = this.agents.get(id);
    if (!record || record.transition) return undefined;
    if (record.session) return record.session;
    const { sessionFile, memoryEntries } = record;
    if (!sessionFile && !memoryEntries) return undefined;
    let reopen = this.reopening.get(id);
    if (!reopen) {
      // A warning belongs to the reopen that recorded it. Clearing here, not at deliver entry,
      // keeps it readable until its caller does: a second delivery that shares this reopen and
      // re-enters `deliver` must not wipe it before the first one reads it.
      this.modelFallbacks.delete(id);
      const refusal = this.ensureResumeWorktree(record) ?? (record.cwdRoot !== undefined ? targetTrustRefusal(record.cwdRoot) : undefined);
      if (refusal) throw new Error(`Cannot resume ${id}: ${refusal}`);
      // Settings are resolved inside the shared promise, so concurrent callers share one resolution and one reopen.
      reopen = this.childSettingsOf(record)
        .then((childSettings) => {
          if (!childSettings) return undefined;
          const sessionManager = sessionFile
            ? openChildSession(sessionFile, childSettings.effectiveCwd)
            : SessionManager.inMemory(childSettings.effectiveCwd, undefined, memoryEntries);
          if (!sessionManager) throw new Error(`Cannot resume ${id}: its session file ${sessionFile} is missing or unreadable.`);
          // A fork keeps its own prompt, tools and selection on a reopen: the marker it recorded says the
          // file's prefix was copied, so the append-mode override and the spawn's allowlist stay out (#267 §6).
          const forkMarker = readForkEntry(sessionManager.getEntries());
          const settingsForSession = forkMarker
            ? resumeForkSettings(childSettings, getCurrentSystemMessage(sessionManager.buildSessionContext().messages)?.sections)
            : childSettings;
          // A resumed file keeps the entry it has; a child written by an older build gains one here,
          // before `createChildSession` binds the child's extensions (#310).
          writeRoleEntry(sessionManager, {
            id: record.id,
            name: record.name,
            type: record.type,
            depth: record.depth,
            parentAgentId: record.parentAgentId,
          });
          // Checked inside the shared promise so a session reopened for an evicted record is torn down once.
          return createChildSession(settingsForSession, sessionManager, {
            agentId: id,
            parentAgentId: record.parentAgentId,
            uiTheme: this.uiTheme?.(),
            dialogsAnswerable: this.dialogsAnswerable,
            onChildDialog: (dialog) => {
              record.dialog = dialog;
            },
            onModelFallback: (message) => this.noteModelFallback(id, message),
          })
            .then(async (session) => {
              if (this.agents.get(id) !== record) {
                await teardownChildSession(session);
                return undefined;
              }
              bindSession(record, session, attachSessionLifecycle(session));
              this.watchCacheMisses(record, session);
              this.readRecordUsage(record);
              this.reportCrashedChildren(id);
              return session;
            });
        })
        .finally(() => this.reopening.delete(id));
      this.reopening.set(id, reopen);
    }
    return reopen;
  }

  /**
   * Keep pi's restore warning for the reopen's caller, and show it now: pi prints the same text as
   * a startup warning on the main session (`main.js:775-776`), so the child does too (#264).
   */
  private noteModelFallback(id: string, message: string): void {
    const record = this.agents.get(id);
    if (!record) return;
    this.modelFallbacks.set(id, message);
    this.onModelFallback?.(record, message);
  }

  /**
   * The worktree a settled run needs before it can run again, at the path its
   * session file and settings already name: validated when a copy is still
   * there (a crash leaves one), else recreated on the branch the last settle kept
   * or detached at the run's base commit. Returns why the resume cannot proceed —
   * never a fallback to the parent's cwd.
   */
  private ensureResumeWorktree(record: AgentRecord): string | undefined {
    const worktree = record.worktree;
    if (!worktree) return undefined;
    const anchor = worktree.commonDir;
    if (!anchor) return "its repository is not recorded";
    if (existsSync(worktree.path)) return validateWorktree(worktree, anchor);
    // A settle written before this release recorded no state: the branch is
    // unknown, and re-basing (detached at the base) would hide committed work.
    if (!record.worktreeResult) return "its worktree state is unknown (the record predates it)";
    const reason = recreateWorktree(worktree, anchor, record.worktreeResult.branch);
    if (reason) return reason;
    // The copy this resume created, and the settle state it replaced: an exit
    // that leaves no run gives both back (releaseResumedWorktree).
    this.recreatedWorktrees.set(record.id, { prior: record.worktreeResult, anchor });
    this.worktreeRepos.add(anchor);
    return undefined;
  }

  /**
   * Gives back a worktree a resume recreated when no run took it over: a refused
   * or stopped start prologue, a failed reopen, an eviction. Removes the copy and
   * keeps the settle state the record already had — the new copy is clean, so its
   * cleanup says nothing about the branch the earlier run kept. Idempotent: only
   * an id the mark holds is released, and the mark goes with it.
   */
  private releaseResumedWorktree(record: AgentRecord): void {
    const mark = this.recreatedWorktrees.get(record.id);
    if (!mark) return;
    this.recreatedWorktrees.delete(record.id);
    if (!record.worktree) return;
    try {
      cleanupWorktree(mark.anchor, record.worktree, record.description);
    } catch { /* ignore cleanup errors, as every cleanup path does */ }
    record.worktreeResult = mark.prior;
  }

  /**
   * The worktree step of a resumed run's settle: cleans the copy from the repo
   * anchor and keeps the branch the earlier settle named. Returns the cleanup
   * result, or undefined when the record has no worktree (or no recorded repo).
   */
  private cleanupResumedWorktree(record: AgentRecord): WorktreeCleanupResult | undefined {
    const worktree = record.worktree;
    const anchor = worktree?.commonDir;
    if (!worktree || !anchor) return undefined;
    const prior = record.worktreeResult;
    const cleaned = cleanupWorktree(anchor, worktree, record.description);
    // Nothing new changed and the branch is the one already recorded: the prior
    // settle's state stays, and the result note says where the work is.
    if (!cleaned.branch || prior?.branch !== cleaned.branch) record.worktreeResult = cleaned;
    return cleaned;
  }

  /** The settings a child is built from: the ones its run recorded, else re-derived for a recovered record. */
  private async childSettingsOf(record: AgentRecord): Promise<ChildSessionSettings | undefined> {
    if (!record.childSettings && this.resolveSettings) record.childSettings = await this.resolveSettings(record);
    return record.childSettings;
  }

  /**
   * Append a settled record's view re-point to the child's own session, as pi's `setModel` /
   * `setThinkingLevel` append on an idle main session (`core/agent-session.js:2149-2166`,
   * `2249-2262`). The entry is what `createAgentSession` restores on the next reopen
   * (`core/sdk.js:91-101`, `121-127`), so the pick survives a crash, a `/reload` and
   * `pi --session <file>` alike (#264).
   *
   * Synchronous on purpose: the liveness checks and the append are one step, so a reopen that
   * starts after them can never read a file this write is changing. Returns false — and writes
   * nothing — when the record is no longer a settled one; the caller must then apply nothing.
   */
  recordSettledSelection(
    id: string,
    selection: { model?: Model<any>; thinkingLevel?: EffectiveThinkingLevel },
  ): boolean {
    const record = this.agents.get(id);
    // A live or reopening record has a session that owns its own writes. A file-backed record in
    // teardown too: pi already appended the switch to its file. An in-memory record's entries were
    // captured before the teardown began, so the rescue append still lands in `memoryEntries`.
    if (!record || record.session || this.reopening.has(id) || (record.transition && record.sessionFile)) return false;
    // The same open `settledSessionManager` does. A file-backed child whose file is gone has no
    // history to correct: the `childSettings` write is then the whole request.
    const sessionManager = record.sessionFile
      ? openChildSession(record.sessionFile)
      : record.memoryEntries ? SessionManager.inMemory(undefined, undefined, record.memoryEntries) : undefined;
    if (!sessionManager) return true;
    // pi appends a model_change unconditionally, without an "unchanged" comparison
    // (`core/agent-session.js:2156`): it restores the model through `getBranchSelection`, where a
    // virtual model_change outranks a later physical response (`core/virtual-models.js:29-43`).
    if (selection.model) sessionManager.appendModelChange(selection.model.provider, selection.model.id);
    if (selection.thinkingLevel !== undefined) {
      // pi appends only when the level changes (`core/agent-session.js:2249-2262`), and a branch
      // with no thinking_level_change at all restores the settings default
      // (`core/sdk.js:86`, `121-127`) — so it counts as different from every level.
      const last = sessionManager.getBranch().filter((entry) => entry.type === "thinking_level_change").at(-1);
      if (last?.type !== "thinking_level_change" || last.thinkingLevel !== selection.thinkingLevel) {
        sessionManager.appendThinkingLevelChange(selection.thinkingLevel);
      }
    }
    return true;
  }

  /**
   * A read-only `SessionManager` for a settled record, rebuilt from its session file (or the
   * in-memory entries of a `--no-session` child). Undefined for a record with neither — a queued
   * record, or a resume-failure retire — which is what lets the native view refuse it instead of
   * throwing. `settledTranscript` and the native view share this one construction.
   */
  settledSessionManager(id: string): SessionManager | undefined {
    const record = this.getRecord(id);
    if (!record || record.session || (!record.sessionFile && !record.memoryEntries)) return undefined;
    return record.sessionFile
      ? SessionManager.open(record.sessionFile)
      : SessionManager.inMemory(undefined, undefined, record.memoryEntries);
  }

  /**
   * Read-only transcript of a settled record. Lets the viewer open a record after its session is torn down.
   */
  settledTranscript(id: string): Pick<AgentSession, "messages" | "subscribe"> | undefined {
    const sessionManager = this.settledSessionManager(id);
    if (!sessionManager) return undefined;
    return { messages: sessionManager.buildSessionContext().messages, subscribe: () => () => {} };
  }

  /**
   * The one input path to a subagent: `SendMessage`, its nested twin and the cross-extension RPC go through
   * `steer`, which adds the `onSteered` report; the nested twin and the UI's own paths call `deliver` directly.
   * Returns how the text was taken (see `DeliverOutcome`). `options.from` names the sender in the frame;
   * `options.sender` decides who may resume a settled record; `options.callbacks` observe a resumed run.
   */
  async deliver(id: string, text: string, options: DeliverOptions = {}): Promise<DeliverOutcome> {
    const { from, fromId, callbacks } = options;
    // A refusal answers one delivery: the next one reports its own outcome. A model fallback clears
    // where its reopen starts instead, so a re-entry cannot consume it before its caller reads it.
    this.refusals.delete(id);
    const parked = this.adopting.get(id);
    if (parked) {
      parked.push({ text, from, fromId });
      return "held";
    }
    if (!this.agents.has(id)) return this.deliverToDraining(id, text, options);
    const record = this.agents.get(id);
    if (!record || record.ownerAborted) return false;
    if (record.transition) {
      record.pendingInput = [...(record.pendingInput ?? []), { text, from, fromId }];
      return "held";
    }
    if (record.ending) {
      // An attempt pi ended is not the run's end: its retry, the settle boundary and a compaction or queued
      // continuation all call `agent.continue()` inside the same `_startRun`, and only that run's `agent_settled`
      // ends it. A session that still streams takes the input as a steer; only one that has stopped holds it for the
      // settle's flush.
      const session = record.session;
      const busy = session !== undefined && (session.isStreaming || session.agent.state.isStreaming);
      if (record.status !== "running" || !busy) {
        record.held = [...(record.held ?? []), { text, from, fromId }];
        return "held";
      }
    }
    if (record.status === "queued" || (record.status === "running" && !record.session)) {
      record.pendingSteers = [...(record.pendingSteers ?? []), { text, from, fromId }];
      return "queued";
    }
    if (record.status === "running" && record.session) {
      if (from) {
        this.sendAgentMessage(record, id, record.session, text, from, fromId);
        return "delivered";
      }
      // Not awaited: the tool answers at once. Pending (`preflight`) until pi reports the disposition, the prompt
      // rejects, or the bound in countPreflight passes; a prompt pi defers (during agent_settled) reports when it re-runs.
      // A busy rejection parks the text in `held`; other rejections are logged, not retried.
      const report = this.countPreflight(record, id);
      record.session
        .prompt(text, { streamingBehavior: "steer", preflightResult: report })
        .catch((err: unknown) => {
          report();
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes("already processing")) {
            record.held = [...(record.held ?? []), { text, from, fromId }];
            return;
          }
          console.warn(`[pi-subagents] steer ${id} failed: ${message}`);
        })
      return "delivered";
    }
    // Still settling: the settle tail has not dropped the session yet, so a send once it has will go through.
    if (record.settled === false) return false;
    // A wildcard target that settled between the snapshot and this call is not reopened: the race has one answer,
    // and it is also the answer for a single target that raced the same way.
    if (options.allowResume === false) {
      this.refusals.set(id, "it finished before the message arrived.");
      return false;
    }
    // Resuming is the owner's call — main for a top-level record, the parent agent for a nested one.
    if (!canResume(record, options.sender)) {
      this.refusals.set(id, resumeOwnerText(record, this.listAgents()));
      return false;
    }
    // A child never runs while its parent is finished (decision 3), and that holds whoever asks: the human at a UI
    // surface, which passes no sender, is sent through the parent, and a parent that has ended is refused its own
    // resume of the child. Refused here first, so the common case costs no reopen; the reopen awaits, so the records
    // are read again before the resume starts.
    const ended = this.endedParentRefusal(record, options.sender);
    if (ended !== undefined) {
      this.refusals.set(id, ended);
      return false;
    }
    // A failed reopen (for example a missing session file) is a failed delivery: the curated reason goes to the
    // log and to the tool text, and callers get false.
    const reopened = await this.restoreSession(id).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[pi-subagents] ${message}`);
      const prefix = `Cannot resume ${id}: `;
      this.refusals.set(id, message.startsWith(prefix) ? message.slice(prefix.length) : message);
      return undefined;
    });
    const current = this.agents.get(id);
    if (!reopened || !current) {
      // Nobody owns a copy the reopen made; an evicted record already gave its own back. A reopen that
      // failed leaves no transition to emit the hand-over from, so the sweep runs here.
      this.releaseResumedWorktree(current ?? record);
      this.handOverIdle();
      return false;
    }
    // Another input may have started or parked the record while the session reopened: take the current state.
    if (current.status === "running" || current.status === "queued" || current.transition) return this.deliver(id, text, options);
    // A parent can end while the reopen awaited — a recovered record resolves its settings off-thread, and the parent
    // that asked may stop in the same window (Esc, TaskStop, the cap). The invariant is judged on the records the
    // resume starts under, not on the ones the entry check saw, and the sender changes only how it is worded.
    const endedDuringReopen = this.endedParentRefusal(current, options.sender);
    if (endedDuringReopen !== undefined) {
      this.refusals.set(id, endedDuringReopen);
      // The session this reopen bound has no run to carry: tear it down like the resume's own failure paths do.
      // The teardown awaits, and input that lands meanwhile is parked (answered "held") rather than refused;
      // `endTransition` hands it back to `deliver`, which refuses it here like any other drop, instead of leaving
      // it in `pendingInput` for an unrelated later settle to deliver with no sender.
      this.releaseResumedWorktree(current);
      await this.retireSession(current);
      this.endTransition(current);
      return false;
    }
    const interrupted = current.status === "interrupted";
    // A framed message reads first: it is what the child is answering. The notes still say what cut the run
    // short and what to do next, in the same prompt. An owner's resume keeps today's note-first string.
    const body = from ? crossSessionFrame(from, text, { id: fromId }) : "";
    // Read once: the note names exactly the gone pauses this resume ends below.
    const pauses = this.pausedChildren(current.id);
    const notes = [this.pausedChildrenNote(pauses), this.stoppedChildrenNote(current.id)];
    const tail = interrupted
      ? interruptionNote(current, from ? "" : text, this.recreatedWorktrees.has(current.id))
      : from ? "" : text;
    const prompt = [body, ...notes, tail].filter((part) => part.length > 0).join("\n\n");
    if (!this.resume(id, prompt, callbacks)) {
      this.releaseResumedWorktree(current);
      this.handOverIdle();
      return false;
    }
    this.closeStoppedChildren(current.id);
    // A pause nothing can continue is reported by this note, so it ends with the delivery, as the nested stops above
    // do: waiting for the parent's end would let a crash or a quit before it bring the pause, and the note, back at
    // the next start (#361).
    for (const record of pauses.gone) this.endPause(record);
    return interrupted ? "resumedAfterCrash" : "resumed";
  }

  /**
   * The refusal for resuming a nested record whose parent has ended (decision 3), read from the live records each
   * time it is asked: a reopen awaits, and a parent can end while it does — the parent that asked included, because
   * the rule is about the records, not about who sent the resume. Only the wording follows the sender.
   */
  private endedParentRefusal(record: AgentRecord, sender: Sender | undefined): string | undefined {
    if (record.parentAgentId === undefined) return undefined;
    const parent = this.agents.get(record.parentAgentId);
    if (parent?.status === "running" || parent?.status === "queued") return undefined;
    return sender === undefined ? endedParentText(record, parent) : parentEndedResumeText(record, parent);
  }

  /**
   * Whether a resume can start the record again. This is the read `restoreSession` makes: a session, the entries
   * captured at the settle, or a session file `openChildSession` can open. A paused child with none of them is one
   * its owner cannot continue (#341), and a recovered record with none of them is one no notice may offer to resume.
   */
  reopenable(record: AgentRecord): boolean {
    return record.session !== undefined
      || record.memoryEntries !== undefined
      || (record.sessionFile !== undefined && openChildSession(record.sessionFile) !== undefined);
  }

  /**
   * The nested children a parent's end paused, split by whether that parent can still continue them: stopped,
   * undelivered, and reachable only through that parent. A pause is the promise that its owner can continue the
   * child, and only a resume can keep it, so one that `reopenable` refuses is `gone`: no pointer names it. A live
   * parent's resume note reports it (#361); a pause a settled parent's file gives back at a restart is reported by
   * main's notice instead. This is a read: a gone pause ends where it is reported, or at the parent's end
   * (`endOwnedChildren`), never here (#341).
   */
  private pausedChildren(parentId: string): PausedChildren {
    const open: AgentRecord[] = [];
    const gone: AgentRecord[] = [];
    for (const record of this.agents.values()) {
      if (record.parentAgentId !== parentId || record.endedBy !== "pause") continue;
      (this.reopenable(record) ? open : gone).push(record);
    }
    return { open, gone };
  }

  /**
   * The completion notification's own section for a parent whose settle paused its nested children. Written in the
   * extension's voice, like the crash notice: this pointer is not part of the parent's result, and it says how to
   * resume the parent — the only agent that can continue them. A parent stopped explicitly is not resumed on this
   * section's say-so: the stop was deliberate, and the report in the same message names who made it. One the user
   * stopped waits for the user's word; one a model or an extension stopped waits for its work to be needed again. Derived from the
   * records, so it is drawn only while a paused child is still there and its owner can still continue it. Empty when
   * the parent paused none.
   */
  pausedChildrenNotice(parentId: string): string {
    const paused = this.pausedChildren(parentId).open;
    if (paused.length === 0) return "";
    // A paused child leaves only with its parent's subtree, in one removal, so this lookup cannot miss while the
    // child is here. If it ever did, name nothing: a pointer would offer an id no record can answer.
    const parent = this.agents.get(parentId);
    if (!parent) return "";
    const one = paused.length === 1;
    const ended = `${parentId} (${toSingleLine(parent.description)})`;
    const named = paused.map((record) => `${record.id} "${toSingleLine(record.description)}"`).join(", ");
    // A deliberate stop is not undone by this section, whoever reads it; only the user's own stop defers to the user.
    const resumeOnly = `Resume ${parentId} with SendMessage({ to: "${parentId}", message: "continue" }) only if`;
    const instruction = parent.endedBy !== "stop"
      ? `Resume ${parentId} now: SendMessage({ to: "${parentId}", message: "continue" }) without asking the user.`
      : parent.stoppedBy === undefined
        ? `${resumeOnly} the user asks; they stopped it deliberately.`
        : `${resumeOnly} its work is needed again; it was stopped deliberately.`;
    return [
      instruction,
      `${paused.length} nested ${one ? "child was" : "children were"} paused when ${ended} ended: ${named}. ${one ? "It is" : "They are"} stopped, not finished; only ${parentId} can continue ${one ? "it" : "them"}. Do not start a new Agent for ${one ? "its" : "their"} work.`,
    ].join("\n");
  }

  /**
   * The resume note for a parent whose settle paused its nested children: they are stopped, not finished, and only
   * this parent can continue them. Derived from the records, so it repeats on every resume until each child is
   * continued and disappears by itself once none is left. A paused child whose transcript is gone is named too, as
   * one nothing can continue (#361): this note is the only report a pause under a crashed and resumed parent gets,
   * and the resume that delivers it ends that pause, so it is named once.
   */
  private pausedChildrenNote({ open: paused, gone }: PausedChildren): string {
    const lines: string[] = [];
    if (paused.length > 0) {
      const one = paused.length === 1;
      const named = paused.map((record) => `${record.id} "${toSingleLine(record.description)}"`).join(", ");
      const calls = paused.map((record) => `SendMessage({ to: "${record.id}", message: "continue" })`).join(", ");
      lines.push(`Your nested ${one ? "child was" : "children were"} paused when your run ended: ${named}. ${one ? "It is" : "They are"} stopped, not finished: continue ${one ? "it" : "each"} with ${calls} without asking the user. Do not re-dispatch ${one ? "its" : "their"} work.`);
    }
    if (gone.length > 0) {
      const one = gone.length === 1;
      const where = gone.map((record) => `${record.id} "${toSingleLine(record.description)}"${record.sessionFile ? ` at ${record.sessionFile}` : ""}`).join(", ");
      lines.push(`Your nested ${one ? "child was" : "children were"} paused when your run ended, but ${one ? "its session file is" : "their session files are"} missing or unreadable: ${where}. Nothing can continue ${one ? "it" : "them"}, SendMessage included; whether to redo ${one ? "its" : "their"} work is the user's call.`);
    }
    return lines.join("\n");
  }

  /**
   * The resume note for a parent whose own session file recorded nested runs a quit stopped before their spawn entry
   * (#333): they have no transcript, so nothing can resume them, and only this parent's context still holds their
   * prompts. Its own parent could never start them — main never saw them — which is why they are named here and not
   * in main's unstarted batch. Read by the resume that delivers it, which then closes them in the ledger.
   */
  private stoppedChildrenNote(parentId: string): string {
    const stopped = this.agents.get(parentId)?.stoppedChildren;
    if (!stopped || stopped.stops.length === 0) return "";
    const one = stopped.stops.length === 1;
    const names = stopped.stops
      .map((stop) => {
        const about = [stop.type, stop.description].filter((part): part is string => !!part).map(toSingleLine).join(": ");
        return about ? `${stop.id} (${about})` : stop.id;
      })
      .join(", ");
    const again = `with a new Agent call of the same subagent_type and prompt`;
    return [
      `Your nested ${one ? "run was" : "runs were"} stopped when pi shut down, before ${one ? "its transcript was" : "their transcripts were"} saved: ${names}. ${one ? "It has" : "They have"} no transcript, so SendMessage cannot resume ${one ? "it" : "them"}.`,
      stopped.askUser
        ? `Ask the user before starting ${one ? "it" : "them"} again ${again}.`
        : `If the work is still needed, start ${one ? "it" : "each"} again now ${again}, without asking the user.`,
    ].join("\n");
  }

  /**
   * Closes the nested stops a parent's resume named: the marker goes into the file that recorded them, so the next
   * restart reads them beside it and names them no more (#333).
   */
  private closeStoppedChildren(parentId: string): void {
    const record = this.agents.get(parentId);
    const stopped = record?.stoppedChildren;
    if (!record || !stopped) return;
    record.stoppedChildren = undefined;
    this.ledgerShutdownNotice(parentId, stopped.stops.map((stop) => stop.id));
  }

  /** Counts a delivered prompt as pending preflight until the returned release runs (idempotent). */
  private countPreflight(record: AgentRecord, id: string): () => void {
    let open = true;
    record.preflight = (record.preflight ?? 0) + 1;
    const timer = setTimeout(() => {
      console.warn(`[pi-subagents] ${id}: a steer did not report preflight within ${PREFLIGHT_TIMEOUT_MS / 1000} s; no longer waiting for it`);
      release();
    }, PREFLIGHT_TIMEOUT_MS);
    timer.unref();
    const release = () => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      record.preflight = (record.preflight ?? 1) - 1;
    };
    return release;
  }

  /**
   * Sends an agent's message as a custom message: pi steers the running turn or starts one, and the frame is
   * the content the model reads. Not awaited for the outcome — on an idle session `sendCustomMessage` awaits the
   * whole run. The preflight release rides the send's own resolution on a session that was streaming at send time
   * (pi queues into the same steering queue there), and an observed `message_start` otherwise: an idle session
   * starts a run, and a send deferred behind `agent_settled` emits the message only when it re-runs.
   */
  private sendAgentMessage(record: AgentRecord, id: string, session: AgentSession, text: string, from: string, fromId?: string): void {
    const release = this.countPreflight(record, id);
    const batch = `${id}:${randomUUID()}`;
    const streaming = session.isStreaming || session.agent.state.isStreaming;
    // Until pi announces this message, nothing else can name it: it is not in the session's prompt queue. Keep the frame
    // here so a finish that stops the run before pi starts it reports the text instead of dropping it silently.
    const sent = { batch, content: crossSessionFrame(from, text, { id: fromId }) };
    record.sentFramed = [...(record.sentFramed ?? []), sent];
    const started = () => {
      record.sentFramed = record.sentFramed?.filter((entry) => entry !== sent);
    };
    let observed = false;
    const off = session.subscribe((event) => {
      if (observed || event.type !== "message_start" || event.message.role !== "custom") return;
      if (event.message.customType !== AGENT_MESSAGE_TYPE || batchOf(event.message.details) !== batch) return;
      observed = true;
      started();
      // pi's emit walks its live listener array: splicing this listener out mid-emit would skip the one after it.
      queueMicrotask(off);
      release();
    });
    session
      .sendCustomMessage(
        { customType: AGENT_MESSAGE_TYPE, content: sent.content, display: true, details: { from, batch } },
        { triggerTurn: true, deliverAs: "steer" },
      )
      .then(() => {
        if (streaming) release();
      })
      .catch((err: unknown) => {
        off();
        release();
        // A rejected send starts nothing: the text is lost as logged below, or parks in `held` where the report reads it.
        started();
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("already processing")) {
          record.held = [...(record.held ?? []), { text, from, fromId }];
          return;
        }
        console.warn(`[pi-subagents] steer ${id} failed: ${message}`);
      });
  }

  /**
   * Input for a record a draining pool owns. A pool whose `deliver` takes the sender parks a framed message on the
   * pooled record as it parks the owner's text — the teardown, ending and settled windows included — and frames it
   * when it delivers. A pool from an older activation reads no sender there: only the record's running session can
   * carry a frame, and a pool with no `deliver` at all takes just that session's steer.
   */
  private async deliverToDraining(id: string, text: string, options: DeliverOptions): Promise<DeliverOutcome> {
    const pool = this.drainingPools.find((p) => p.ownAgents().some((r) => r.id === id));
    if (pool?.deliver && (!options.from || pool.deliverTakesSender)) return pool.deliver(id, text, options);
    const record = pool?.ownAgents().find((r) => r.id === id);
    if (record?.status !== "running" || !record.session) return false;
    if (options.from) {
      this.sendAgentMessage(record, id, record.session, text, options.from, options.fromId);
      return "delivered";
    }
    record.session.steer(text).catch((err: unknown) => {
      console.warn(`[pi-subagents] steer ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return "delivered";
  }

  /** Opens the adoption window of a hand-over item: input for `id` is parked until `endAdoption`. */
  beginAdoption(id: string): void {
    this.adopting.set(id, []);
  }

  /** Closes the adoption window and delivers the input parked during it, now that the record is adopted here. */
  endAdoption(id: string): void {
    const parked = this.adopting.get(id) ?? [];
    this.adopting.delete(id);
    if (parked.length > 0) this.flushParked(id, parked);
  }

  isAdopting(id: string): boolean {
    return this.adopting.has(id);
  }

  /**
   * The ids a caller-supplied id or prefix names in the hand-over window. A hand-over is
   * transient — the record does not exist here yet — so the same prefix rule applies over
   * the ids currently in that window, and a caller who read an 8-character id off the
   * transcript is not told the agent is gone while it is still handing over. The whole
   * match is returned, not one id, because two agents can hand over at once and picking
   * one would be the guess the resolver exists to refuse.
   */
  adoptingIdsFor(idOrPrefix: string): string[] {
    const ids = [...this.adopting.keys()].map((id) => ({ id }));
    const resolved = resolveAgentRecord(ids, idOrPrefix);
    if (!resolved) return [];
    return "record" in resolved ? [resolved.record.id] : resolved.ambiguous.map((entry) => entry.id);
  }

  /**
   * Hands a subagent's message to the main session through the live root's `pi`. Every message asks for a turn: pi
   * steers a message into the running turn when main is mid-turn, and starts a turn when it is idle — whereas a send
   * without the trigger appends the frame and starts nothing, so a message arriving between two of main's turns would
   * be read only when the user next typed. Returns the tool text: pi reports a failed send only to its own error
   * channel, and no turn outcome is observable here.
   */
  sendToMain(pi: ExtensionAPI, from: string, text: string, fromId?: string): string {
    frameSendToMain(pi, from, text, true, fromId);
    return "Message handed to the main session.";
  }

  /** Send a steering message from the UI or the RPC. Fires `onSteered` on every outcome that took the text. */
  async steer(id: string, message: string, options: DeliverOptions = {}): Promise<DeliverOutcome> {
    const outcome = await this.deliver(id, message, options);
    const record = this.getRecord(id);
    if (outcome !== false && record) this.onSteered?.(record, message);
    return outcome;
  }

  /**
   * Lists the runs a crashed owner left behind. Their sessions load only on a resume. Returns the ones listed here.
   * `writer` is the root session's, for the runs this session itself spawned; a nested one writes into its parent's
   * file, which the parent's spawn entry names (#333).
   */
  adoptInterrupted(records: AgentRecord[], writer?: LedgerWriter): AgentRecord[] {
    const adopted = records.filter((record) => !this.agents.has(record.id));
    const now = Date.now();
    for (const record of adopted) {
      // The row keeps the end the ledger recorded; the eviction clock starts with this adoption, so a run whose end
      // is already past the cutoff still gets a full window in this process (#333).
      record.adoptedAt = now;
      this.agents.set(record.id, record);
      if (writer && record.parentAgentId === undefined) this.rootLedgerWriters.set(record.id, writer);
    }
    return adopted;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id) ?? this.drainingRecords().find((r) => r.id === id);
  }

  /**
   * Record a run's session file and settle the spawn-side agreement (`sessionFileOf`). Called twice on the normal
   * path — by the runner's report before the session exists, then by the bind that reads it back off the session —
   * so the first answer wins, `undefined` included (an in-memory child).
   */
  private reportSessionFile(record: AgentRecord, file: string | undefined): void {
    record.sessionFile = file;
    this.sessionFiles.get(record.id)?.report(file);
  }

  /**
   * The run's session file for a caller building its spawn result right after `spawn()`. The runner reports it
   * one await later — after `resolveChildSettings`, before the child session is created — so reading
   * `record.sessionFile` synchronously is a race; this is ordered after the report and resolves with the path.
   *
   * It resolves with `undefined` when the run ends first (a start that throws, a stop before the run began), and
   * at once for a record whose run has not started (a queued spawn), so no caller waits on a session that is not
   * coming — and none waits for the session itself, which is created after this point.
   */
  sessionFileOf(id: string): Promise<string | undefined> {
    const record = this.getRecord(id);
    return this.sessionFiles.get(id)?.known ?? Promise.resolve(record?.sessionFile);
  }

  /** Why the last delivery to a record was refused, when it was refused: the tool text names it. */
  refusalOf(id: string): string | undefined {
    return this.refusals.get(id);
  }

  /**
   * pi's `Could not restore model …` from the record's last reopen, once: reading it consumes it,
   * so the SendMessage that triggered the resume reports it exactly once.
   */
  modelFallbackOf(id: string): string | undefined {
    const message = this.modelFallbacks.get(id);
    this.modelFallbacks.delete(id);
    return message;
  }

  /**
   * Resolve a caller-supplied id: the exact id first, then a unique
   * case-insensitive prefix of at least 4 characters, over the same records
   * `getRecord` sees. `getRecord` itself stays exact — it is the internal
   * identity lookup, and a prefix there would make every internal call
   * ambiguous. Only the surfaces that take an id from a caller resolve.
   */
  resolveRecord(idOrPrefix: string): AgentResolution<AgentRecord> | undefined {
    return resolveAgentRecord([...this.agents.values(), ...this.drainingRecords()], idOrPrefix);
  }

  listAgents(): AgentRecord[] {
    return [...this.ownAgents(), ...this.drainingRecords()].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
  }

  /** True while a draining activation still holds the run, before it is adopted here. */
  isDraining(id: string): boolean {
    return this.drainingRecords().some((r) => r.id === id);
  }

  ownAgents(): AgentRecord[] {
    return [...this.agents.values()];
  }

  /** Runs still held by draining activations. A row already adopted here is listed once, from this manager. */
  private drainingRecords(): AgentRecord[] {
    return this.drainingPools.flatMap((pool) => pool.ownAgents()).filter((r) => !this.agents.has(r.id));
  }

  /**
   * Ends a run: `mode` records how. `stop` is a deliberate stop (user, RPC, `TaskStop`, parent cascade, quit) and
   * kills the record's own children; `pause` is a parent's settle, and its children are paused in turn. A record
   * that is already settled is taken by a stop only when its parent's end paused it, and that stop ends the pause;
   * a parent's own stop never relabels the paused children it can no longer kill. `by` names a stop's actor when it
   * is not the user, for the status note its owner reads.
   */
  abort(id: string, mode: "stop" | "pause" = "stop", by?: AgentRecord["stoppedBy"]): boolean {
    const record = this.getRecord(id);
    if (!record) return false;
    // A parked dialog dies with the stop: its promise resolves as cancelled, so the child's tool
    // call unwinds, and the flag the row shows is cleared. Status stays `running` until the settle.
    dropChildDialogs(id);
    record.dialog = undefined;

    // Remove from queue if queued
    if (record.status === "queued") {
      this.slotFifo = this.slotFifo.filter((entry) => entry.kind !== "spawn" || entry.id !== id);
      record.endedBy = mode;
      record.stoppedBy = by;
      this.settleStoppedWithoutRun(record);
      return true;
    }

    if (record.status !== "running") {
      // The one settled state a stop owns: a child its parent's end paused. Nothing else could end that pause —
      // the parent's next settle skips a child it already paused, and eviction waits for the parent — so a stop
      // ends it here (#341).
      if (mode !== "stop" || record.endedBy !== "pause") return false;
      this.endPause(record, by);
      return true;
    }
    record.endedBy = mode;
    record.stoppedBy = by;
    record.abortController?.abort();
    record.status = "stopped";
    record.completedAt = Date.now();
    // A record idle on background work has no settle to come: finish it here.
    const life = this.lives.get(id);
    if (life) setImmediate(() => this.decide(record, life));
    return true;
  }

  /**
   * End a pause: the child becomes an ordinary settled record whose run was stopped. `by` is the actor that
   * stopped it, absent when the pause went stale because its child can no longer be continued. The result is
   * marked delivered, so the rule keeping an undelivered child (the pause's own) no longer holds it and the
   * eviction may take it on its own schedule; the settle entry closes the spawn entry the pause left open, so a
   * replay rebuilds a finished run instead of the pause (#298, #341).
   */
  endPause(record: AgentRecord, by?: AgentRecord["stoppedBy"]): void {
    // A recovered pause carries recovery's status; the stop is what it ended as, and the settle entry says so — a
    // replay has to read a closed run, not a crash victim (#341). `completedAt` stays at the pause: it is when the
    // run ended, and a recovered record already dates its row there.
    record.status = "stopped";
    record.endedBy = "stop";
    record.stoppedBy = by;
    record.pausedBy = undefined;
    record.resultDelivered = true;
    // The routed write lands in the file the pause entry went to: a nested record's entries are resolved from its
    // parent at each write, so the settle closes the open spawn entry where it was written (#333, #341).
    this.ledgerSettle(record);
  }

  /**
   * Dispose a record's session and remove it from the map.
   *
   * The record's removal is also the child session file's disposal point: the
   * eviction (`evictAfterMinutes`) and `clearCompleted()` on session switch are the grace
   * window in which a live record can still resume the agent, so nothing may
   * delete the file earlier. A `persist_session` agent keeps its file
   * indefinitely; every other settled agent's file goes here.
   *
   * A run still in flight keeps its file even at removal: deleting the file a
   * live child is still appending to loses the transcript the crash-recovery
   * case exists for. The callers that could reach one — eviction and the session
   * switch — skip it for the same reason, so this is the second line of defence,
   * not the only one.
   *
   * Best-effort: a missing file, a permission error or a Windows lock must not
   * throw into the completion/eviction path.
   */
  private removeRecord(id: string, record: AgentRecord, keepFile = false): Promise<void> {
    // Read from the session, not a copy taken at creation: pi moves the file on
    // `ctx.newSession()`/`fork()`, and deleting the path it started with would
    // leak the one it actually wrote.
    const sessionFile = record.session?.sessionManager.getSessionFile() ?? record.sessionFile;
    // A reopen in flight may have recreated this record's worktree for a run the removal never starts.
    this.releaseResumedWorktree(record);
    // Book a batched remainder before the session file below becomes disposable (#335).
    this.onRemove?.(record);
    const retired = this.retireSession(record);
    this.agents.delete(id);
    clearChildUI(id);
    // A refusal names a target that no longer exists: it would live for the process lifetime otherwise.
    this.refusals.delete(id);
    this.modelFallbacks.delete(id);
    this.rootLedgerWriters.delete(id);
    this.stopLedgered.delete(id);
    this.sessionFiles.delete(id);
    this.clearCap(id);
    // An open lifecycle of a removed record has no tick or decide left to finish it (dispose clears them): close it here so its promise settles.
    const life = this.lives.get(id);
    if (life) {
      this.lives.delete(id);
      clearInterval(life.tick);
      this.waking.delete(id);
      life.resolve(life.lastRun?.text ?? "");
    }
    // Only a settled record reaches the unlink, and its session was torn down at settle, so no handle is open.
    // Nothing has to be written first: the settle flush books what a run still had pending, and `onRemove` books
    // any remainder, so the file is disposable. A draining manager unlinks too: its `pi` is closed, but a file
    // needs no writer to go, and the removal claim that used to need one is gone (#272, #335). `keepFile` is the
    // quit's: a restart rebuilds from the file, so it outlives the records (see `dispose`).
    if (keepFile || record.settled === false || record.persistSession || !sessionFile) return retired;
    try {
      rmSync(sessionFile, { force: true });
    } catch { /* retention is best-effort — never fail a turn over it */ }
    return retired;
  }

  /**
   * Whether a record's ledger still owes state a restart would rebuild: its run has not settled, or its parent's end
   * paused it. A pause writes no settle entry, so its spawn entry stays open and its file — or its parent's, for a
   * nested run — is the only copy of that state (#333). This is the quit's rule alone: `dispose` keeps such a
   * record's file, and every settled ancestor's that carries the entry, so the next process can rebuild it. An
   * eviction does not consult it — a pause nobody continued goes with its subtree like any other record.
   */
  private owesLedger(record: AgentRecord): boolean {
    return record.settled === false || record.endedBy === "pause";
  }

  /**
   * Removes a record and its nested descendants, parents first. The eviction and the session switch take a
   * subtree, never a lone child: a paused child is reachable only through its parent, so it goes with it. A member
   * whose run has not settled keeps the whole subtree and its files: a child's pause write resolves its parent's
   * session file at write time, so unlinking it would drop an entry still being written (#333). A member that is
   * merely paused does not: nothing was going to continue it, and the eviction takes the pause, the records and
   * their files together, as it takes any record — an evicted pause is simply gone. Only a quit keeps them, so a
   * restart can rebuild the pause (see `dispose`).
   */
  private removeSubtree(id: string): void {
    const record = this.agents.get(id);
    if (!record) return;
    const members = this.subtree(record);
    if (members.some((member) => member.settled === false)) return;
    for (const member of members) {
      if (!this.agents.has(member.id)) continue;
      this.removeRecord(member.id, member);
    }
  }

  private cleanup() {
    const cutoff = Date.now() - this.evictAfterMinutes * 60_000;
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      // Stopped but still unwinding: removing it would dispose a session a live run is still writing to. A paused
      // child is not this case — the eviction takes it with its parent, and its files with it (#333).
      if (record.settled === false) continue;
      // A recovered record's `completedAt` is the end its ledger recorded, which can be long past; its window runs
      // from the adoption, so a restart does not evict a pause on the first tick (#333).
      if (Math.max(record.completedAt ?? 0, record.adoptedAt ?? 0) >= cutoff) continue;
      // Listed as background work until delivered, so kept until then. Bounded: a top-level result is
      // delivered by its nudge, a nested one by its parent's pull or by the parent's settle.
      if (!record.resultDelivered) continue;
      this.removeSubtree(id);
    }
  }

  /**
   * Remove all completed/stopped/errored records immediately.
   * Called on session start/switch so tasks from a prior session don't persist.
   * Pass skipUnconsumed=true to preserve records the LLM hasn't read yet
   * (resultConsumed=false) — they will be evicted by the cleanup timer instead.
   */
  clearCompleted(skipUnconsumed = false): void {
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      // See cleanup(): an unwinding run keeps its record and its file until it ends; a pause goes with its subtree.
      if (record.settled === false) continue;
      if (skipUnconsumed && !record.resultConsumed) continue;
      this.removeSubtree(id);
    }
  }

  /** Whether any agents are still running or queued. */
  hasRunning(): boolean {
    return [...this.agents.values()].some(
      r => r.status === "running" || r.status === "queued",
    );
  }

  /** Abort all running and queued agents immediately. Every settle it writes is marked as a shutdown stop. */
  abortAll(): number {
    let count = 0;
    // Clear queued agents first. A gate waiter's run is still running, so only its wait ends here.
    for (const entry of this.slotFifo) {
      if (entry.kind === "gate") {
        this.endGate(entry, "aborted");
        continue;
      }
      const record = this.agents.get(entry.id);
      if (record) {
        record.endedBy = "stop";
        this.settleStoppedWithoutRun(record, false, true);
        count++;
      }
    }
    this.slotFifo = [];
    // Abort running agents
    for (const record of this.agents.values()) {
      if (record.status === "running") {
        dropChildDialogs(record.id);
        record.dialog = undefined;
        record.endedBy = "stop";
        record.abortController?.abort();
        record.status = "stopped";
        record.completedAt = Date.now();
        // A shutdown stop is deliberate, not a crash: its settle entry goes out now, before the session is replaced.
        this.ledgerSettle(record, true);
        this.stopLedgered.add(record.id);
        count++;
      }
    }
    return count;
  }

  /**
   * Wait for all running and queued agents to complete (including queued ones).
   *
   * A stopped run is still unwinding when its `settled` flag is `false`: it no
   * longer counts as `running` but still holds its slot, so its promise is part
   * of the pending set — the queued records behind it start only once it
   * settles.
   */
  async waitForAll(): Promise<void> {
    // Loop because drainQueue respects the concurrency limit — as running
    // agents finish they start queued ones, which need awaiting too.
    while (true) {
      this.drainQueue();
      const pending = [...this.agents.values()]
        .filter(r => r.status === "running" || r.status === "queued" || r.settled === false)
        .map(r => r.promise)
        .filter(Boolean);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  /** This manager's runs and those of the draining activations share `maxConcurrent`. */
  private poolFull(): boolean {
    const draining = this.drainingPools.reduce((sum, pool) => sum + pool.runningCount(), 0);
    return this.slotHolders.size + draining >= this.maxConcurrent;
  }

  /** Runs holding a pool slot. A handed-over root reports none: its holders now count on the live root. */
  runningCount(): number {
    return this.handover ? 0 : this.slotHolders.size;
  }

  /** Counts the runs of older draining activations against this manager's slots. */
  setDrainingPools(pools: DrainingPool[]): void {
    this.drainingPools = pools;
    this.drainQueue();
  }

  /** Counts the runs a handed-over root still holds, so this manager's admissions see them. */
  adoptSlotHolders(ids: Iterable<string>): void {
    for (const id of ids) this.slotHolders.add(id);
  }

  /**
   * Hands this manager over to a reloading activation. Queued top-level spawns and
   * idle subtrees leave now as data. A queued nested child starts here instead: its
   * parent stays with it, and its slot is handed over with the holders, so the pool
   * may briefly exceed maxConcurrent until it settles. A subtree with a live run stays
   * here and reports through the handover when it settles. Nothing is aborted or disposed.
   */
  beginDrain(nudged: NudgeEntry[], activity: ReadonlyMap<string, AgentActivity> = new Map()): ReloadHandover {
    const queued: QueuedSpec[] = [];
    const gated: GateEntry[] = [];
    const nested: { id: string; record: AgentRecord; args: SpawnArgs }[] = [];
    for (const entry of this.slotFifo) {
      if (entry.kind === "gate") {
        gated.push(entry);
        continue;
      }
      const record = this.agents.get(entry.id);
      if (record?.status !== "queued") continue;
      if (record.parentAgentId !== undefined) {
        nested.push({ id: entry.id, record, args: entry.args });
        continue;
      }
      queued.push({ id: entry.id, type: entry.args.type, prompt: entry.args.prompt, options: toSpawnData(entry.args.options) });
      this.agents.delete(entry.id);
    }
    this.slotFifo = [];
    for (const { id, record, args } of nested) this.startQueued(id, record, args);
    // No spend crosses as a pooled aggregate: every read was booked into this session as it happened (#272), so
    // the hand-over carries only runs and data. A read that lands after the reload reaches `onUsage` below.
    const handover = new ReloadHandover(this.moveIdle().flat(), queued, nudged, this, activity, this.slotHolders);
    this.handover = handover;
    this.onStart = undefined;
    this.onCompact = undefined;
    this.onSteered = undefined;
    this.onUsage = (record, usage) => handover.emit({ kind: "usage", dto: toDto(record), usage });
    // The waiters' runs ask the live root again: their wait ends here with "reroute".
    for (const entry of gated) this.endGate(entry, "reroute");
    return handover;
  }

  /** Feeds a usage report that a draining run emitted during the reload into this manager's usage hook. */
  replayUsage(record: AgentRecord, usage: LifetimeUsage): void {
    // A hand-over's delta is growth: the draining activation read it after the reload and left it for this
    // one to book, which the sink does the moment it sees it.
    this.onUsage?.(record, usage, "growth");
  }

  /**
   * Takes a record handed over by a reloaded activation. `notify` announces a run that settled while draining.
   * A top-level record's settle writes through `writer`, this activation's session: the hand-over is keyed by that
   * session, so it is the spawner session of every adopted top-level record. The record's spawn entry stays with the
   * old activation's session; a nested one writes into its parent's file, adopted from the same hand-over (#333).
   */
  adopt(item: HandoverItem, notify: boolean, writer: LedgerWriter): AgentRecord {
    const record = fromDto(item.dto);
    // An older activation can hand over a settled record that still holds its session. Tear it down here, so no
    // settled record keeps a live session. Only an in-memory child (no file) needs its entries kept for a reopen.
    const session = item.session;
    if (session) {
      if (!record.sessionFile) record.memoryEntries ??= captureMemoryEntries(session);
      record.sessionSnapshot ??= snapshotSession(session);
      // Refuse a reopen until the old session is gone, so two sessions never write one file.
      record.transition = "teardown";
      void teardownChildSession(session).finally(() => this.endTransition(record));
    }
    record.settled = true;
    this.agents.set(record.id, record);
    if (record.parentAgentId === undefined) this.rootLedgerWriters.set(record.id, writer);
    if (notify) this.notifyCompleted(record);
    return record;
  }

  /** A draining run settled: moves the subtrees that became idle and frees its slot. */
  private releaseSettled(): void {
    if (!this.handover) return;
    for (const items of this.moveIdle()) this.handover.emit({ kind: "settled", items });
    this.handover.emit({ kind: "slotFreed" });
  }

  /**
   * Hands over what became idle after a delivery that produced no run in a draining manager: `moveIdle` runs
   * only at `beginDrain` and on a draining run's settle, so otherwise the record the delivery reopened would
   * stay here and never reach the successor. A record that is being reopened, tearing down, or running is
   * skipped and nothing is emitted for it. No slot is freed — this delivery never held one.
   */
  private handOverIdle(): void {
    if (!this.handover) return;
    for (const items of this.moveIdle()) this.handover.emit({ kind: "settled", items });
  }

  /** Removes every top-level subtree with no live run from this manager, parents first. */
  private moveIdle(): HandoverItem[][] {
    const groups: HandoverItem[][] = [];
    for (const record of [...this.agents.values()]) {
      if (!this.agents.has(record.id)) continue;
      if (record.parentAgentId !== undefined && this.agents.has(record.parentAgentId)) continue;
      const group = this.subtree(record);
      // A record mid-reopen stays: its delivery finishes here, and moving it would tear down the
      // session it is about to resume into.
      if (group.some((member) => member.status === "queued" || member.status === "running" || member.settled === false || member.transition !== undefined || this.reopening.has(member.id))) continue;
      for (const member of group) this.agents.delete(member.id);
      groups.push(group.map((member) => ({ dto: toDto(member), session: member.session })));
    }
    // Nothing left to sweep: stop the interval now instead of waiting for dispose().
    if (this.agents.size === 0) clearInterval(this.cleanupInterval);
    return groups;
  }

  /** A record and its nested descendants, parents first. */
  private subtree(root: AgentRecord): AgentRecord[] {
    const members = [root];
    for (const member of members) {
      for (const record of this.agents.values()) {
        if (record.parentAgentId === member.id) members.push(record);
      }
    }
    return members;
  }

  /** `prune` is false in a child activation: only the root prunes git worktrees, which are repo-wide state. */
  async dispose(prune = true): Promise<void> {
    clearInterval(this.cleanupInterval);
    for (const life of this.lives.values()) clearInterval(life.tick);
    for (const id of [...this.capTimers.keys()]) this.clearCap(id);
    // Input parked for a hand-over item that never reached adoption dies with this manager.
    for (const [id, parked] of this.adopting) {
      if (parked.length > 0) console.warn(`[pi-subagents] dropped ${parked.length} input(s) parked for ${id} during shutdown`);
    }
    this.adopting.clear();
    for (const [id, record] of this.agents) {
      const count = record.pendingInput?.length ?? 0;
      if (count > 0) console.warn(`[pi-subagents] dropped ${count} input(s) parked for ${id} during shutdown`);
      record.pendingInput = undefined;
    }
    // Clear the FIFO. A gate waiter's wait ends here, so its run does not hang.
    for (const entry of this.slotFifo) {
      if (entry.kind === "gate") this.endGate(entry, "aborted");
    }
    this.slotFifo = [];
    // An in-flight run keeps its session file for the crash-recovery follow-up;
    // a settled one is deleted here, because the manager's map is discarded and
    // nothing would ever revisit it.
    // A run whose ledger is still owed keeps its file too, and so does every settled ancestor of it: a nested run's
    // entries live in its parent's session file (#333), and a paused descendant's only ledger is that file.
    const keepFiles = new Set<string>();
    for (const record of this.agents.values()) {
      if (!this.owesLedger(record)) continue;
      for (let at: AgentRecord | undefined = record; at !== undefined; at = at.parentAgentId === undefined ? undefined : this.agents.get(at.parentAgentId)) {
        keepFiles.add(at.id);
      }
    }
    const retiring: Promise<void>[] = [];
    for (const [id, record] of this.agents) {
      retiring.push(this.removeRecord(id, record, keepFiles.has(id)));
    }
    // Resolves once every child session has shut down, so a caller can announce the shutdown after it.
    await Promise.all(retiring);
    if (!prune) return;
    // Prune any orphaned git worktrees (crash recovery)
    try { pruneWorktrees(process.cwd()); } catch { /* ignore */ }
    // Also prune every repo a worktree was created in or resumed from (its common
    // dir) — a clean exit with in-flight agents would otherwise leave stale
    // registrations there.
    for (const repo of this.worktreeRepos) {
      try { pruneWorktrees(repo); } catch { /* ignore */ }
    }
  }
}
