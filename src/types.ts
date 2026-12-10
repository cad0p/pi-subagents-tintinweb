/**
 * types.ts — Type definitions for the subagent system.
 */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession, FileEntry } from "@earendil-works/pi-coding-agent";
import type { ChildSessionSettings, SessionLifecycle, TurnBudget } from "./agent-runner.js";
import type { LifetimeUsage, SessionLike } from "./usage.js";
import type { WorktreeRecord } from "./worktree.js";

export type { ThinkingLevel };

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

/** Names of the three embedded default agents. */
export const DEFAULT_AGENT_NAMES = ["general-purpose", "Explore", "Plan"] as const;

/** Memory scope for persistent agent memory. */
export type MemoryScope = "user" | "project" | "local";

/**
 * Isolation mode for agent execution.
 *
 * `"off"` exists for the caller's benefit, not the runtime's: models that fill
 * every optional parameter had no legal way to decline a single-value
 * `isolation` field and kept spawning worktrees they had just reasoned their
 * way out of. It is an input spelling only — `resolveAgentInvocationConfig`
 * collapses it to `undefined`, so nothing downstream sees a value other than
 * `"worktree"`. In an agent file it is a genuine veto, since agent config
 * outranks tool-call params.
 */
export type IsolationMode = "worktree" | "off";

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
  name: string;
  displayName?: string;
  description: string;
  builtinToolNames?: string[];
  /**
   * The file's `tools:` asked for every built-in tool — it was omitted, or named only `*`/`all` —
   * so `builtinToolNames` holds the default materialised by the parser rather than a declaration.
   * The `inherit_context` gate reads this instead of the list (#267); a config built by code, with
   * no such flag, still counts as declaring the tools it sets.
   */
  toolsUnrestricted?: true;
  /** Raw `ext:` selector entries from the `tools:` CSV, e.g. ["ext:foo", "ext:bar/x"].
   * Presence of any entry flips extension tools to an explicit allowlist. */
  extSelectors?: string[];
  /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
  disallowedTools?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  extensions: true | string[] | false;
  /** Extension-name denylist applied after the `extensions:` include set. Exclude wins.
   * Plain canonical names only (case-insensitive); no paths, no wildcard. */
  excludeExtensions?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  skills: true | string[] | false;
  /** Child-session model scope (`ctx.scopedModels`). true/undefined = pi's
   *  merged `enabledModels` settings scope, read per spawn (the `inherit`
   *  frontmatter alias), string[] = only the listed model patterns (pi's
   *  `--models` grammar: globs and `:thinking` suffixes included), false = no
   *  scope. Controls which models the child session offers for cycling and to
   *  in-session extensions that read the scope (e.g. pi-fallback-provider's
   *  settle-boundary fallback). */
  scopedModels?: true | string[] | false;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  /** Keep this subagent's pi session file after the run settles. Every run
   *  writes a session file while it runs (crash recovery); without this the file
   *  is deleted when the agent record is removed — the eviction (`evictAfterMinutes`) or a
   *  session switch. */
  persistSession?: boolean;
  /** Optional directory for the run's pi session file. Omitted = pi's normal session location. */
  sessionDir?: string;
  /**
   * Nested delegation, off by default: undefined = no nested tools;
   * "all" = any enabled agent; string[] = only those agent types.
   */
  allowedSubagents?: "all" | string[];
  /** Per-agent nesting cap. Can only tighten the inherited
   *  `maxSubagentDepth`, never raise it. Omitted = inherit. */
  maxSubagentDepth?: number;
  systemPrompt: string;
  promptMode: "replace" | "append";
  /**
   * Whether the file set `prompt_mode:`. Omitted, it parses to the documented default `replace`
   * without the author declaring an own prompt, which is what the `inherit_context` gate reads
   * (#267). Undefined on a config built by code, where `replace` is a declaration.
   */
  promptModeDeclared?: boolean;
  /** Default for spawn: fork parent conversation. undefined = caller decides. */
  inheritContext?: boolean;
  /** Persistent memory scope — agents with memory get a persistent directory and MEMORY.md */
  memory?: MemoryScope;
  /**
   * Isolation mode — "worktree" runs the agent in a temporary git worktree,
   * "off" refuses one even when the caller asks (frontmatter outranks params).
   */
  isolation?: IsolationMode;
  /** true = this is an embedded default agent (informational) */
  isDefault?: boolean;
  /** false = agent is hidden from the registry */
  enabled?: boolean;
  /** Where this agent was loaded from */
  source?: "default" | "project" | "global";
  /** Path of the .md it was loaded from. Unset for embedded defaults. */
  sourcePath?: string;
}


/**
 * How `AgentManager.deliver` took a message: "queued" (no session yet), "delivered" (steered into the running
 * session), "resumed" (a finished record restarted from its file with a fresh max_turns), "resumedAfterCrash" (an
 * interrupted record — crashed, or stopped at a shutdown — restarted from its file with a note on its interruption), "held" (parked until a teardown or a hand-over's
 * adoption ends), or false (nothing was delivered: still settling, stopped with its parent, or no session left to reopen).
 */
export type DeliverOutcome = "delivered" | "queued" | "resumed" | "resumedAfterCrash" | "held" | false;

/** One input parked for later: the text, who sent it (absent = the owner), and a named agent sender's short id. */
export type QueuedInput = { text: string; from?: string; fromId?: string };

export interface AgentRecord {
  id: string;
  /** Readable address given at spawn (1-64 of `[A-Za-z0-9_-]`, unique case-insensitively). Absent on an unnamed
   *  record and on one recovered from a ledger entry that predates names. */
  name?: string;
  type: SubagentType;
  description: string;
  /** `interrupted`: a run cut short by a crash or a quit and rebuilt from the ledger. A final, resumable status that behaves like `stopped`. */
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "interrupted";
  result?: string;
  error?: string;
  /** The tool the run is executing right now, for `ListAgents`. Stamped by the manager's activity
   *  wrappers; cleared when the tool ends and wherever the run-local turn count resets. */
  currentTool?: string;
  toolUses: number;
  startedAt: number;
  completedAt?: number;
  /**
   * When this process adopted the record from a ledger (`adoptInterrupted`). A recovered record keeps the time its
   * run actually ended in `completedAt`, because the row and its elapsed time show that end (#333); the eviction
   * window starts here instead, so a pause or a crash older than `evictAfterMinutes` is not swept on the first
   * cleanup tick after the restart.
   */
  adoptedAt?: number;
  /** Set on a run recovered from a crash: when the crash was detected. */
  interruptedAt?: number;
  /** Set on a run recovered from a crash: when its session file last saved anything (the crash came after it); unset when unreadable. */
  crashedAt?: number;
  /** Interrupted settles in a row for this run, including this crash (the crash-loop guard's count). */
  crashCount?: number;
  /** Set on a run recovered from a shutdown stop: pi quit while it ran. It is resumed like a crashed run, but it did not crash. */
  stoppedAtShutdown?: boolean;
  /** Directory the run executed in (its worktree for an isolated run). A recovered run restores it when it still exists. */
  runCwd?: string;
  /** Directory the run loaded its agent config from. */
  configCwd?: string;
  /** Live child session. Set while the record runs or is torn down; cleared at settle. */
  session?: AgentSession;
  /** Session file kept after `session` is dropped, so a failed reload can reopen the child. */
  sessionFile?: string;
  /** Persistent subscription and abort forwarding for `session`. Detached at settle. */
  lifecycle?: SessionLifecycle;
  /** Set while the settle tail tears the child session down. Resume and reopen refuse such a record. */
  transition?: "teardown";
  /** Frozen session stats taken at settle. Readers use this instead of a live session. */
  sessionSnapshot?: SessionLike;
  /** Entries of an in-memory child (no session file), captured at settle so a resume can reopen it. */
  memoryEntries?: FileEntry[];
  /** Resolved inputs the child was built from; `resume` rebuilds its session from them. Its
   *  model and thinking level are the request for a session with no messages; a session with
   *  messages restores its own (#264). */
  childSettings?: ChildSessionSettings;
  /** Resolved `persist_session` for this run, captured at spawn so the removal
   *  path never re-resolves the agent registry. A resume reuses the record and
   *  therefore its first run's decision. */
  persistSession?: boolean;
  abortController?: AbortController;
  promise?: Promise<string>;
  /** Whether the run promise has fully unwound. Tri-state: `undefined` = no run
   *  began — a fresh queued record, or a start that failed in `drainQueue`
   *  before the counter/`settled` write; `false` = a run is in flight or a
   *  `stopped` run's promise is still settling; `true` = the completion tail
   *  finished, or a queued record was stopped before it ever started.
   *  `startAgent` and `resume` set `false`; `afterRun` and a queued stop set
   *  `true`. Resuming keys on `=== false` so a record that never ran is not
   *  blocked. */
  settled?: boolean;
  /** Whether a completion was already announced for this run. A hand-over carries it so the adopting
   *  activation does not announce a run the old activation reported; a resume clears it for its new run. */
  notified?: boolean;
  /** Set when the result was already shown to its consumer (the RPC `consume` verb) — suppresses the
   *  completion notification. */
  resultConsumed?: boolean;
  /** Set once the run's result reached its consumer or can no longer reach one: the completion nudge was
   *  sent (a throwing send counts, so a retry cannot duplicate it), an RPC caller marked it consumed, or the
   *  owning parent settled and aborted this child. Set by `index.ts` (nudge/consume) and
   *  `agent-manager.ts` (parent settle). Read by the pi-background-work provider, which
   *  lists a record until this is true. A resume clears it for the new run. */
  resultDelivered?: boolean;
  /** Set when the owning parent refused this child's nested result after NESTED_SEND_ATTEMPTS sends. The child stays pullable,
   *  its parent's finish names it, and the parent does not wait on it. A resume clears it. */
  nestedStalled?: boolean;
  /** Steering messages queued before the session was ready. */
  pendingSteers?: QueuedInput[];
  /** Input parked while a teardown runs (`transition`); delivered item by item when it ends. */
  pendingInput?: QueuedInput[];
  /** Counts runs of the session. Increments at each run start; the finish check's quiet ticks must share one value. */
  runSeq?: number;
  /** Set at `agent_end`, cleared by the finish check that run scheduled. `agent_end` ends a low-level attempt, not
   *  necessarily the run: pi's retry, the settle boundary and compaction continue the same run in place, so input
   *  steers into a session that still streams and is held only once it has stopped. */
  ending?: boolean;
  /** Input received in the ending window; handed over by the finish check's wake. Blocks finish until then. */
  held?: QueuedInput[];
  /** Framed steers sent into the record's session that pi has not started yet, by batch. A custom message never
   *  enters the session's prompt queue, so `clearQueue` cannot report it: the finish's loss report names what is left. */
  sentFramed?: Array<{ batch: string; content: string }>;
  /** Deliveries whose `prompt()` has not reported yet (preflight). Blocks finish until they do. */
  preflight?: number;
  /** Set while the run waits at the slot gate for a pool slot. Cleared when the slot is granted or the wait ends. */
  gated?: boolean;
  /** Set while the record is idle with pending background work. Its status stays `running`. */
  waiting?: { since: number; items: string[] };
  /**
   * Set while a child extension's dialog (select/confirm/input/editor/custom) is parked waiting for
   * the human. A display flag, never a status: `record.status` stays `running`, so `abort()` and
   * `deliver` keep working for a parked child. Cleared when the dialog is answered, cancelled or
   * the agent is stopped.
   */
  dialog?: { since: number; title: string };
  /** The lifecycle's max_turns counter. Counts every run; a resume starts a fresh one. */
  turnBudget?: TurnBudget;
  /** The working directory the run started in. The run cap reads its background-work policy here, at spawn and at resume. */
  cwd?: string;
  /**
   * Read-only legacy: an older release ended the run at the wall-time cap. Nothing writes it now, the cap itself no
   * longer ends a run, and it survives only while such a record is in memory — the ledger persists neither field.
   */
  limitReason?: "time";
  /** Read-only legacy, with `limitReason`: which cap event ended the run — `wrapped`, or `stopped` at the hard stop. */
  timeLimit?: "wrapped" | "stopped";
  /** The run cap in minutes, stored when the interval is armed. A run the cap no longer ends keeps it; it is not an outcome. */
  capMinutes?: number;
  /** Set when the owning parent settled and aborted this nested child. Input is refused: nobody can read the answer. */
  ownerAborted?: boolean;
  /** How this run ended when it was not its own finish: `stop` = a deliberate stop (user, RPC, `TaskStop`, parent
   *  cascade, quit), `pause` = its parent's settle paused it. Cleared by `resume`. */
  endedBy?: "stop" | "pause";
  /** Who stopped the run when it was not a person: the model of `main` or of an agent (by id) with `TaskStop`, or another
   *  extension over `subagents:rpc:stop`. Absent = the user (a UI surface, or interrupting main). Cleared by `resume`. */
  stoppedBy?: "main" | "rpc" | { agentId: string };
  /**
   * Set on a nested run recovered as paused (#298): the parent whose end paused it, when that parent's run ended and
   * the description it settled with, read from the same ledger. A pause writes no settle entry of its own, so recovery
   * reads the cause from the rewritten spawn entry, or — on a ledger from an older release — from that parent settle
   * while the child's spawn entry is still open. With no endedAt there is no parent record of the end in this ledger.
   */
  pausedBy?: { parentId: string; endedAt?: number; description?: string };
  /**
   * Nested runs a quit stopped before their spawn entry, read from this record's own session file at recovery (#333):
   * no transcript, so nothing can resume them, and only this record's context still holds their prompts. Its resume
   * note names them; `askUser` carries the crash policy's decision for them. Cleared by the resume that delivers it.
   */
  stoppedChildren?: { stops: { id: string; type?: string; description?: string }[]; askUser: boolean };
  /** Worktree info if the agent is running in an isolated worktree. */
  worktree?: WorktreeRecord;
  /** Worktree cleanup result after agent completion. */
  worktreeResult?: { hasChanges: boolean; branch?: string };
  /**
   * Lifetime usage breakdown: this session's own cumulative spend (read from pi's
   * `getSessionStats()`) plus what descendants folded in. Total = input + output +
   * cacheWrite (cacheRead deliberately excluded — see issue #38). Initialized to
   * zeros at spawn.
   */
  lifetimeUsage: LifetimeUsage;
  /**
   * This session's own cumulative usage at the last read, as pi reports it — the baseline the
   * parent's pool is measured against. Absent on a record whose session is not known to this
   * activation (ledger recovery, a hand-over from an older release): the next read seeds it and
   * reports nothing retroactively.
   */
  usageBaseline?: LifetimeUsage;
  /**
   * The part of `lifetimeUsage` that came from descendants' folded deltas, kept apart so a seed
   * from this session's own file adds the file's totals on top instead of replacing or
   * double-counting them. A descendant's spend is in another session file, so it is never part of
   * `usageBaseline`.
   */
  foldedUsage?: LifetimeUsage;
  /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
  compactionCount: number;
  /** Run-local agentic turn count, stamped via the `onTurnEnd` callback.
   *  Initialized to 1 at spawn and reset to 1 when a resume starts, and zeroed
   *  when a record is stopped before its run starts (a never-started report
   *  carries no turn), so it describes the current run; the record's `toolUses`
   *  stays cumulative across resumes. A second source exists in the `Agent`
   *  tool's execute closure (the closure-local `AgentActivity.turnCount` used
   *  for the live FleetView row), which is unreachable from a surface that reads
   *  the record — hence the record needs its own field. `ListAgents` reads it
   *  through the roster line's status. */
  turnCount?: number;
  /** The child session's ID, set at spawn: the key a child's own record is
   *  found by, and the session its transcript is filed under. */
  sessionId?: string;
  /** Session key of the session that spawned this record, captured once in `AgentManager.spawn()`: the
   *  parent record's `sessionId` for a nested record, otherwise the main session's id from the spawning
   *  context. The pi-background-work provider reports the record under this key. Never recomputed. */
  spawnerSessionId?: string;
  /** Resolved spawn params for UI display, kept current: a model or thinking switch inside a
   *  child's view rewrites it (`adoptSessionModel`, and the view's own write-back), and the settle
   *  tail adopts the live session's last selection, so the FleetView row and the record footer name
   *  the model the session last reported — which is what the next resume restores (#264). */
  invocation?: AgentInvocation;
  /** Nesting depth: a top-level subagent is 1, its children 2, and so on. */
  depth?: number;
  /** Set on records spawned by a nested delegation tool: the owning agent's id.
   *  Nested records are reachable only through their parent's scoped tools, so
   *  every top-level surface (notification, FleetView, `/agents`, RPC, the Agent
   *  tool) filters them out. */
  parentAgentId?: string;
  /** Effective nesting cap inherited by this branch, so a child hands its own
   *  cap down instead of re-reading the process setting. */
  maxSubagentDepth?: number;
  /** Session id of the root (main) session this branch descends from. Nested
   *  spawns inherit it so their transcripts file under the same session
   *  directory as their ancestors' instead of the child session's own id. */
  rootSessionId?: string;
  /** Directory this branch started in, before any worktree isolation: every nested
   *  spawn inherits it, so a relative `session_dir` resolves outside every ancestor
   *  worktree that cleanup will delete. Absent on a record spawned by an older release. */
  rootCwd?: string;
  /** Effective max turns applied to the agent's run — caller-supplied value,
   *  then the agent-config value, then the settings default
   *  (`getDefaultMaxTurns()`), then normalized. Captured at spawn so a surface
   *  that reads the record sees the same value the FleetView row displays (the
   *  activity tracker is closure-local and unreachable from it). Resolved in `manager.spawn`
   *  so every spawn path (Agent tool, scheduler, RPC) agrees on the value. */
  effectiveMaxTurns?: number;
}

/**
 * What a session reports as its level: pi's `ThinkingLevel` plus the `"off"` a
 * model with thinking disabled reports. Spawning still takes a `ThinkingLevel`
 * (`RunOptions`), but a resume request can be `"off"`: the child view stores what
 * the user picked, so the two stored settings (`ChildSessionSettings`,
 * `SpawnedLedgerEntry`) carry this union.
 */
export type EffectiveThinkingLevel = ThinkingLevel | "off";

/**
 * Advertised thinking levels, ordered to mirror pi-ai's EXTENDED_THINKING_LEVELS
 * (`off` + every `ThinkingLevel`). Single source for the generated-agent template,
 * the `/agents` wizard and a child view's /thinking completions and cycle, so these
 * lists can't drift behind pi again (#147). Availability of any level still depends
 * on the host pi version and the selected model — pi clamps unsupported levels down.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** pi's `DEFAULT_THINKING_LEVEL` (`core/defaults.js`), unexported there: the level a session falls back to. */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

export interface AgentInvocation {
  /** Short display name for tight rows, e.g. "haiku 4.5". Always set once known. */
  modelName?: string;
  /** Canonical `provider/id`, for surfaces with room to disambiguate providers. */
  modelId?: string;
  /** The level actually in effect, once a session exists to report one. */
  thinking?: EffectiveThinkingLevel;
  /**
   * The level the spawn requested, or — after a switch made in the child's view —
   * the level the session ended at: view writes store pi's outcome, never a separate
   * request, so a `thinking`/`requestedThinking` pair only diverges when pi clamped a
   * spawn request. Compared against `thinking` for the "(asked X)" tag.
   */
  requestedThinking?: EffectiveThinkingLevel;
  maxTurns?: number;
  inheritContext?: boolean;
  isolation?: IsolationMode;
  /**
   * The agent profile the child view last applied (`/agent`, ctrl+space, #265); undefined means the
   * spawn type. A /reload hand-over carries both this and `childSettings`, which holds the scope the
   * apply wrote, so a re-pointed settled child resumes on its new profile. The crash ledger records
   * neither: a recovered run keeps its spawn type's scope — its model and level come from its own
   * session file (#264).
   */
  profile?: string;
}

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}

/**
 * A subagent spawn registered to fire on a schedule.
 *
 * Stored at `<cwd>/.pi/subagent-schedules/<sessionId>.json`. Session-scoped:
 * survives `/resume` but resets on `/new`, mirroring pi-chonky-tasks.
 */
export interface ScheduledSubagent {
  id: string;
  /** Unique within store. Defaults to `description`. */
  name: string;
  description: string;
  /** Raw user input — cron expr | "+10m" | ISO | "5m". */
  schedule: string;
  scheduleType: "cron" | "once" | "interval";
  /** Computed at create time for interval/once. */
  intervalMs?: number;

  // spawn params (subset of Agent tool params; no inherit_context, no resume)
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolation?: IsolationMode;

  // state
  enabled: boolean;
  /** ISO timestamp. */
  createdAt: string;
  lastRun?: string;
  lastStatus?: "success" | "error" | "running";
  /** Refreshed on every fire and on store load. */
  nextRun?: string;
  runCount: number;
}

export interface ScheduleStoreData {
  /** For future migrations. */
  version: 1;
  jobs: ScheduledSubagent[];
  /**
   * Records shadowed by an earlier duplicate with the same id. Written back
   * verbatim, never promoted to live jobs; deleting an id purges its shadowed
   * records too.
   */
  shadowed?: ScheduledSubagent[];
}
