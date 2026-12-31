/**
 * Pi Roam's subagent engine as a plain pi-durable extension, for a host that keeps many top-level conversations in one
 * store (bb's threads) or many chats of one session (Pi Roam).
 *
 * The engine's source is used unchanged. It expects one main conversation per session and reads its helpers from a
 * session registry; here it is made once per PARENT conversation, over that parent's helpers alone, so what the engine
 * calls "main" is always the conversation that started the helper. That is what sends each answer to its own thread,
 * lets two threads use the same helper name, and lets a helper have helpers.
 *
 * THE TOOLS ARE THE CLI'S. A model on the laptop, in bb and in Pi Roam reads the same four tools — Agent, SendMessage,
 * ListAgents, TaskStop — with the same names, fields and sentences (src/shared), the person's own agent types, and the
 * shared concurrency cap (a spawn past it is queued, never refused). Roam's own spawn/send/answer/update/stop/list stay
 * inside this file: they start, message and stop a helper, and they resume after a restart, but a model never sees them.
 * A field this host cannot honour is refused in plain words, never ignored.
 *
 * Install one engine per open harness: registry.install(createRoamEngine()). No other wiring: every call brings the
 * harness it runs in (its api or its runtime).
 */
// A TYPE ONLY: a Pi Roam plugin may not import Chord at run time (its script loader refuses it: "plugins import Chord
// through the app's API"), and it never has to here. A Context is an interface of four members, so the one value this
// file has to carry — the call's api — is carried by the small derivation below, not by chord's own.
import { dirname } from "node:path";
import { accountReason, classifyAccountError } from "@cad0p/pi-fallback-provider/classify";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  AssistantEntry,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  type Extension,
  LiveDoc,
  type RegistrySnapshot,
  type SettledSubmissionRecord,
  SubmissionSettled,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { Anchor, allowedTools, carrier, messageDraft, namespacesOf, report, subagentTools, withChordHost } from "roam-engine";
import { nameRefusal, sameName } from "../shared/agent-name.js";
import {
  AGENT_TOOL_GUIDELINES,
  type AgentConfig,
  agentMemory,
  agentToolSchema,
  broadcastAnswer,
  buildAgentToolDescription,
  buildTypeListText,
  cleanupWorktreeSteps,
  completionReport,
  createWorktreeSteps,
  DEFAULT_SETTINGS,
  type DeliverOutcome,
  deliveryStateText,
  deliveryText,
  depthRefusal,
  type EnvInfo,
  envOf,
  expandSkillTask,
  getAgentConfigIn,
  getAvailableTypesIn,
  getConfigIn,
  type HelperPlan,
  type Host,
  type HostModels,
  helperInstructions,
  helperPlan,
  homeOf,
  IMPLICIT_FALLBACK,
  isForkType,
  loadSettings,
  type ModelChoice,
  modelMissingText,
  type Nesting,
  nestedMaxDepth,
  nestedTypes,
  notRunningText,
  notStoppableText,
  notYoursToStopText,
  onlyOwnerResumesText,
  type PersonEnv,
  type PersonRules,
  personRules,
  preloadSkills,
  readOn,
  recreateWorktreeSteps,
  removedParamError,
  resolveAgentInvocationConfig,
  resolveNestedTypeIn,
  SENT_TO_MAIN,
  SKILLS_WITHHELD,
  SUBAGENT_TOOL_NAMES,
  safeTruncate,
  stopAcceptedText,
  type TurnLimit,
  toSingleLine,
  turnLimitOf,
  unreadText,
  validateWorktreeSteps,
  WORKTREE_REFUSAL,
  type WorktreeCleanupResult,
  type WorktreeInfo,
  worktreeNote,
} from "../shared/index.js";
import {
  CAP_REPORT_NOTICE,
  CAP_REPORT_STEER,
  LIST_AGENTS_DESCRIPTION,
  OPEN_ASK_NOTE,
  ROAM_SEND_MESSAGE_DESCRIPTION,
  SCHEDULE_FORK_REFUSAL,
  SCHEDULE_NESTED_REFUSAL,
  SCHEDULING_OFF,
  SEND_MESSAGE_MESSAGE_TEXT,
  SEND_MESSAGE_TO_TEXT,
  scheduledText,
  TASK_STOP_DESCRIPTION,
  TASK_STOP_TASK_ID_TEXT,
} from "../shared/tool-texts.js";
import { chatFork } from "./chat-fork.js";
import { answersWithOurs, HOST_ANSWER, HOST_LIST, HOST_SEND, hintOnHostTool, scriptsWriteOurWay, withOneWayToWrite } from "./host-messages.js";
import { cannotAskText, notAllowedText, type OwnQuestion, ownInstructions, withOwnInstructions } from "./own-instructions.js";
import { type HelperParts, narrows, partsOf, partWarnings } from "./parts.js";
import { type Around, dropUnread, endedRun, lately, unreadAfterStop, usedBy } from "./report.js";
import { maxBackgroundWait, runReportTask } from "./run-report.js";
import { addJob, type Job, type JobCall, JobsDoc, jobLines, MANAGE_JOBS, scheduleTask } from "./schedule.js";
import { folderRefusal, folderToAsk, spawnFolder, type TrustFiles } from "./spawn-folder.js";
import { STOP, type StopInput, type StopResult, stopTask } from "./stop.js";
import {
  agentLabelOf,
  CHATS_SHOWN,
  type ChatList,
  chatDeliveredText,
  findChat,
  hostRefusal,
  isChatId,
  notFoundText,
  type OtherChat,
  otherChatsText,
  ownerOf,
  type Record_,
  type RunState,
  resolveAddress,
  rosterText,
  type SentNote,
  spawnResultText,
  startedBy,
  subjectOf,
} from "./surface.js";
import { turnLimit } from "./turn-limit.js";
import { branchLeftBy, existsOn, moveToHead, runOn, tmpOn } from "./worktree.js";

/** One helper: its parent conversation, its name (unique among that parent's helpers not archived) and its choices. */
export type HelperRow = {
  parent: string;
  name: string;
  archived?: boolean;
  /** Stopped before it ever ran: its first message is never delivered (TaskStop on a queued agent). */
  stopped?: boolean;
  /** Its owner stopped it with TaskStop: its report says so. Left out again once the report is sent. */
  stoppedByOwner?: boolean;
  /** With `stoppedByOwner`: it was the person who stopped it, between two of its runs. */
  stoppedByPerson?: true;
  /** An agent above it was stopped: the messages under way to it by then, those with a smaller id, end without a report. */
  stopsBefore?: number;
  /** When it was last stopped, by itself or with one above it, in epoch milliseconds. */
  stoppedAt?: number;
  /** Its end when it was put away by itself (`putAwayOld`): a person who takes it out again keeps it until its next one. */
  putAway?: number;
  /** The folder it works in, when it was started somewhere other than its parent's. */
  cwd?: string;
  /** Left out or null: its parent's. */
  model?: ModelChoice | null;
  /** Left out or null: everything its parent may give. */
  tools?: string[] | null;
  /** The models it may go on with when its own runs out, in its agent file's words. Left out: the person's list. */
  models?: string[];
  /** The agent type it was started as, for ListAgents and for a person reading the list. */
  type?: string;
  /** The short description the caller wrote, shown in a list. */
  description?: string;
  /** When this host first saw it, in epoch milliseconds. */
  startedAt?: number;
  /** The only tools it may call (a chat fork's); left out: all it is offered. */
  allow?: string[];
  /** A chat fork in no list of agents (chat-fork.ts): its row only holds what it may do. */
  quiet?: true;
  /** Its own copy of the repo (`isolation: "worktree"`); left out: it works in its parent's folder. */
  worktree?: HelperWorktree;
  /** The other folder its call named (`cwd`); left out: it works in its parent's folder. */
  folder?: string;
  /** The scheduled job that started it: it starts at its time, also past the cap. Woken later it waits like any other, as in the CLI. */
  scheduled?: string;
  /** Another agent may have the place it left when its last run ended: its next run asks for one again. */
  leftPlace?: true;
  /** The life it is in, by the message that began it: the reports it is asked for (run-report.ts) stop with it. */
  life?: number;
  /** When it last sent its owner a message, in epoch milliseconds. */
  reportedAt?: number;
  /** Its turn limit; left out: none. */
  turnLimit?: TurnLimit;
  /** Its file is the person's to allow (own-instructions.ts): its instructions replace the session's, or it runs without
   *  their steering rules. A fork's request starts with its parent's, so it leaves out the same. */
  ownInstructions?: true;
  /** What its file says about extensions and tools; left out: it has everything its parent may give. */
  parts?: HelperParts;
  /** Its request lists no skills: its file switched them off, or names the ones it was given in full. */
  noSkills?: boolean;
};

/** A helper's own copy of the repo, as its row keeps it. */
export type HelperWorktree = Pick<WorktreeInfo, keyof WorktreeInfo> & {
  /** The folder it was copied from: where its parent works. */
  from: string;
  /** Whether the copy is there for a run; a settled run's is removed, and made again for the next message. */
  open: boolean;
  /** The branch its earlier runs left their changes on. */
  kept?: string;
  /** What the settled run's answer ended with, for a second message the same run answered. */
  note?: string;
};

/** The helpers of a store, by conversation id. */
export type HelperRows = Readonly<Record<string, HelperRow>>;

export const RowsDoc = defineDoc<{ rows: Record<string, HelperRow> }>({
  kind: "pc.subagent-rows",
  version: 1,
  scope: "session",
  initial: () => ({ rows: {} }),
  checkpointWhen: () => true,
});

/** The tools this host gives an agent at all: not those kept to a person's own chat. */
const offeredHere = (installed: RegistrySnapshot): ReadonlySet<string> =>
  new Set(allowedTools(null, installed, { name: "codemode" }).tools.map(({ name }) => name));

/**
 * What `conversation` runs with of `installed`, by its row: undefined while it has none yet, null when nothing is taken away.
 * The host asks at each change of its settings or parts, so one that comes later (an MCP server's) is judged too.
 */
export async function helperPartsNow(tx: Tx, conversation: ConversationId, installed: RegistrySnapshot) {
  const row = (await tx.doc(RowsDoc)).rows[String(conversation)];
  if (row === undefined) return undefined;
  return row.parts === undefined ? null : partsOf(JSON.parse(JSON.stringify(row.parts)), installed, offeredHere(installed));
}

/** How far below a person's conversation conversation is: 0 for a top-level one, 1 for its helper, and so on. */
export function depthOf(rows: HelperRows, conversation: ConversationId | string): number {
  let depth = 0;
  for (let at = rows[String(conversation)]?.parent; at !== undefined; at = rows[at]?.parent) depth++;
  return depth;
}

/**
 * What decides a conversation's own `Agent` calls: undefined for the main chat, which is not a helper and names every
 * type. A helper answers with its own agent file; a fork is its caller (#366 in the CLI), so it answers with the file
 * of the caller it copies. A helper whose own type this engine never wrote into its row — one started before rows
 * carried it — keeps every type too, so a chat that was already running is never left unable to delegate.
 * `withheld`: files of its folder are left out for want of the person's yes. The missing file may then be one that let
 * it start nobody, so it starts nobody.
 */
export function ownNestingIn(
  rows: HelperRows,
  conversation: ConversationId | string,
  registry: Map<string, AgentConfig>,
  inheritedMaxDepth: number,
  withheld = false,
): Nesting | undefined {
  const row = rows[String(conversation)];
  if (row === undefined) return undefined;
  const depth = depthOf(rows, conversation);
  // The file that speaks for this conversation: its own, or for a fork each caller's up the chain.
  let at: HelperRow | undefined = row;
  while (at !== undefined && at.type !== undefined && isForkType(at.type)) at = rows[at.parent];
  const file = at?.type === undefined ? undefined : getAgentConfigIn(registry, at.type);
  // THE CAP RUNS DOWN THE CHAIN, as the CLI passes it down (agent-runner.ts: the child's inherited cap is the parent's
  // effective one). Every helper above may only tighten it for the ones below, so a file's own `max_subagent_depth`
  // holds for everything under it and not just for its own calls: the chain is read from the top-level helper down.
  const chain: HelperRow[] = [];
  for (let one: HelperRow | undefined = row; one !== undefined; one = rows[one.parent]) chain.unshift(one);
  let cap = inheritedMaxDepth;
  for (const one of chain)
    cap = nestedMaxDepth(cap, one.type === undefined ? undefined : getAgentConfigIn(registry, one.type)?.maxSubagentDepth);
  const missing = (one: HelperRow) => one.type !== undefined && !isForkType(one.type) && getAgentConfigIn(registry, one.type) === undefined;
  return {
    depth,
    maxSubagentDepth: cap,
    // No file speaks for it — its row has no type, or the type is gone from the person's files: every type, as the
    // main chat has, so a running chat is never left unable to delegate.
    ...(withheld && chain.some(missing)
      ? {}
      : file === undefined
        ? { allowedSubagents: "all" as const }
        : file.allowedSubagents === undefined
          ? {}
          : { allowedSubagents: file.allowedSubagents }),
    ...(isForkType(row.type ?? "") ? { fork: true } : {}),
  };
}

/** The helpers conversation started, oldest first; archived ones only when asked. */
export function helpersOf(
  rows: HelperRows,
  conversation: ConversationId | string,
  options: { archived?: boolean } = {},
): (HelperRow & { conversation: string })[] {
  return Object.entries(rows)
    .filter(([, row]) => row.parent === String(conversation) && (options.archived === true || row.archived !== true))
    .map(([id, row]) => ({ ...row, conversation: id }));
}

/** Every helper under conversation, at any depth, the ones it started first. */
export function descendantsOf(rows: HelperRows, conversation: string): string[] {
  const found: string[] = [];
  const walk = (from: string) => {
    for (const [id, row] of Object.entries(rows)) {
      if (row.parent !== from || found.includes(id)) continue;
      found.push(id);
      walk(id);
    }
  };
  walk(conversation);
  return found;
}

/** What a tool call's api and a task phase's runtime have in common. */
type Api = {
  readonly conversationId: ConversationId;
  readonly registry: RegistrySnapshot;
  commit(change: (tx: Tx) => unknown, context: Context): Promise<unknown>;
  snapshot(token: unknown, ...rest: unknown[]): Promise<unknown>;
  /** The models this worker can run now. */
  readonly models: { getModel(provider: string, model: string): unknown };
  /** The job whose run this is (`scheduledCall`); a model's call has none. */
  readonly scheduled?: string;
};
/** Chord's `ContextKey`: an identity and a type marker, nothing more. */
type Key<T> = { readonly token: symbol; readonly valueType?: (value: T) => T };
const ApiKey: Key<Api> = { token: Symbol("pc.subagent-api") };
/** The context as the host gave it: the engine's own carries a stand-in for the session's worker, which can get nothing. */
const HostContextKey: Key<Context> = { token: Symbol("pc.subagent-host-context") };
const hostContext = (context: Context): Context => context.value(HostContextKey) ?? context;

/** Chord's `withContextValue`, for a plugin that may not import Chord: the same four members, the same delegation. */
function withContextValue<T>(key: Key<T>, value: T, parent: Context): Context {
  return {
    abortSignal: parent.abortSignal,
    telemetry: parent.telemetry,
    value: <U>(asked: Key<U>): U | undefined =>
      asked.token === key.token ? (value as unknown as U) : parent.value(asked as never),
    toString: () => parent.toString(),
  };
}

/** The rows as the store has them now (none yet: empty). */
export async function readRows(api: Pick<Api, "snapshot">, context: Context): Promise<HelperRows> {
  return structuredClone(((await api.snapshot(RowsDoc, context)) as { rows?: HelperRows } | undefined)?.rows ?? {});
}

/** A value the engine watches (the engine's RegistryValue and NativeWatchable). */
export class Cell<T> {
  readonly #subs = new Set<(value: T) => void>();
  constructor(public value: T) {}
  set(value: T): void {
    this.value = value;
    for (const sub of this.#subs) sub(value);
  }
  async watch(context: Context) {
    const first = this.value;
    let sub: ((value: T) => void) | undefined;
    const closed = new Promise<{ kind: "aborted" }>((resolve) => {
      const signal = context.abortSignal;
      if (signal?.aborted === true) resolve({ kind: "aborted" });
      else signal?.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
    });
    return {
      value: first,
      closed,
      start: (tell: (call: { kind: "value"; value: T }) => void) => {
        sub = (value) => void tell({ kind: "value", value });
        this.#subs.add(sub);
        if (this.value !== first) sub(this.value);
      },
      stop: async () => {
        if (sub !== undefined) this.#subs.delete(sub);
      },
    };
  }
}

/** A stored task, as far as the cap reads it: its id, what it was made with, and where it is. */
type StoredTask = {
  readonly id: unknown;
  readonly input: unknown;
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
};

/** How long a new helper's first message waits for its row: past it, the process died between the two commits. */
const ROW_WAIT_MS = 60_000;
/** How often a report held for a helper's own helpers looks again. */
const HELD_POLL_MS = 500;
/** How many of those looks one takes while the helper only waits for a timer: at the timer's own time it looks at once. */
const WAKE_LOOKS = 4;
/** How late at most a report that was sent while a question of the helper is open looks again. */
const TOLD_POLL_MAX_MS = 30_000;
/** How often in a row the host may fail to say which questions are open before a report goes without knowing. */
const ASKS_TRIES = 20;
/** A timer or a heartbeat as pi-heartbeat's plugin stores it. Whoever has one armed isn't done: it will be woken. */
const WAKES = ["pc.timers.timer", "pc.timers.heartbeat"] as const;
/** pi-durable's task of a request to the model: a conversation in a run has one, also while its tools work. */
const REQUEST = "pi.generation";
/** When the first of a conversation's timers wakes it, and all their tasks. */
type Wake = { readonly at: number; readonly tasks: readonly unknown[] };

/**
 * Who has a timer or a heartbeat armed, and when the next one wakes it. Read as stored tasks: they are there after a
 * restart before anything else is. One that fires starts its helper's run in the commit that ends it, so no look falls
 * in between.
 */
async function wakesIn(tx: Tx): Promise<Map<string, Wake>> {
  const wakes = new Map<string, Wake>();
  for (const kind of WAKES)
    for (const status of ["running", "sleeping", "waiting", "pending"] as const) {
      let cursor: Parameters<Tx["scanTasks"]>[2];
      do {
        const page = await tx.scanTasks({ kind, status }, 100, cursor);
        for (const { id, conversationId, state } of page.items) {
          const at = (state as { until?: number }).until ?? 0;
          const known = wakes.get(String(conversationId));
          wakes.set(String(conversationId), { at: Math.min(known?.at ?? at, at), tasks: [...(known?.tasks ?? []), id] });
        }
        cursor = page.next;
      } while (cursor !== undefined);
    }
  return wakes;
}

/** The conversations only a timer or a heartbeat will wake: what a host says of them before the engine calls `waits`. */
export async function onTimers(durable: Pick<Durable, "commit">, context: Context): Promise<string[]> {
  let wakes = new Map<string, Wake>();
  await durable.commit(async (tx) => {
    wakes = await wakesIn(tx);
  }, context);
  return [...wakes.keys()];
}

/** Kept by pi-fallback-provider's durable half: whether a helper whose run failed may still go on with the next model
 * of its list (then the failure is no end yet), and a stop for one that waits for its next try. */
type GoesOn = { asks(conversation: string): boolean; stop(conversation: string): void };
const goesOn = (): GoesOn | undefined => (globalThis as Record<symbol, unknown>)[Symbol.for("pi.goes-on")] as GoesOn | undefined;
/** How much of a provider's own words the log has: they can be a whole page. */
const MAX_WHY = 200;
/** How often a queued first message looks for a place. */
const GATE_POLL_MS = 500;

type Run = { kind: "busy" | "idle" | "failed" | "stopped" };
/** The engine as one conversation sees it. */
type Scope = { publish(): void; agent: SessionAgent; tools: Map<string, ToolRegistration<any, any, any>>; phases: Record<string, Phase> };
type Phase = (task: any, runtime: any, context: Context) => Promise<void>;

/** One helper about to receive its first message: who started it, its name and its task. */
export type HelperStarted = {
  parent: string;
  conversation: string;
  name: string;
  task: string;
  model?: ModelChoice | null;
};

/** The session's own agent thing, as a host that keeps chats (Pi Roam) hands it over. */
export type SessionAgent = {
  /** The ticks the session's agents hold on it; Roam's own `withTicks` reads this before any call. */
  readonly granted?: ReadonlySet<string>;
  addAgent(row: HelperRow & { conversation: string; location?: object }, context: Context): Promise<unknown>;
  archiveAgent(change: { conversation: string; archived: boolean }, context: Context): Promise<unknown>;
  setModel(change: { conversation: string; model: ModelChoice | null }, context: Context): Promise<unknown>;
  setTools(change: { conversation: string; tools: string[] | null }, context: Context): Promise<unknown>;
  readonly subagents: unknown;
  readonly archivedSubagents: unknown;
};

/** A watchable value, as the host's registries are. */
export type Watchable<T = unknown> = { readonly value: T; watch(context: Context): Promise<any> };

/**
 * What a session-shaped host adds over bb: its real agent thing (so a helper is a chat the person's page draws), and
 * the three values the engine reads. Left out, the engine is self-contained: RowsDoc holds everything.
 */
export type RoamSession = {
  agent: SessionAgent;
  settings: Watchable;
  harness: Watchable;
  given: Watchable;
};

/** What the engine uses of the harness that runs it. */
type Durable = Pick<Api, "commit"> & { abortTask(id: unknown, context: Context): Promise<unknown> };

/** The person's files for one call: the host that reads them, the folder they apply in, and what a helper is told of it. */
export type PersonNow = {
  host: Host;
  cwd: string;
  /** Left out: the machine wasn't reached, and the files are this process's own. */
  env?: EnvInfo;
  /** The machine the files are on, as the host names it. */
  machine?: string;
  /** Settings of another folder than `cwd`'s. */
  settings?: ReturnType<typeof loadSettings>;
  /** The person's trust list, where the user the agents' tools run as may not open it. */
  trustFiles?: () => Promise<TrustFiles>;
  /** Files of the folder's own are left out: the person hasn't said yes to it. */
  withheld?: boolean;
};

/** The machine a chat works on, as the host names it, and the real path of the folder there. */
export type FolderQuestion = { machine: string; folder: string };

/** The rules' inputs: the person's agent files and settings, and the folder whose project files they include. */
export type RulesOptions = {
  /** The shared Host: agent folder, frontmatter reader, trust and warnings. */
  host: Host;
  /** The folder whose .pi/agents and .pi/subagents.json apply. Default "/" (no project files). */
  cwd?: string | (() => string | undefined);
  /**
   * The person's own files for THIS call, when this host cannot read them itself.
   *
   * Pi Roam's server leaves the agent's user, so the worker cannot open `~/.pi/agent/agents` with `node:fs`: the
   * agent files, `subagents.json`, the folder and its trust are the PERSON's, on the machine the conversation works
   * at, and are read through that machine's environment (`person-files.ts`). Answers the host and folder to use for
   * this call, or a refusal: a read that failed is a sentence the model reads, never "no custom agent types".
   */
  person?: (api: Api, context: Context) => Promise<PersonNow | { refusal: string }>;
  /**
   * How this host asks before an agent file is the person's to allow: a path and the fingerprint of what is at it, so a
   * whole folder can be put to them the same way later. Left out: such a type is refused.
   */
  ownInstructions?: {
    /** Whether the person said yes to exactly this path and fingerprint, for exactly these reasons; or the host's own words for a no. */
    allowed(asked: OwnQuestion, context: Context): Promise<boolean | { refusal: string }>;
    /** Takes what tells, before a call runs, which file it needs a yes for. */
    offer(look: (conversation: string, args: any, context: Context) => Promise<OwnQuestion | undefined>): void;
  };
  /**
   * How this host asks the person about a folder they haven't answered for, where it brings their list (`trustFiles`).
   * It takes what tells, before a call of `Agent` or `SendMessage` runs, which folder that is. Their yes counts once it
   * is in the list the host brings. Left out: such a call is refused.
   */
  folders?: {
    offer(look: (conversation: string, tool: string, args: any, context: Context) => Promise<FolderQuestion | undefined>): void;
  };
  /**
   * The machine a conversation works on: its files and its commands, as the user the agent's own tools run as. It makes
   * a helper's own copy of the repo; left out, `isolation: "worktree"` is refused in plain words.
   */
  machine?: (conversation: string, context: Context) => Promise<PersonEnv | undefined>;
  /** How this host names a model's provider, and the person's defaults. */
  models?: HostModels;
  /** The host's clock, for the rows' start times (tests use a fake one). */
  now?: () => number;
};

/** A host with no folder at all: the built-in defaults only, and no trusted folder. */
function fallbackHost(): Host {
  return {
    agentDir: () => "/nonexistent/.pi/agent",
    files: {
      read: () => null,
      list: () => [],
      exists: () => false,
      isDirectory: () => false,
      real: (path: string) => path,
    },
    parseFrontmatter: () => ({ frontmatter: {}, body: "" }),
    builtinToolNames: [],
    enabledModels: () => undefined,
    trust: {
      override: () => undefined,
      decision: () => null,
      needsDecision: () => true,
      trustedByDefault: () => false,
      howToTrust: "no folder is trusted on this host",
    },
    warn: () => {},
  };
}

export function createRoamEngine(
  options: {
    rowWaitMs?: number;
    heldPollMs?: number;
    gatePollMs?: number;
    /** Roam's engine over the session's real chats. Left out, this store's own rows hold everything. */
    session?: RoamSession;
    /** The harness itself, for a host without a `session`: a hook has no other way to write, nor a tool to end a task. */
    durable?: () => Durable | undefined;
    /** The person's agent files and settings, for Agent's types and the cap. Left out: the built-in defaults. */
    rules?: RulesOptions;
    /** Called when a helper's first message is about to be delivered. A second call after a crash must be harmless. */
    helperStarted?: (helper: HelperStarted, runtime: any, context: Context) => Promise<void> | void;
    /** Called when a helper's own chat doesn't say why it rests: only a timer will wake it, or its run waits for a place.
     *  Undefined: neither any more. After a restart a host asks `onTimers` first. */
    waits?: (helper: string, on: "timer" | "place" | undefined) => void;
    /** Given once: what the host calls in the commit of a person's Stop, so that those below the stopped agent stop too. */
    stops?: (hook: (tx: Tx, conversation: unknown) => Promise<void>) => void;
    /** Whether a conversation goes on with a list of models that `model` isn't on. Left out: none has a list. */
    offList?: (conversation: string, model: { provider: string; modelId: string }, context: Context) => Promise<boolean>;
    /** The questions a helper asked a person and whose answer hasn't reached its chat yet, and how they are taken back.
     *  The answer wakes the helper by itself. Left out: no question outlives a run. */
    asks?: {
      open(helper: string, context: Context): Promise<readonly string[]>;
      takeBack(helper: string, context: Context): Promise<void>;
    };
  } = {},
): Extension {
  const rowWaitMs = options.rowWaitMs ?? ROW_WAIT_MS;
  const heldPollMs = options.heldPollMs ?? HELD_POLL_MS;
  const gatePollMs = options.gatePollMs ?? GATE_POLL_MS;
  const toldPollMs = heldPollMs * WAKE_LOOKS;
  const now = options.rules?.now ?? (() => Date.now());
  /** The person's files as the call being served resolved them (`rules.person`): the host and folder the rules read. */
  let personNow: PersonNow | undefined;
  const cwdOf = () =>
    typeof options.rules?.cwd === "function" ? (options.rules.cwd() ?? "/") : (options.rules?.cwd ?? "/");
  let rows: Record<string, HelperRow> = {};
  /** Whether the stored rows are in `rows`: before the first call after a restart nobody knows who is a helper. */
  let rowsRead = false;
  let loading: Promise<void> | undefined;
  const scopes = new Map<string, Scope>();
  const runs = new Map<string, Run>();

  /** context for the engine's code: its host and the api of this call, with the rows loaded. */
  const enter = async (api: Api, context: Context): Promise<Context> => {
    loading ??= readRows(api, context).then((stored) => {
      rows = { ...stored, ...rows };
      rowsRead = true;
      for (const made of scopes.values()) made.publish();
    });
    try {
      await loading;
    } catch (error) {
      loading = undefined;
      throw error;
    }
    const root = (run: (context: Context) => unknown, inner: Context) => run(inner);
    return withContextValue(HostContextKey, hostContext(context), withContextValue(ApiKey, api, withChordHost({ root }, context)));
  };


  const apiOf = (context: Context): Api => {
    const api = context.value(ApiKey);
    if (api === undefined) throw new Error("roam-engine: called outside a tool or a task");
    return api;
  };

  /**
   * Roam's harness, when this host has one: the only way to abort a task another conversation owns. A queued spawn's
   * carrier is such a task (it is owned by the helper's anchor, not by the conversation that spawned it), so stopping
   * a queued agent asks the harness. A host without one still stops it: the row's mark is what the carrier reads.
   */
  const durableOf = (): Durable | undefined =>
    (options.session?.harness.value as { durable?: Durable } | undefined)?.durable ?? options.durable?.();

  /** Writes a helper's row and its agent in one commit, then tells the parent's scope and the helper's. */
  const change = async (
    conversation: string,
    patch: Partial<HelperRow>,
    agent: Parameters<typeof configure>[2] | undefined,
    context: Context,
  ) => {
    let written: HelperRow | undefined;
    // A hook's api only reads: its write goes through the harness.
    const api = apiOf(context) as Partial<Api>;
    const store = api.commit === undefined ? durableOf() : (api as Api);
    if (store === undefined) throw new Error("roam-engine: this host gives a hook no way to write");
    await store.commit(async (tx) => {
      const doc = await tx.doc(RowsDoc);
      const row = JSON.parse(JSON.stringify({ ...doc.rows[conversation], ...patch })) as HelperRow;
      doc.rows[conversation] = row;
      if (agent !== undefined) await configure(tx, idOf(conversation), agent);
      written = structuredClone(row);
    }, context);
    rows = { ...rows, [conversation]: written! };
    for (const made of scopes.values()) made.publish();
  };

  /** The rules as they are now: the person's settings, agent files and the cap. */
  const rulesNow = (): PersonRules =>
    personRules(personNow?.host ?? options.rules?.host ?? fallbackHost(), personNow?.cwd ?? cwdOf(), personNow?.settings);

  /** What a call starts. WHAT A HELPER MAY START IS ITS OWN FILE'S WORD, not the type it names (src/shared/nesting.ts). */
  const planOf = (me: string, args: any, rules: PersonRules, withheld: boolean | undefined): HelperPlan | { refusal: string } => {
    const plan = (call: object) => helperPlan(rules, call, options.rules?.models, options.rules?.ownInstructions !== undefined);
    const own = ownNestingIn(rows, me, rules.registry, rules.settings.maxSubagentDepth, withheld);
    // The CLI's main Agent tool has no depth rule: 0/1 leaves a helper no room to nest, not the chat none.
    if (own === undefined) return plan(args);
    const requested = typeof args.subagent_type === "string" ? args.subagent_type : "";
    // nestedTypes' fork sentence is the tool's first check; its file sentence is asked here.
    const spawnable = nestedTypes({ ...own, fork: false }, requested);
    if ("refusal" in spawnable) return spawnable;
    const refusal = removedParamError(args) ?? depthRefusal(own);
    if (refusal !== undefined) return { refusal };
    const nested = resolveNestedTypeIn(rules.registry, requested, spawnable.allowed);
    // Resolved once: the plan may not fall back to a type the caller's file does not allow.
    return "refusal" in nested ? nested : plan({ ...args, subagent_type: nested.type });
  };
  const said = (text: unknown) => typeof text === "string" && text.trim() !== "";
  // Asked before the call runs, so a call that can't start anything asks nobody.
  options.rules?.ownInstructions?.offer(async (conversation, args, context) => {
    const durable = durableOf();
    if (durable === undefined || !said(args.prompt) || !said(args.description)) return undefined;
    const inside = await enter(durable as unknown as Api, context);
    const person = await personOf(conversation, inside);
    if (person === undefined || "refusal" in person || person.env === undefined) return undefined;
    const rules = personRules(person.host, person.cwd, person.settings);
    const plan = planOf(conversation, args, rules, person.withheld);
    if ("refusal" in plan) return undefined;
    const own = ownInstructions(plan.type, plan.config, rules.host);
    // A file that cannot be read is no question to raise: the call is refused in its own words when it reaches the check.
    return own === undefined || "refusal" in own ? undefined : own;
  });

  /** What a call's `cwd` may not be combined with. */
  const cwdCall = (args: any, { type, config }: HelperPlan, settings: PersonRules["settings"], baseCwd: string) => ({
    baseCwd,
    // THE CLI'S RULE: the agent file's own word wins over the call's, and the person may have switched it off.
    isolation: resolveAgentInvocationConfig(config, args, { worktreeAllowed: settings.worktreeIsolation }).isolation,
    fileIsolation: config.isolation,
    type,
    fork: config.name === "fork",
    worktreeIsolation: settings.worktreeIsolation !== false,
  });
  const asksFolders = options.rules?.folders !== undefined;
  options.rules?.folders?.offer(async (conversation, tool, args, context) => {
    const durable = durableOf();
    if (durable === undefined) return undefined;
    const inside = await enter(durable as unknown as Api, context);
    /** The question about `cwd` on the machine of `chat`, whose person is `person`. */
    const about = async (chat: string, person: PersonNow, cwd: unknown, call?: ReturnType<typeof cwdCall>) => {
      const env = await machineOf(chat, inside);
      if (env === undefined || person.env === undefined || person.trustFiles === undefined) return undefined;
      const folder = await folderToAsk({ env, agentDir: person.host.agentDir(), trustFiles: person.trustFiles }, cwd, call, inside);
      return folder === undefined ? undefined : { machine: String((env as unknown as { id: unknown }).id), folder };
    };
    if (tool === SUBAGENT_TOOL_NAMES.AGENT) {
      if (args.cwd == null || !said(args.prompt) || !said(args.description)) return undefined;
      const person = await personOf(conversation, inside);
      if (person === undefined || "refusal" in person) return undefined;
      const rules = personRules(person.host, person.cwd, person.settings);
      const plan = planOf(conversation, args, rules, person.withheld);
      return "refusal" in plan ? undefined : await about(conversation, person, args.cwd, cwdCall(args, plan, rules.settings, person.cwd));
    }
    if (tool !== SUBAGENT_TOOL_NAMES.SEND_MESSAGE || !said(args.message)) return undefined;
    // Only a settled agent is checked again, and only the one that started it may wake it.
    const to = resolveAddress(String(args.to ?? ""), conversation, rows[conversation]?.parent, await recordsOf(durable as unknown as Api, conversation, inside));
    if (to.kind !== "agent" || to.record.parent !== conversation || to.record.run === "running" || to.record.run === "queued") return undefined;
    const helper = to.record.conversation;
    const there = [helper, ...above(rows, helper)].find((id) => rows[id]?.folder !== undefined);
    if (there === undefined || rows[helper]?.stopped === true) return undefined;
    const place = (await locationOf(idOf(there), inside)) as { folder?: string } | undefined;
    const person = await options.rules?.person?.({ conversationId: idOf(there) } as Api, inside);
    if (place?.folder === undefined || person === undefined || "refusal" in person) return undefined;
    return await about(there, person, place.folder);
  });

  const toolsFor = (allowed: string[] | null | undefined, context: Context) => {
    const { registry } = apiOf(context);
    const codemode = registry.tools().find(({ tool }) => tool.name === "codemode")?.extension;
    return { tools: allowedTools(allowed ?? null, registry, codemode ?? { name: "" }).tools };
  };

  /** The model of parent as it is now: what a helper that gives up its own goes back to. */
  const inherited = async (parent: string, context: Context): Promise<Parameters<typeof configure>[2]> => {
    const stored = (await apiOf(context).snapshot(AgentDoc, idOf(parent), context)) as
      | { model?: unknown; thinkingLevel?: unknown }
      | undefined;
    return { model: stored?.model ?? null, thinkingLevel: stored?.thinkingLevel ?? null } as Parameters<typeof configure>[2];
  };

  /**
   * What a type's file adds to the helper being started (instructions, turns), by who starts it and its name. The
   * spawn below writes it on the helper's conversation before its first message goes out: written after the spawn, it
   * reached the second request only. An entry stays until the Agent tool has its answer; the helper's carrier waits for
   * that, so a spawn the tool refuses is never reported a second time as a failed helper.
   */
  const firsts = new Map<
    string,
    { type: string; agent: Parameters<typeof configure>[2]; models?: string[]; worktree?: HelperWorktree; folder?: string; location?: object; scheduled?: string; turnLimit?: TurnLimit; ownInstructions?: true; parts?: HelperParts; noSkills?: boolean }
  >();
  const firstKey = (parent: string, name: string) => parent + "\n" + name.toLowerCase();

  /** The machine a conversation works on, or nothing when it can't be reached now. */
  const machineOf = async (conversation: string, context: Context): Promise<PersonEnv | undefined> => {
    try {
      return await options.rules?.machine?.(conversation, context);
    } catch {
      return undefined;
    }
  };
  /** Where a conversation works. Pi Roam keeps it in its session, by machine and folder; another host, on the conversation. */
  const locationOf = async (conversation: unknown, context: Context): Promise<object | undefined> =>
    (options.session?.harness.value as { location(of: unknown, context: Context): Promise<object | undefined> } | undefined)?.location(conversation, context);
  /** The other folder a helper works in: its own, or that of the agent above it that was started there. */
  const folderOf = (helper: string): string | undefined =>
    [helper, ...above(rows, helper)].map((id) => rows[id]?.folder).find((folder) => folder !== undefined);
  /** The person's files for one chat. An agent in another folder has the settings of the chat it all began in, as in the CLI. */
  const personOf = async (chat: string, context: Context): Promise<PersonNow | { refusal: string } | undefined> => {
    const read = options.rules?.person;
    if (read === undefined) return undefined;
    const person = await read({ conversationId: idOf(chat) } as Api, context);
    if ("refusal" in person || folderOf(chat) === undefined) return person;
    const first = await read({ conversationId: idOf(above(rows, chat).at(-1)!) } as Api, context);
    return "refusal" in first ? first : { ...person, settings: loadSettings(first.host, first.cwd) };
  };
  /** The helpers whose other folder was checked in the run they are in. */
  const checkedFolders = new Set<string>();
  /** Why a helper may not go on in its other folder: the person may have taken its trust back since it was started. */
  const folderRefused = async (helper: string, context: Context): Promise<string | undefined> => {
    // The agent that was started there says where that is: its own place, kept with the machine and the real path.
    const there = [helper, ...above(rows, helper)].find((id) => rows[id]?.folder !== undefined);
    if (there === undefined) return undefined;
    try {
      const place = (await locationOf(idOf(there), context)) as { folder?: string } | undefined;
      const machine = await machineOf(there, context);
      const person = await options.rules?.person?.({ conversationId: idOf(there) } as Api, context);
      if (place?.folder === undefined || machine === undefined || person === undefined || "refusal" in person || person.env === undefined)
        return "the machine it works on can't be reached";
      const refusal = await folderRefusal({ env: machine, agentDir: person.host.agentDir(), trustFiles: person.trustFiles, asks: asksFolders }, place.folder, context);
      if (refusal !== undefined) return refusal;
      const moved = JSON.stringify(await locationOf(idOf(there), context)) !== JSON.stringify(place);
      return moved ? "it was moved while its folder was checked" : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  /** The helpers whose copy this process has seen: a copy in a temporary folder may not outlive a restart. */
  const seenCopies = new Set<string>();
  /** One thing at a time per helper's copy: a message that comes while it is cleaned up waits, then has it made again. */
  const copyTurns = new Map<string, Promise<unknown>>();
  const inCopyTurn = <T>(helper: string, work: () => Promise<T>): Promise<T> => {
    const mine = (copyTurns.get(helper) ?? Promise.resolve()).then(work, work);
    copyTurns.set(helper, mine.catch(() => undefined));
    return mine;
  };

  /**
   * Has a helper's copy there before it works, as the CLI does before a resumed run: checked when it is there, made
   * again on the branch its earlier runs left, else at its base. `refusal`: why it can't be (never a run in the shared
   * folder instead); `lost`: a copy that was in use is a new one now.
   */
  const openCopy = (helper: string, context: Context): Promise<{ refusal?: string; lost?: string }> =>
    inCopyTurn(helper, async () => {
      const row = rows[helper];
      if (row?.worktree === undefined || (row.worktree.open && seenCopies.has(helper))) return {};
      const machine = await machineOf(row.parent, context);
      if (machine === undefined) return { refusal: "the machine it works on can't be reached" };
      const { open, note: _note, ...copy } = row.worktree;
      let there: boolean;
      try {
        there = await existsOn(machine, copy.path, context);
        const left = copy.kept ?? (await branchLeftBy(copy, machine, context));
        if (left !== undefined) copy.kept = left;
      } catch (error) {
        return { refusal: error instanceof Error ? error.message : String(error) };
      }
      const refusal = await runOn(
        there ? validateWorktreeSteps(copy, copy.commonDir) : recreateWorktreeSteps(copy, copy.commonDir, copy.kept),
        machine,
        context,
      );
      if (refusal !== undefined) return { refusal };
      await change(helper, { worktree: { ...copy, open: true } }, undefined, context);
      seenCopies.add(helper);
      if (there || !open) return {};
      const source = copy.kept === undefined ? "the base commit" : "branch `" + copy.kept + "`";
      return {
        lost:
          "Your worktree was recreated at " + copy.path + " from " + source +
          "; uncommitted changes made before the interruption are not in it. Check state, then go on.",
      };
    });

  /**
   * Cleans up a helper's copy once its run has settled: its changes go to a branch, and what the answer says of it is
   * returned ("": nothing to say). A copy whose changes can't be saved stays.
   */
  const closeCopy = (helper: string, context: Context): Promise<string> =>
    inCopyTurn(helper, async () => {
      const row = rows[helper];
      if (row?.worktree === undefined) return "";
      if (!row.worktree.open) return row.worktree.note ?? "";
      const { open: _open, note: _note, kept, ...copy } = row.worktree;
      let cleaned: WorktreeCleanupResult;
      try {
        const machine = await machineOf(row.parent, context);
        if (machine === undefined) throw new Error("the machine it works on can't be reached");
        const left = kept ?? (await branchLeftBy(copy, machine, context));
        cleaned = await runOn(
          cleanupWorktreeSteps(copy.commonDir, copy, row.description ?? row.name, { keepOnFailure: true }),
          machine,
          context,
        );
        if (kept === undefined && cleaned.branch === undefined && left !== undefined) cleaned = { hasChanges: true, branch: left };
      } catch (error) {
        // The copy stays open: the end of its next run cleans it up.
        cleaned = { hasChanges: true, path: copy.path, failure: error instanceof Error ? error.message : String(error) };
      }
      const note = worktreeNote(cleaned, kept);
      await change(
        helper,
        { worktree: { ...copy, kept: cleaned.branch ?? kept, open: cleaned.failure !== undefined, note } },
        undefined,
        context,
      );
      return note;
    });

  /** The engine over shown's helpers; main is who it reports to and calls "main". */
  const makeScope = (main: string, shown: () => [string, HelperRow][]): Scope => {
    const session = options.session;
    const settings = session === undefined ? new Cell<unknown>(undefined) : session.settings;
    const publish = () => {
      if (session !== undefined) return;
      (settings as Cell<unknown>).set({
        known: true,
        ended: false,
        main,
        model: null,
        location: null,
        conversations: new Map(shown()),
      });
    };
    publish();
    const listed = (archived: boolean) =>
      new Cell({
        rows: shown()
          .filter(([, row]) => (row.archived === true) === archived)
          .map(([conversation, { name, model, cwd }]) => ({
            conversation,
            name,
            archived,
            run: runs.get(conversation) ?? { kind: "idle" },
            model: model ?? null,
            location: cwd === undefined ? null : { folder: cwd },
          })),
      });
    const agent: SessionAgent = {
      // What Roam's tool.ts checks before every spawn, archive or model change (`withTicks`): a host that gives the
      // engine its real agent thing has a real grant, and one that does not says what the session's agents may do.
      granted: session?.agent.granted ?? new Set(["spawn", "archive", "configure"]),
      addAgent: async (row, context) => {
        // Before the row is known to the session: from then on its carrier may send the first message by itself.
        const first = firsts.get(firstKey(main, row.name));
        if (first !== undefined)
          await apiOf(context).commit(async (tx) => {
            await configure(tx, idOf(row.conversation), first.agent);
          }, context);
        if (session !== undefined)
          await session.agent.addAgent(first?.location === undefined ? row : { ...row, location: first.location }, context);
        else
          await apiOf(context).commit(async (tx) => {
            await configure(tx, idOf(row.conversation), {
              ...(row.model == null ? {} : modelOf(row.model)),
              // A helper that was given no list gets everything its parent may give: the host's default, not a copy of
              // whatever the registry happened to hold at this call (which would drop the very tools a helper starts
              // its own helpers with).
              ...(row.tools == null || first?.parts !== undefined ? {} : toolsFor(row.tools, context)),
            });
          }, context);
        await change(
          row.conversation,
          {
            parent: main,
            name: row.name,
            model: row.model ?? null,
            tools: row.tools ?? null,
            startedAt: now(),
            // Its first request can fail before the Agent tool has its answer, and what it goes on with is by its type.
            ...(first === undefined ? {} : { type: first.type }),
            ...(first?.models === undefined ? {} : { models: first.models }),
            ...(first?.worktree === undefined ? {} : { worktree: first.worktree }),
            ...(first?.folder === undefined ? {} : { folder: first.folder }),
            ...(first?.scheduled === undefined ? {} : { scheduled: first.scheduled }),
            ...(first?.turnLimit === undefined ? {} : { turnLimit: first.turnLimit }),
            ...(first?.ownInstructions === undefined ? {} : { ownInstructions: first.ownInstructions }),
            ...(first?.parts === undefined ? {} : { parts: first.parts }),
            ...(first?.noSkills === true ? { noSkills: true } : {}),
          },
          undefined,
          context,
        );
      },
      archiveAgent: async (asked, context) => {
        if (session !== undefined) await session.agent.archiveAgent(asked, context);
        await change(asked.conversation, { archived: asked.archived }, undefined, context);
      },
      setModel: async (asked, context) => {
        if (session !== undefined) await session.agent.setModel(asked, context);
        await change(
          asked.conversation,
          { model: asked.model },
          asked.model === null ? await inherited(main, context) : modelOf(asked.model),
          context,
        );
      },
      setTools: async (asked, context) => {
        if (session !== undefined) await session.agent.setTools(asked, context);
        await change(
          asked.conversation,
          { tools: asked.tools },
          asked.tools == null ? ({ tools: null } as never) : toolsFor(asked.tools, context),
          context,
        );
      },
      get subagents() {
        return session !== undefined ? session.agent.subagents : listed(false);
      },
      get archivedSubagents() {
        return session !== undefined ? session.agent.archivedSubagents : listed(true);
      },
    };
    const objects = { here: undefined, agent };
    const harness =
      session !== undefined
        ? session.harness
        : new Cell({
            objects,
            closing: false,
            ready: async () => {},
            location: async () => undefined,
            durable: { abortTask: async () => {} },
          });
    const sources = { settings, harness, given: session?.given ?? new Cell(objects) };
    return {
      publish,
      agent,
      tools: new Map(subagentTools(objects, sources, Carrier).map((tool) => [tool.name, tool])),
      phases: carrier(sources).definition.phases as unknown as Record<string, Phase>,
    };
  };
  const scoped = (key: string, make: () => Scope): Scope => {
    let made = scopes.get(key);
    if (made === undefined) {
      made = make();
      scopes.set(key, made);
    }
    return made;
  };
  const childrenOf = (parent: string) => Object.entries(rows).filter(([, row]) => row.parent === parent && row.quiet !== true);
  const scopeOf = (parent: string) => scoped(parent, () => makeScope(parent, () => childrenOf(parent)));
  /** What a helper lists: its own helpers, and its siblings. */
  const viewOf = (me: string, parent: string) =>
    scoped("view:" + me, () => makeScope(parent, () => [...childrenOf(me), ...childrenOf(parent)]));

  /**
   * Whether the answer of helper helper has to wait: it is still in a run, or a message to one of ITS OWN helpers is
   * under way. A message to a sibling doesn't count: two helpers that write to each other would wait for ever. Nor does
   * one that was told already and only stays for a person's answer.
   */
  const busy = async (tx: Tx, helper: ConversationId, self: unknown): Promise<boolean> =>
    (await tx.doc(LiveDoc, helper)).run !== undefined ||
    (await messageUnderWay(tx, (task, to) => task.id !== self && rows[to]?.parent === String(helper) && toldOf(task) === undefined));

  const phaseOf = (task: StoredTask) => (task.state.checkpoint as { phase?: string } | undefined)?.phase;
  const toldOf = (task: StoredTask) => (task.state.checkpoint as { told?: Told } | undefined)?.told;

  /** The helpers that have reported and will again: a question of theirs, or of a helper of theirs, is still open. */
  const toldIn = async (tx: Tx): Promise<Set<string>> => {
    const told = new Set<string>();
    await messageUnderWay(tx, (task, to) => {
      if (toldOf(task) !== undefined) told.add(to);
      return false;
    });
    return told;
  };

  const asksFailed = new Map<string, number>();
  /** Whether a question of helper is open; undefined: the host can't say now, and is asked again. */
  const asksOpen = async (helper: string, context: Context): Promise<boolean | undefined> => {
    if (options.asks === undefined) return false;
    try {
      const open = (await options.asks.open(helper, hostContext(context))).length > 0;
      asksFailed.delete(helper);
      return open;
    } catch {
      const failed = (asksFailed.get(helper) ?? 0) + 1;
      asksFailed.set(helper, failed);
      return failed < ASKS_TRIES ? undefined : false;
    }
  };

  /** The conversations that may be in a run now; their LiveDoc says whether they are. */
  const workingIn = async (tx: Tx): Promise<Set<string>> => {
    const working = new Set<string>();
    for (const status of ["running", "sleeping", "waiting", "pending"] as const) {
      let cursor: Parameters<Tx["scanTasks"]>[2];
      do {
        const page = await tx.scanTasks({ kind: REQUEST, status }, 100, cursor);
        for (const { conversationId } of page.items) working.add(String(conversationId));
        cursor = page.next;
      } while (cursor !== undefined);
    }
    return working;
  };

  /** Whether a message that is still on its way, or waits for its answer, is one `asked` says yes to. */
  const messageUnderWay = async (tx: Tx, asked: (task: StoredTask, to: string) => boolean): Promise<boolean> => {
    for (const status of ["running", "sleeping", "waiting", "pending"] as const) {
      let cursor: Parameters<Tx["scanTasks"]>[2];
      do {
        const page = await tx.scanTasks({ kind: like.name, order: "descending", status } as never, 100, cursor);
        for (const task of page.items as unknown as StoredTask[])
          if (asked(task, String((task.input as { to: ConversationId }).to))) return true;
        cursor = page.next;
      } while (cursor !== undefined);
    }
    return false;
  };

  /** Whether another message is about to reach helper: its run needs the copy that is there. */
  const arriving = (tx: Tx, helper: string, self: unknown): Promise<boolean> =>
    messageUnderWay(
      tx,
      (task, to) =>
        task.id !== self && to === helper && phaseOf(task) !== "settled",
    );

  /** One stored task kind for every scope; each phase runs in the scope of whoever started the helper. */
  const like = carrier({ settings: new Cell(undefined), harness: new Cell(undefined), given: new Cell(undefined) })
    .definition;
  const parentOf = ({ to, from, author }: { to: ConversationId; from?: unknown; author: { conversation: string } }) =>
    rows[String(to)]?.parent ?? (from === undefined ? String(author.conversation) : undefined);

  /**
   * The spawn carriers that still live, by the helper each is for, read as durable tasks: a spawn writes its carrier in
   * the commit that makes the conversation, and a commit's scan sees it, where a document read of another conversation
   * lags behind (2026-12-23). Its phase says where the helper is: "setup" waits for a place, "deliver" has just got one.
   */
  const spawnsUnderWay = async (tx: Tx): Promise<Map<string, StoredTask>> => {
    const spawns = new Map<string, StoredTask>();
    await messageUnderWay(tx, (task, to) => {
      if ((task.input as { first?: boolean }).first === true) spawns.set(to, task);
      return false;
    });
    return spawns;
  };

  /**
   * Whether all `limit` places are taken before `helper` gets one: by those that work, and by those that asked for a
   * place before `asked`. ONE CAP FOR THE SESSION, as in the CLI: over the helpers of a chat and of its branches, at
   * every depth. Another chat is another session, with a store of its own. A new helper asks with its carrier, one that
   * runs again with its run: task ids rise in the order they are made, so everybody waits in one line.
   *
   * A helper between two runs has no place: it ended, or waits for a timer or for its own helpers. Those need the place
   * to get anywhere, so a parent that kept it could wait for ever. Its row says so in the commit that counts without
   * it, so its next run knows, also after a restart, that the place may be somebody else's by now. The end of its run
   * says so too, for a limit that is lowered while nobody counts.
   */
  const placesFull = async (tx: Tx, helper: string, asked: number, limit: number): Promise<boolean> => {
    const spawns = await spawnsUnderWay(tx);
    const working = await workingIn(tx);
    const stored = (await tx.doc(RowsDoc)).rows;
    let taken = 0;
    for (const to of new Set([...spawns.keys(), ...Object.keys(stored)])) {
      // The answer is known: only those at rest are still looked at, which reads nothing.
      if (taken >= limit && (working.has(to) || spawns.has(to))) continue;
      const row = stored[to];
      // A host's own job (chat-fork.ts) takes no place and waits for none.
      if (to === helper || row?.allow !== undefined) continue;
      const spawn = spawns.get(to);
      const phase = spawn === undefined ? undefined : phaseOf(spawn);
      const run = working.has(to) ? (await tx.doc(LiveDoc, idOf(to))).run : undefined;
      if (phase === "setup" || (run !== undefined && row?.leftPlace === true)) {
        if (Number(phase === "setup" ? spawn!.id : run!.taskId) < asked) taken++;
      } else if (run !== undefined || phase === "deliver" || goesOn()?.asks(to) === true) taken++;
      else if (row !== undefined && row.leftPlace !== true) row.leftPlace = true;
    }
    return taken >= limit;
  };

  /**
   * A message that starts a helper, or wakes one that has reported, begins a life of it: from here on it is asked for a
   * report every so often. One to a helper that is still at work belongs to the life it is in.
   */
  const beginLife = async (helper: string, carrierId: number, runtime: Api, context: Context): Promise<void> => {
    let startedAt: number | undefined;
    await runtime.commit(async (tx) => {
      startedAt = undefined;
      const row = (await tx.doc(RowsDoc)).rows[helper];
      if (row === undefined || row.allow !== undefined || row.life === carrierId) return undefined;
      if (await messageUnderWay(tx, (task, to) => Number(task.id) !== carrierId && to === helper && phaseOf(task) === "settled")) return undefined;
      row.life = carrierId;
      // As in the CLI, its time counts from when it got its place, or was woken.
      row.startedAt = startedAt = now();
      await tx.createTask(RunReport as never, { life: carrierId, from: startedAt } as never, {
        ownership: { kind: "conversation" },
        conversationId: idOf(helper),
        background: true,
      });
      return undefined;
    }, context);
    if (startedAt !== undefined) restarted(helper, startedAt);
  };
  /** Its time counts anew, here and on the page. */
  const restarted = (helper: string, startedAt: number): void => {
    if (rows[helper] === undefined) return;
    rows = { ...rows, [helper]: { ...rows[helper], startedAt } };
    options.waits?.(helper, undefined);
  };
  const RunReport = runReportTask({
    now,
    capMs: async (helper, runtime, context) => {
      const person = await enter(runtime as Api, context).then((inside) => personOf(String(helper), inside)).catch(() => undefined);
      const read = person === undefined || "refusal" in person ? undefined : person;
      return maxBackgroundWait(read?.host ?? options.rules?.host ?? fallbackHost(), read?.cwd ?? cwdOf()) * 60_000;
    },
    life: async (tx, helper, life) => {
      const row = (await tx.doc(RowsDoc)).rows[String(helper)];
      if (row?.life !== life || row.stoppedByOwner === true) return "over";
      if (!(await messageUnderWay(tx, (_task, to) => to === String(helper)))) return "over";
      const works = goesOn()?.asks(String(helper)) === true || (await busy(tx, helper, undefined));
      if (works || (await wakesIn(tx)).has(String(helper))) return "on";
      return (await toldIn(tx)).has(String(helper)) ? "told" : "ending";
    },
    reportedAt: async (tx, helper) => (await tx.doc(RowsDoc)).rows[String(helper)]?.reportedAt,
    abortTool: (task, context) => void durableOf()?.abortTask(task, context).catch(() => undefined),
  });
  /** An accepted message to its owner is the report a helper is asked for. */
  const reported = async (helper: string, api: Api, context: Context): Promise<void> => {
    await api.commit(async (tx) => {
      const row = (await tx.doc(RowsDoc)).rows[helper];
      if (row !== undefined) row.reportedAt = now();
      return undefined;
    }, context);
  };

  /** The helpers whose spawn never delivered its first message: their carrier is still at its setup phase. */
  const queuedIn = async (tx: Tx): Promise<Set<string>> =>
    new Set([...(await spawnsUnderWay(tx))].filter(([, spawn]) => phaseOf(spawn) === "setup").map(([to]) => to));

  /** Whether helper's row was marked stopped before it ran: its first message is dropped, not delivered late. */
  const stoppedBefore = async (tx: Tx, helper: string): Promise<boolean> =>
    (await tx.doc(RowsDoc)).rows[helper]?.stopped === true;

  /** A stop is written in a commit of its own, past `change`: what the engine remembers of helper's row follows it. */
  const seeStop = (helper: string, row: HelperRow | undefined): void => {
    if (row?.stoppedByOwner !== true || rows[helper] === undefined || rows[helper].stoppedByOwner === true) return;
    const { stoppedByPerson: _before, ...known } = rows[helper];
    rows = { ...rows, [helper]: { ...known, stoppedByOwner: true, ...(row.stoppedByPerson === true ? { stoppedByPerson: true } : {}) } };
  };
  /** Whether `task`'s message was under way to helper when an agent above helper was stopped. */
  const silenced = (row: HelperRow | undefined, task: unknown): boolean => Number(task) < (row?.stopsBefore ?? 0);
  /** runtime, whose commits end the message without a word once it is `silenced`, and come back to `again` for one stopped before it ran. */
  const unlessStopped = (runtime: any, helper: string, again?: object): any =>
    new Proxy(runtime, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        if (key !== "commit") return value.bind(target);
        return (write: (tx: Tx) => unknown, ...rest: unknown[]) =>
          target.commit(async (tx: Tx) => {
            const row = (await tx.doc(RowsDoc)).rows[helper];
            if (again !== undefined && row?.stopped === true) return { status: "running", checkpoint: again };
            return silenced(row, target.taskId) ? { status: "terminal", outcome: { status: "aborted" } } : write(tx);
          }, ...rest);
      },
    });
  /** Whether a message is of the one who hears what its helper answers. */
  const ownersOwn = ({ from, author, first }: any, parent: string): boolean =>
    first === true || author.kind !== "conversation" || String(from ?? author.conversation) === parent;

  /** Reads what `ids` have under way; `mark` then writes that they were stopped along with one above them. */
  const halting = async (tx: Tx, ids: readonly string[]) => {
    const queued = await queuedIn(tx);
    const armed = await wakesIn(tx);
    const newest = new Map<string, number>();
    await messageUnderWay(tx, (task, to) => {
      newest.set(to, Math.max(newest.get(to) ?? 0, Number(task.id)));
      return false;
    });
    const stored = (await tx.doc(RowsDoc)).rows;
    const under = ids.flatMap((id) => (newest.has(id) && stored[id] !== undefined ? [{ id, row: stored[id], last: newest.get(id)! }] : []));
    const lives = new Map<string, any>();
    for (const { id } of under) lives.set(id, await tx.doc(LiveDoc, idOf(id)));
    return {
      queued,
      wakes: ids.flatMap((id) => (armed.get(id)?.tasks ?? []).map(Number)),
      mark: () => {
        for (const { id, row, last } of under) {
          row.stopsBefore = last + 1;
          row.stoppedAt = now();
          // Its carrier drops the message when it wakes, even after a restart.
          if (queued.has(id)) row.stopped = true;
          // Between two runs: its chat says that it was stopped, as after a stopped run.
          else if (lives.get(id).run === undefined) lives.get(id).runFailure = { taskId: last, inputs: [], reason: "aborted" };
        }
      },
    };
  };
  /** Whether the run of a conversation began before `stop`, or since then by one of `timers`. */
  const runsSince = async (tx: Tx, conversation: string, stop: number, timers: readonly number[]): Promise<"none" | "before" | "after"> => {
    const { run } = await tx.doc(LiveDoc, idOf(conversation));
    if (run === undefined) return "none";
    // Ids rise over all of a store's records, and a run keeps the message that began it.
    const [first] = run.inputs;
    if (first === undefined || Number(first) < stop) return "before";
    const by = (await tx.submission(first))?.requestId?.split(":") ?? [];
    return timers.some((timer) => by.includes(String(timer))) ? "before" : "after";
  };
  const Stop = stopTask({
    begin: async (runtime, context) => {
      const stored = await readRows(runtime as Api, context);
      rows = { ...rows, ...stored };
      for (const made of scopes.values()) made.publish();
    },
    hush: async (conversation, _runtime, context) => {
      goesOn()?.stop(conversation);
      options.waits?.(conversation, undefined);
      // The answer to a question would wake it.
      const { asks } = options;
      if (asks === undefined) return true;
      const back = () => asks.takeBack(conversation, hostContext(context)).then(() => true, () => false);
      return (await back()) || (await back());
    },
    abortTimer: async (task, context) => durableOf()?.abortTask(task as never, context).catch(() => undefined),
    abortRun: async (conversation, stop, timers, runtime, context) => {
      let since = "none";
      await (runtime as Api).commit(async (tx) => {
        since = await runsSince(tx, conversation, stop, timers);
      }, context);
      if (since === "before") await (await (runtime as any).conversation(idOf(conversation), context))?.abort(context);
    },
    late: async (tx, helper, stop, seen) => {
      const stored = (await tx.doc(RowsDoc)).rows;
      const below: string[] = [];
      const halted: string[] = [];
      const walk = async (from: string): Promise<void> => {
        // Somebody has woken it since the stop: what it starts now is its own again.
        if ((await runsSince(tx, from, stop, [])) === "after") return;
        halted.push(from);
        for (const { conversation } of helpersOf(stored, from, { archived: true })) {
          if (!seen.includes(conversation)) below.push(conversation);
          await walk(conversation);
        }
      };
      await walk(helper);
      const { mark } = await halting(tx, below);
      const { wakes } = await halting(tx, halted);
      mark();
      return { below, wakes };
    },
    clean: async (stopped, runtime, outer) => {
      const context = await enter(runtime as Api, outer);
      for (const helper of stopped) if (rows[helper]?.worktree?.open === true) await closeCopy(helper, context);
    },
  });
  /**
   * Stops helper and everything below it, in the commit that says so. `call`: the TaskStop call that asks; left out: a
   * person did, and the host ends helper's own run. Undefined: `helper` is no agent.
   */
  const stopIn = async (tx: Tx, helper: string, call?: number): Promise<number | undefined> => {
    const stored = (await tx.doc(RowsDoc)).rows;
    const row = stored[helper];
    if (row === undefined || row.quiet === true) return undefined;
    const below = descendantsOf(stored, helper);
    const { queued, wakes, mark } = await halting(tx, below);
    const own = (await wakesIn(tx)).get(helper)?.tasks ?? [];
    // Between two runs no run of its own ends, so nothing else would tell its owner of the stop.
    const rests =
      (await tx.doc(LiveDoc, idOf(helper))).run === undefined && (await messageUnderWay(tx, (task, to) => to === helper && ownersOwn(task.input, row.parent)));
    const input: StopInput = { helper, below, wakes: [...own.map(Number), ...wakes], ...(call === undefined ? {} : { call }) };
    const task = await tx.createTask(Stop as never, input as never, {
      ownership: { kind: "conversation" },
      conversationId: idOf(above(stored, helper).at(-1)!),
      background: true,
    });
    mark();
    row.stoppedAt = now();
    if (queued.has(helper)) row.stopped = true;
    if (row.stoppedByOwner !== true && (call !== undefined || rests)) {
      row.stoppedByOwner = true;
      if (call === undefined) row.stoppedByPerson = true;
      else delete row.stoppedByPerson;
    }
    return Number(task);
  };
  options.stops?.(async (tx, conversation) => void (await stopIn(tx, String(conversation))));
  /** The stop that `call` asked for already: a restart runs the call again. */
  const stopAsked = async (tx: Tx, call: number): Promise<{ id: number; helper: string } | undefined> => {
    let cursor: Parameters<Tx["scanTasks"]>[2];
    do {
      const page = await tx.scanTasks({ kind: STOP, order: "descending" }, 100, cursor);
      for (const { id, input } of page.items) {
        if (Number(id) < call) return undefined;
        if ((input as StopInput).call === call) return { id: Number(id), helper: (input as StopInput).helper };
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  };

  const routed =
    (phase: string): Phase =>
    async (carried, runtime, outer) => {
      const context = await enter(runtime, outer);
      let task = carried;
      if (phase === "setup" && !(await rowThere(String(task.input.to), runtime.signal)))
        return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      const parent = parentOf(task.input);
      if (parent === undefined) throw new Error("roam-engine: no helper is conversation " + String(task.input.to));
      // Roam lets the main chat alone start helpers, so its spawn names nobody and its report goes to that chat. One a
      // helper started answers that helper.
      const starter = rows[parent];
      if (task.input.first === true && starter !== undefined) {
        const { author } = task.input;
        task = { ...task, input: { ...task.input, from: idOf(parent), author: { ...author, name: starter.name } } };
      }
      if (phase === "setup" && task.input.first === true) {
        // THE CAP, and why the wait is HERE. Roam's spawn submits a subagent's first message itself, so a helper used
        // to start the moment it was spawned and "Position: queued" was a false sentence to the model that read it.
        // The engine's Agent tool now hands the spawn a conversation that takes no message (withoutEagerSubmit): the
        // carrier is the only way a first message reaches its helper, and this phase is what waits for a place. A
        // first message waits, it is never refused, and a queued spawn survives a restart (it is a stored task).
        // A cap read that failed leaves the host's own default: a place is not refused because a settings file could
        // not be read (the Agent tool already answered that sentence at the spawn).
        await readPerson(context);
        const starting = firstKey(String(parent), String(task.input.name));
        const end = Date.now() + rowWaitMs;
        while (firsts.has(starting) && Date.now() < end && !runtime.signal.aborted)
          await new Promise((resolve) => setTimeout(resolve, 20));
        // A scheduled one starts at its time, also past the cap.
        const limit = rows[String(task.input.to)]?.scheduled === undefined ? rulesNow().settings.maxConcurrent : Number.POSITIVE_INFINITY;
        let full = false;
        let dropped = false;
        await runtime.commit(async (tx: Tx) => {
          dropped = await stoppedBefore(tx, String(task.input.to));
          if (dropped) seeStop(String(task.input.to), (await tx.doc(RowsDoc)).rows[String(task.input.to)]);
          if (!dropped) full = await placesFull(tx, String(task.input.to), Number(runtime.taskId), limit);
        }, context);
        // Stopped while it waited: its owner is told so when it was the one it stopped, not one below that.
        if (dropped) {
          const to = String(task.input.to);
          await closeCopy(to, context);
          return tellStop(task, reporting(to, runtime), parent, context, true);
        }
        if (full) return runtime.sleepUntil(runtime.now() + gatePollMs, { phase: "setup" }, context);
        await startCopy(String(task.input.to), context);
        if (options.helperStarted !== undefined)
          await options.helperStarted(
            {
              parent: String(parent),
              conversation: String(task.input.to),
              name: String(task.input.name),
              task: String(task.input.text),
              model: rows[String(task.input.to)]?.model ?? null,
            },
            runtime,
            context,
          );
      }
      if (phase === "deliver" && task.input.first !== true) {
        // A message to an agent that still waits for its place waits with it: its task comes first.
        let gone = false;
        let early = false;
        await runtime.commit(async (tx: Tx) => {
          gone = await stoppedBefore(tx, String(task.input.to));
          if (gone) return { status: "terminal", outcome: { status: "aborted" } };
          early = (await queuedIn(tx)).has(String(task.input.to));
          return early ? { status: "sleeping", until: runtime.now() + gatePollMs, checkpoint: task.state.checkpoint } : undefined;
        }, context);
        if (gone || early) return;
      }
      if (phase === "deliver" && task.input.first === true) {
        // Stopped in the moment it got its place.
        const to = String(task.input.to);
        const row = (await readRows(runtime, context))[to];
        if (row?.stopped === true) {
          seeStop(to, row);
          await closeCopy(to, context);
          return tellStop(task, reporting(to, runtime), parent, context, true);
        }
      }
      if (phase === "deliver") await beginLife(String(task.input.to), Number(runtime.taskId), runtime, context);
      if (phase === "setup") return scopeOf(parent).phases[phase](task, reporting(String(task.input.to), runtime), context);
      if (phase !== "settled") {
        const again = phase === "deliver" && task.input.first === true ? task.state.checkpoint : undefined;
        return scopeOf(parent).phases[phase](task, unlessStopped(runtime, String(task.input.to), again), context);
      }
      // Only its owner hears what an agent answers; another agent that wrote to it hears back when it writes, as in the
      // CLI. The owner's own message is still under way: nobody else can wake a finished agent.
      const owners = (input: any) => ownersOwn(input, parent);
      if (!owners(task.input))
        return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      // A helper is done when its own helpers are, when no other model takes its run over, and when no timer will wake it:
      // its report waits for them, and carries its newest answer.
      let newest: number | undefined;
      let failure: RunFailure | undefined;
      let onTimer = false;
      let held = false;
      let more = false;
      // A helper with a question open to a person has reported when it rests, and this carrier stays: the answer wakes the
      // helper by itself, and what it makes of it would reach nobody without one. `told` is what its owner heard last.
      const helper = String(task.input.to);
      const { told } = task.state.checkpoint as { told?: Told };
      let open: boolean | undefined;
      let asked = false;
      let ask = false;
      let stays: Told | undefined;
      let over = false;
      const look = async (tx: Tx) => {
        ask = onTimer = false;
        // Its owner was stopped, or one above that: nobody hears of it, and the stop cleans up after it.
        const mine = (await tx.doc(RowsDoc)).rows[String(task.input.to)];
        if (silenced(mine, runtime.taskId)) {
          held = true;
          return { status: "terminal", outcome: { status: "aborted" } };
        }
        seeStop(String(task.input.to), mine);
        const asks = goesOn()?.asks(String(task.input.to)) === true;
        held = asks || (await busy(tx, task.input.to, runtime.taskId));
        // Its run is over, so its place is free: its next run asks for one, also when the limit was lowered meanwhile.
        const row = (await tx.doc(RowsDoc)).rows[String(task.input.to)];
        const rests = !asks && (await tx.doc(LiveDoc, task.input.to)).run === undefined;
        if (rests && row !== undefined && row.allow === undefined && row.leftPlace !== true) row.leftPlace = true;
        let next = runtime.now() + heldPollMs;
        if (!held) {
          const wake = rows[String(task.input.to)]?.stoppedByOwner === true ? undefined : (await wakesIn(tx)).get(String(task.input.to));
          held = onTimer = wake !== undefined;
          // Not only at the timer's time: it can be cancelled, or another message can wake the helper before.
          if (wake !== undefined) next = Math.max(next, Math.min(wake.at, runtime.now() + heldPollMs * WAKE_LOOKS));
        }
        const stopped = row?.stoppedByOwner === true;
        // The host is asked only for a helper that is done otherwise: a look at one that works costs it nothing.
        if (!held && !stopped && !asked) {
          ask = true;
          return undefined;
        }
        if (!held && open === undefined && !stopped) held = true;
        // An owner that was told waits longer for a host that can't say: its plugin may be loaded anew.
        const wait = asked && open === undefined ? TOLD_POLL_MAX_MS : toldPollMs;
        if (held) return { status: "sleeping", until: told === undefined ? next : Math.max(next, runtime.now() + wait), checkpoint: task.state.checkpoint };
        newest = await newestAnswer(tx, task.input.to);
        const last = (await tx.doc(LiveDoc, task.input.to)).runFailure;
        failure = runFailureOf({ runFailure: last });
        // A script that waits for this answer has it now, and nobody hears a second one.
        const waited = (task.input as { waits?: unknown }).waits !== undefined;
        if (!waited && !stopped && (open === true || (await messageUnderWay(tx, (one, to) => rows[to]?.parent === helper && toldOf(one) !== undefined))))
          stays = { answer: newest ?? 0, failed: Number(last?.taskId ?? 0), at: now() };
        // One carrier stays for a helper: that of the newest message.
        if (told !== undefined && !stopped && (await messageUnderWay(tx, (one, to) => to === helper && Number(one.id) > Number(runtime.taskId) && phaseOf(one) === "settled" && owners(one.input)))) {
          held = true;
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }
        if (told !== undefined && !stopped) {
          const heard = told.answer === (newest ?? 0) && told.failed === Number(last?.taskId ?? 0);
          // Asked for its report by the time cap, it has sent that itself.
          const said = !heard && stays !== undefined && (row?.reportedAt ?? 0) >= told.at && (await onlyCapSince(tx, task.input.to, told.answer));
          if (stays !== undefined && (heard || said)) {
            held = true;
            const wait = Math.min(TOLD_POLL_MAX_MS, Math.max(toldPollMs, (now() - told.at) / 20));
            return { status: "sleeping", until: runtime.now() + wait, checkpoint: { ...task.state.checkpoint, told: heard ? told : stays } };
          }
          over = heard;
        }
        more = rows[String(task.input.to)]?.worktree !== undefined && (await arriving(tx, String(task.input.to), runtime.taskId));
        return undefined;
      };
      await runtime.commit(look, context);
      if (ask) {
        open = await asksOpen(helper, context);
        asked = true;
        await runtime.commit(look, context);
      }
      if (onTimer || !held) options.waits?.(String(task.input.to), onTimer ? "timer" : undefined);
      if (held) return;
      // The copy stays for what the answer brings.
      const note = stays !== undefined ? "\n\n" + OPEN_ASK_NOTE : more ? "" : await closeCopy(helper, context);
      if (over) return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      await readPerson(context);
      const quietly = unlessStopped(runtime, helper);
      const teller = reporting(helper, stays === undefined ? quietly : staying(quietly, toldPollMs, { ...task.state.checkpoint, told: stays }), newest, note, failure, told !== undefined);
      const settled = await teller.readSignal(SubmissionSettled, "settled-1", context);
      const stopped = settled?.kind === "value" && settled.value.status === "unanswered" && settled.value.reason === "aborted";
      if ((stopped || told !== undefined) && rows[helper]?.stoppedByOwner === true) return tellStop(task, teller, parent, context);
      await scopeOf(parent).phases[phase](task, teller, context);
      forgetStop(helper);
    };

  /**
   * The end of a message to a helper that its owner stopped: the owner reads what became of it, once, as in the CLI.
   * Roam's own carrier says nothing of a stop an agent made. One that `neverRan` is marked as stopped in its own chat
   * too, where the page would otherwise read it as starting.
   */
  const tellStop = async (task: any, told: any, parent: string, context: Context, neverRan = false): Promise<void> => {
    const to = String(task.input.to);
    const owner = await told.conversation(idOf(parent), context);
    await told.commit(async (tx: Tx) => {
      const row = (await tx.doc(RowsDoc)).rows[to];
      if (row?.stoppedByOwner === true) {
        await owner.admit(tx, report(task.input.to, String(task.input.name), { state: "stopped", text: "" }));
        delete row.stoppedByOwner;
      }
      if (neverRan) (await tx.doc(LiveDoc, task.input.to)).runFailure = { taskId: told.taskId, inputs: [], reason: "aborted" };
      return { status: "terminal", outcome: { status: "aborted" } };
    }, context);
    forgetStop(to);
  };
  /** The owner has read of the stop: a later run of the helper is one like any other. */
  const forgetStop = (helper: string): void => {
    if (rows[helper]?.stoppedByOwner === undefined) return;
    const { stoppedByOwner: _told, ...row } = rows[helper];
    rows = { ...rows, [helper]: row };
  };

  /** The person's settings and agent files as they are now; what was read last stays when they can't be read. */
  const readPerson = async (context: Context): Promise<void> => {
    try {
      const person = await personOf(String(apiOf(context).conversationId), context);
      if (person !== undefined && !("refusal" in person)) personNow = person;
    } catch {
      // The caller goes on with what it has.
    }
  };

  /** What a read of helper's use needs of the agents around it. */
  const around = (helper: string, api: Pick<Api, "models">): Around => ({
    below: below(rows, helper).map(idOf),
    above: above(rows, helper).map(idOf),
    contextWindow: (provider, model) => (api.models.getModel(provider, model) as { contextWindow?: number } | undefined)?.contextWindow,
  });

  /** runtime, whose report of helper is the CLI's: how it ended, what it took, its answer, then `note`. */
  const reporting = (helper: string, runtime: any, newest?: number, note = "", failed?: RunFailure, again = false): any =>
    answering(runtime, newest, failed, again, async (tx, failure, settled) => {
      const { settings, registry, host } = rulesNow();
      const row = rows[helper];
      const type = row?.type ?? "";
      const owner = row?.parent;
      const run = await endedRun(tx, idOf(helper), settled, {
        ...around(helper, runtime),
        failure,
        showCost: settings.showCost !== false,
        now: runtime.now(),
      });
      const nested = owner !== undefined && rows[owner] !== undefined;
      const stopped =
        row?.stoppedByOwner !== true
          ? {}
          : {
              status: "stopped",
              error: undefined,
              ...(row.stoppedByPerson === true
                ? {}
                : { stoppedBy: nested ? { agentId: owner } : ("main" as const), ...(nested ? { parentAgentId: owner } : {}) }),
            };
      const named = type.toLowerCase() === IMPLICIT_FALLBACK || getAgentConfigIn(registry, type) !== undefined;
      const unread = await unreadAfterStop(tx, idOf(helper), settled);
      const ends = note + (unread.length === 0 ? "" : "\n\n" + unreadText(unread.map(({ text }) => text)));
      return {
        text: completionReport(
          {
            ...run,
            ...stopped,
            ...(ends === "" ? {} : { result: (run.result ?? run.error ?? "") + ends }),
            id: helper,
            agent: named ? getConfigIn(host, registry, type).displayName : type,
            description: row?.description,
            maxTurns: row?.turnLimit?.wrapUpAt,
          },
          settings,
        ),
        after: async () => {
          await dropUnread(tx, idOf(helper), unread);
          const told = (await tx.doc(RowsDoc)).rows[helper];
          if (row?.stoppedByOwner !== true || told === undefined) return;
          delete told.stoppedByOwner;
          // Stopped between two runs, while it waited: its chat says so until its next run, as after a stopped run.
          const live = await tx.doc(LiveDoc, idOf(helper));
          if (live.run === undefined) live.runFailure ??= { taskId: runtime.taskId, inputs: [], reason: "aborted" };
        },
      };
    });
  /** A helper about to run: its copy, made at the spawn, is the repo as it is now that it has its place. */
  const startCopy = (helper: string, context: Context): Promise<void> =>
    inCopyTurn(helper, async () => {
      const copy = rows[helper]?.worktree;
      const machine = copy === undefined ? undefined : await machineOf(rows[helper]!.parent, context);
      if (copy === undefined || machine === undefined) return;
      const moved = { ...copy };
      await runOn(moveToHead(moved, copy.from), machine, context);
      if (moved.baseSha !== copy.baseSha) await change(helper, { worktree: moved }, undefined, context);
    });
  const rowThere = async (conversation: string, signal: AbortSignal): Promise<boolean> => {
    const end = Date.now() + rowWaitMs;
    while (rows[conversation] === undefined && Date.now() < end && !signal.aborted)
      await new Promise((resolve) => setTimeout(resolve, 20));
    return rows[conversation] !== undefined;
  };
  const Carrier = {
    definition: {
      ...like,
      phases: Object.fromEntries(Object.keys(like.phases).map((phase) => [phase, routed(phase)])),
    },
  } as unknown as ReturnType<typeof carrier>;

  /** A fork of a chat that a host's own job asked for (chat-fork.ts), registered like any other helper. */
  const ChatFork = chatFork({
    enter: (runtime, context) => enter(runtime as Api, context),
    draft: messageDraft,
    register: async ({ conversation, parent, at, name, description, allow, quiet, model }, context) => {
      if (quiet === true) {
        // The session never hears of it: this row is all there is.
        return change(conversation, { parent, name, type: "fork", description, allow, quiet, startedAt: now() }, undefined, context);
      }
      // The caller names the provider as the person does. Looked up first: a fork that can't start is in no list.
      const provider = model === undefined || options.rules?.models === undefined ? model?.provider : options.rules.models.providerOf(model.provider);
      if (model !== undefined && provider === undefined) throw new Error("no provider here for " + model.provider + "/" + model.model);
      // After a restart the session may have it already: a second registration would be refused as a name in use. Only
      // a session whose settings are known can say so, and which names its helpers have.
      const end = Date.now() + rowWaitMs;
      while (sessionRows() === undefined && options.session !== undefined && Date.now() < end)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (rows[conversation] === undefined && sessionRow(conversation) === undefined)
        await scopeOf(parent).agent.addAgent(
          { conversation, name: autoName(name, rows, parent, nameTaken), forkedAt: at } as never,
          context,
        );
      const known = rows[conversation]?.name ?? sessionRow(conversation)?.name ?? name;
      await change(conversation, { parent, name: known, type: "fork", description, allow, startedAt: now() }, undefined, context);
      if (model === undefined || provider === undefined) return;
      const { thinkingLevel } = (await apiOf(context).snapshot(AgentDoc, idOf(conversation), context)) as { thinkingLevel?: string };
      const choice = { provider, model: model.model, thinking: thinkingLevel ?? "medium" };
      await scopeOf(parent).agent.setModel({ conversation, model: choice }, context);
    },
    archive: async (conversation, parent, context) => {
      if (rows[conversation] === undefined || rows[conversation].archived === true) return;
      if (rows[conversation].quiet === true) return change(conversation, { archived: true }, undefined, context);
      await scopeOf(parent).agent.archiveAgent({ conversation, archived: true }, context);
    },
    ready: async (conversation, signal, context) => {
      if (options.session === undefined) return;
      const end = Date.now() + rowWaitMs;
      while (rows[conversation]?.quiet !== true && sessionRow(conversation) === undefined && !signal.aborted) {
        if (Date.now() > end) throw new Error("roam-engine: the session never listed fork " + conversation);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await applied(context);
    },
    applied: async (context) => {
      if (options.session !== undefined) await applied(context);
    },
    keepToList: async (conversation, context) => {
      const row = rows[conversation];
      if (options.offList === undefined || row === undefined || row.quiet === true) return;
      const agentOf = async (id: string) =>
        (await apiOf(context).snapshot(AgentDoc, idOf(id), context)) as { model?: { provider: string; modelId: string }; thinkingLevel?: string };
      const { model } = await agentOf(conversation);
      // The model the job named stays: that is the choice of whoever asked for the job.
      if (model === undefined || (row.model?.provider === model.provider && row.model.model === model.modelId)) return;
      if (!(await options.offList(conversation, model, context))) return;
      const now = await agentOf(row.parent);
      if (now.model === undefined) return;
      const choice = { provider: now.model.provider, model: now.model.modelId, thinking: now.thinkingLevel ?? "medium" };
      await options.session?.agent.setModel({ conversation, model: choice }, context);
      await change(conversation, {}, modelOf(choice), context);
      if (options.session !== undefined) await applied(context);
    },
    stoppedBy: async (tx, conversation) => {
      const row = (await tx.doc(RowsDoc)).rows[conversation];
      if (row?.stoppedByOwner !== true) return "person";
      delete row.stoppedByOwner;
      forgetStop(conversation);
      return "agent";
    },
    onward: {
      pollMs: heldPollMs,
      came: async (tx, conversation, taskId, settled) => {
        // The session can't move a quiet one to another model, so its failure is the end.
        if (settled.status !== "unanswered" || settled.reason !== "model_error" || rows[conversation]?.quiet === true) return settled;
        const fork = idOf(conversation);
        if (goesOn()?.asks(conversation) === true || (await busy(tx, fork, taskId))) return undefined;
        const newest = await newestAnswer(tx, fork);
        return cameTo(settled, newest, runFailureOf(await tx.doc(LiveDoc, fork)));
      },
      why: async (tx, conversation, settled) => {
        if (settled.status !== "unanswered") return "no answer";
        if (settled.reason !== "model_error" || rows[conversation]?.quiet === true) return settled.reason;
        // The failed message names only the type of its provider; the conversation is still on the account.
        const { model } = await tx.doc(AgentDoc, idOf(conversation));
        const account = model === undefined ? "its account" : (options.rules?.models?.nameOf?.(model.provider) ?? model.provider);
        const detail = typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail ?? "");
        rulesNow().host.warn("the model of " + (rows[conversation]?.name ?? conversation) + " failed: " + safeTruncate(toSingleLine(detail), MAX_WHY));
        return account + " " + accountReason(classifyAccountError(detail), detail, Date.now());
      },
      stop: (conversation) => goesOn()?.stop(conversation),
    },
  });
  /** Resolves once the session has applied its settings, such as a model the person just picked. */
  const applied = (context: Context) => (options.session!.harness.value as { ready(context: Context): Promise<void> }).ready(context);
  /** The session's own rows of its helpers, once its settings are known. */
  const sessionRows = () =>
    (options.session?.settings.value as { conversations?: Map<string, { name?: string; archived?: boolean }> } | undefined)
      ?.conversations;
  /** The session's own row of a helper, once it has applied it. */
  const sessionRow = (conversation: string) => sessionRows()?.get(conversation);
  /** Whether a helper of the session has this name: it refuses a second one, whoever's helper it is and whatever our row says (a person may have taken it out of the archive). */
  const nameTaken = (name: string) => [...(sessionRows()?.values() ?? [])].some((row) => row.name === name && row.archived !== true);
  /** A chat fork calls only what its host allowed; every tool stays in its requests (chat-fork.ts says why). */
  const guard = async (call: { name: string }, api: Api, context: Context) => {
    const inside = await enter(api, context);
    const me = String(api.conversationId);
    const allow = rows[me]?.allow;
    if (allow !== undefined && !allow.includes(call.name))
      return { block: "Not in this copy of the chat: it may call only " + (allow.join(", ") || "nothing") + "." };
    // A person may write to a settled helper in its own tab: its folder is checked and its copy made again here, as SendMessage does.
    const why = await folderUnchecked(me, inside);
    if (why !== undefined) return { block: "Cannot resume " + me + ": " + why };
    const { refusal, lost } = rows[me]?.worktree === undefined ? {} : await openCopy(me, inside);
    if (refusal !== undefined) return { block: "Cannot resume " + me + ": " + refusal };
    return lost === undefined ? undefined : { block: lost };
  };
  const wrapUp = turnLimit({
    limit: async (api, context) =>
      (rowsRead ? rows : await readRows(api as never, context))[String(api.conversationId)]?.turnLimit,
  });
  /** Once in each run of a helper: why it may not go on in its other folder. */
  const folderUnchecked = async (helper: string, context: Context): Promise<string | undefined> => {
    if (checkedFolders.has(helper)) return undefined;
    const why = await folderRefused(helper, context);
    if (why === undefined) checkedFolders.add(helper);
    return why;
  };
  /** Why this run may not go on, also when the chat's own rows can't be read: a hook that throws lets the request go. */
  const refusedNow = async (api: Api, context: Context, check = folderUnchecked): Promise<string | undefined> => {
    try {
      return await check(String(api.conversationId), await enter(api, context));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  /**
   * A helper that runs again, by its timer, by a message or by a report of its own helper, while another has the place it
   * left waits for one here, before its request: nothing else stands between a run's start and that. Its run is stored, so
   * it asks again after a restart.
   */
  const placeAgain = async (api: Api, outer: Context): Promise<void> => {
    const context = await enter(api, outer);
    const me = String(api.conversationId);
    const durable = durableOf();
    if (rows[me] === undefined || durable === undefined) return;
    // Read in a commit: a snapshot can lag behind the one that gave the place away.
    let waits = false;
    await durable.commit(async (tx) => {
      const row = (await tx.doc(RowsDoc)).rows[me];
      // A host's own job waits for none. Its row can be counted before `allow` is on it, so the mark alone doesn't say.
      waits = row?.leftPlace === true && row.allow === undefined;
    }, context);
    while (waits && outer.abortSignal?.aborted !== true) {
      await readPerson(context);
      const { maxConcurrent } = rulesNow().settings;
      let startedAt: number | undefined;
      await durable.commit(async (tx) => {
        startedAt = undefined;
        const row = (await tx.doc(RowsDoc)).rows[me]!;
        const { run } = await tx.doc(LiveDoc, api.conversationId);
        waits = run !== undefined && (await placesFull(tx, me, Number(run.taskId), maxConcurrent));
        if (waits) return;
        delete row.leftPlace;
        // A run a person started in its tab is a new one too; one of its own agents' reports isn't.
        if (!(await messageUnderWay(tx, (_task, to) => to === me || rows[to]?.parent === me))) row.startedAt = startedAt = now();
      }, context);
      if (startedAt !== undefined) restarted(me, startedAt);
      else options.waits?.(me, waits ? "place" : undefined);
      if (waits) await new Promise((resolve) => setTimeout(resolve, gatePollMs));
    }
  };
  /** Says what a helper whose run is over rests for. Its message's own look says it too, but a person who writes to it leaves none. */
  const tellRest = async (helper: string, context: Context): Promise<void> => {
    const durable = durableOf();
    if (options.waits === undefined || durable === undefined || rows[helper] === undefined) return;
    options.waits(helper, (await onTimers(durable, context)).includes(helper) ? "timer" : undefined);
  };
  /** A run a person started in a helper's own tab leaves its place like any other. Where a message to it is still under way, that one's own end says so. */
  const leavePlace = async (helper: string, context: Context): Promise<void> => {
    const durable = durableOf();
    if (durable === undefined || rows[helper] === undefined) return;
    await durable.commit(async (tx) => {
      const row = (await tx.doc(RowsDoc)).rows[helper];
      if (row === undefined || row.allow !== undefined || row.leftPlace === true || goesOn()?.asks(helper) === true) return;
      // One message behind another starts the next run in the commit that ends this one: that run keeps the place.
      if ((await tx.doc(LiveDoc, idOf(helper))).run !== undefined) return;
      if (!(await messageUnderWay(tx, (_task, to) => to === helper))) row.leftPlace = true;
    }, context);
  };
  /** The first request of a refused run holds nothing of the folder (its `AGENTS.md`, its skills), only the refusal. */
  const beforeRequest = async ({ messages }: { messages: readonly Message[] }, api: Api, context: Context) => {
    // A place that can't be asked for is not refused: the run goes on, as with settings that can't be read.
    await placeAgain(api, context).catch(() => undefined);
    const why = await refusedNow(api, context);
    if (why === undefined)
      return rows[String(api.conversationId)]?.ownInstructions === true ? { messages: withOwnInstructions(messages) } : undefined;
    const text = "You can't go on: " + why + "\n\nCall no tool. Answer with that reason.";
    return { messages: [{ role: "user", content: [{ type: "text", text }], timestamp: now() }] };
  };
  /** A summary is a request too: a refused chat isn't sent to a model for one. It can come between two runs, so it's asked each time. */
  const beforeCompact = async (_compaction: unknown, api: Api, context: Context) =>
    (await refusedNow(api, context, folderRefused)) === undefined ? undefined : { kind: "decline" as const };
  /** A run a person started in a helper's own tab ends like any other: its changes go to the branch. */
  const ownRunEnded = async (_run: unknown, api: Api, context: Context) => {
    const inside = await enter(api, context);
    const me = String(api.conversationId);
    const durable = durableOf();
    if (rows[me]?.worktree?.open !== true || durable === undefined) return undefined;
    let working = false;
    await durable.commit(async (tx) => {
      working = await messageUnderWay(tx, (_task, to) => to === me || rows[to]?.parent === me);
    }, inside);
    if (!working) await closeCopy(me, inside);
    return undefined;
  };

  /**
   * Pi Roam gives its <a2a> section (mail from another session's agent) to the main chat alone. A fork of that chat has
   * it in its history, and without it the prompt changes near its start: the provider would read the whole chat again.
   * So a helper that has it keeps it, word for word; a helper that starts empty never had it.
   */
  const keepsShown = (key: string) => ({
    kind: "section",
    section: key,
    wrap: (section: any) => ({
      ...section,
      render: async (input: any, context: Context) => {
        const text = await section.render(input, context);
        const shown: string | undefined = input.shown?.[key];
        if (text !== undefined || shown === undefined) return text;
        // Before the rows are read it is kept for everybody: a request later is soon enough for the main chat to lose it.
        if (rowsRead && rows[String(input.conversationId)] === undefined) return undefined;
        const [head, tail] = ["<" + key + ">\n", "\n</" + key + ">"];
        return shown.startsWith(head) && shown.endsWith(tail) ? shown.slice(head.length, -tail.length) : undefined;
      },
    }),
  });

  /** The list of skills in a request: not for an agent whose row says so. */
  const listsSkills = {
    kind: "section",
    section: "skills",
    wrap: (section: any) => ({
      ...section,
      render: async (input: any, context: Context) => {
        // After a restart the store knows before this process does.
        const durable = durableOf() as unknown as Pick<Api, "snapshot"> | undefined;
        const known = rowsRead || durable === undefined ? rows : await readRows(durable, context);
        return known[String(input.conversationId)]?.noSkills === true ? undefined : section.render(input, context);
      },
    }),
  };

  /** Roam's own tool for one action, in the scope this conversation uses for it. */
  const inner = (me: string, action: string): ToolRegistration<any, any, any> => {
    const parent = rows[me]?.parent;
    // A host without a session keeps an agent's siblings and its owner in that view alone.
    const scope = (action === "list" || action === "send") && parent !== undefined ? viewOf(me, parent) : scopeOf(me);
    const found = [...scope.tools.entries()].find(([toolName]) => toolName.endsWith("__" + action))?.[1];
    if (found === undefined) throw new Error("roam-engine: this host has no " + action + " tool");
    return found;
  };

  /** Every agent of this conversation's chat, at any depth, with what each one is doing, for ListAgents and for addressing. */
  const recordsOf = async (api: Api, me: string, context: Context): Promise<Record_[]> => {
    const chat = above(rows, me).at(-1) ?? me;
    const visible = below(rows, chat)
      .map((id) => [id, rows[id]!] as const)
      .filter(([, row]) => row.quiet !== true);
    // Who of them is still waiting for a place: their carrier has not delivered a first message yet. One read for the
    // whole roster, not one per helper.
    let waiting = new Set<string>();
    let wakes = new Map<string, Wake>();
    let told = new Set<string>();
    // Running again, and before their first request: they wait for a place again.
    const again = new Set<string>();
    await api.commit(async (tx) => {
      waiting = await queuedIn(tx);
      wakes = await wakesIn(tx);
      told = await toldIn(tx);
      const stored = (await tx.doc(RowsDoc)).rows;
      for (const [conversation] of visible) if (stored[conversation]?.leftPlace === true && stored[conversation].allow === undefined) again.add(conversation);
    }, context);
    const records: Record_[] = [];
    for (const [conversation, row] of visible) {
      const live = (await api.snapshot(LiveDoc, idOf(conversation), context)) as
        | { run?: unknown; runFailure?: { reason?: string } }
        | undefined;
      const run: RunState =
        row.stopped === true
          ? "stopped"
          : live?.run !== undefined && again.has(conversation)
            ? "queued"
            : live?.run !== undefined || goesOn()?.asks(conversation) === true || ((wakes.has(conversation) || told.has(conversation)) && row.stoppedByOwner !== true)
            ? "running"
            : waiting.has(conversation)
              ? "queued"
              : live?.runFailure === undefined
                ? // Stopped while it waited for a timer or for its own agents: no run of its own ended.
                  row.stoppedByOwner === true
                  ? "stopped"
                  : "completed"
                : live.runFailure.reason === "aborted"
                  ? "stopped"
                  : live.runFailure.reason === "turn_limit"
                    ? "aborted"
                    : "error";
      records.push({
        conversation,
        name: row.name,
        parent: row.parent,
        // A person archives a helper, and takes it out again, in the session's own list.
        archived: sessionRow(conversation)?.archived ?? row.archived === true,
        run,
        type: row.type,
        description: row.description,
        startedAt: row.startedAt,
      });
    }
    // An agent whose own agents still work isn't done: it reports when they are.
    const working = new Set(
      records.filter(({ run }) => run === "running" || run === "queued").flatMap(({ conversation }) => above(rows, conversation)),
    );
    return putAwayOld(
      records.map((record) => (record.run === "completed" && working.has(record.conversation) ? { ...record, run: "running" } : record)),
      chat,
      api,
      context,
    );
  };

  /**
   * As in the CLI, an agent whose work is over for `evictAfterMinutes` leaves the list with all below it, and its name is
   * free again. Here nothing is deleted: it goes to Pi Roam's archive, where a person finds it and may take it out.
   * Done when somebody reads the list, so nothing has to run, or outlive a restart, for it.
   */
  const putAwayOld = async (records: Record_[], chat: string, api: Api, context: Context): Promise<Record_[]> => {
    const before = now() - (rulesNow().settings.evictAfterMinutes ?? DEFAULT_SETTINGS.evictAfterMinutes) * 60_000;
    const over = new Set(records.filter(({ run }) => run !== "running" && run !== "queued").map(({ conversation }) => conversation));
    // None ends before it starts, so the others' chats needn't be read.
    const old = records.filter(({ conversation, archived, startedAt }) => archived !== true && over.has(conversation) && (startedAt ?? 0) < before);
    if (old.length === 0) return records;
    let away = new Map<string, number>();
    await api.commit(async (tx) => {
      away = new Map();
      const stored = (await tx.doc(RowsDoc)).rows;
      // Its report isn't through yet, or a message is on its way to it.
      await messageUnderWay(tx, (_task, to) => {
        over.delete(to);
        return false;
      });
      for (const { conversation, startedAt } of old) {
        const all = [conversation, ...descendantsOf(stored, conversation)];
        if (away.has(conversation) || all.some((one) => stored[one]?.quiet !== true && !over.has(one))) continue;
        const end = await endOf(tx, conversation, stored[conversation]) ?? startedAt ?? 0;
        if (end < before && (stored[conversation]?.putAway ?? -1) < end) for (const one of all) if (stored[one]?.quiet !== true) away.set(one, end);
      }
    }, context);
    const gone = new Set<string>();
    for (const [conversation, end] of away) {
      if (records.find((record) => record.conversation === conversation)?.archived !== true)
        try {
          await scopeOf(chat).agent.archiveAgent({ conversation, archived: true }, context);
        } catch {
          // It stays in the list, and the next one to read it tries again.
          continue;
        }
      gone.add(conversation);
      await change(conversation, { putAway: end }, undefined, context);
    }
    return records.map((record) => (gone.has(record.conversation) ? { ...record, archived: true } : record));
  };

  /** When its last run ended, or it was stopped after that. */
  const endOf = async (tx: Tx, conversation: string, row: HelperRow | undefined): Promise<number | undefined> => {
    const ends = [(await lately(tx, idOf(conversation), true)).completedAt, row?.stoppedAt].filter((at) => at !== undefined);
    return ends.length === 0 ? undefined : Math.max(...ends);
  };

  /** The records with what each agent does, or came to. */
  const withLately = async (records: readonly Record_[], api: Api, context: Context): Promise<Record_[]> => {
    let known: Record_[] = [];
    await api.commit(async (tx) => {
      known = [];
      const stored = (await tx.doc(RowsDoc)).rows;
      for (const record of records) {
        const { conversation, run } = record;
        const over = run !== "running" && run !== "queued";
        known.push({ ...record, ...(await lately(tx, idOf(conversation), over)), ...(over ? { completedAt: await endOf(tx, conversation, stored[conversation]) } : {}) });
      }
    }, context);
    return known;
  };

  /** An agent may work in another folder: the session keeps where each chat works, and its machine can be asked. */
  const otherFolders = options.session !== undefined && options.rules?.machine !== undefined;

  /** What the model reads of the Agent tool: the person's own types, and the CLI's fields without the ones this host can't honour. */
  const agentSpecOf = ({ settings, registry, host }: PersonRules) => {
    const { cwd, ...others } = agentToolSchema(host, {
      isolation: options.rules?.machine !== undefined,
      // Switched off later, the call is refused in words.
      schedule: settings.schedulingEnabled !== false,
    }).properties;
    const properties = otherFolders ? { ...others, cwd } : others;
    return {
      // This host has no list of guidelines beside a tool, so they stand below its description, as in codemode's text.
      description: [
        buildAgentToolDescription({
          typeList: buildTypeListText(host, getAvailableTypesIn(registry), (name) => registry.get(name)),
          agentDir: host.agentDir(),
        }),
        AGENT_TOOL_GUIDELINES.map((line) => "- " + line).join("\n"),
      ].join("\n\n"),
      parameters: { type: "object", required: ["prompt", "description", "subagent_type"], properties },
    };
  };
  let agentSpec = agentSpecOf(rulesNow());
  let drawn: Promise<void> | undefined;
  /**
   * The person's files are on the machine, and only an answer from it can say which types they have. They are read once,
   * before the chat's first request, as the CLI reads them when a session starts; its agents read the same text. A read
   * that failed is tried again at the next request, and so is one that left the folder's own agents out: after the yes the
   * model reads their names, and until then the text is the same.
   */
  const drawAgentSpec = (conversation: string, context: Context): Promise<void> => {
    const main = (options.session?.settings.value as { main?: string } | undefined)?.main ?? conversation;
    drawn ??= (async () => {
      const person = await options.rules?.person?.({ conversationId: main } as unknown as Api, context);
      if (person === undefined) return;
      if ("refusal" in person) throw new Error(person.refusal);
      agentSpec = agentSpecOf(personRules(person.host, person.cwd));
      if (person.withheld === true) drawn = undefined;
    })().catch(() => {
      drawn = undefined;
    });
    return drawn;
  };
  /** The section before which the tools are drawn: code mode's own, which prints them, or an empty one of ours without it. */
  const drawsFirst = (section: any) => ({
    ...section,
    render: async (input: any, context: Context) => {
      await drawAgentSpec(String(input.conversationId), context);
      return section.render({ ...input, agent: withOneWayToWrite(input.agent) }, context);
    },
  });

  /**
   * A result that is a failure the model must see (never a success with sad words in it). `why` is the reason as the
   * page's card says it to a person: no advice for the agent, and no chat's title, which not everybody who reads may see.
   */
  const refused = (message: string, why?: string): any => ({
    isError: true,
    output: [{ type: "text", text: message }],
    ...(why === undefined ? {} : { details: { why: safeTruncate(why, 2000) } }),
  });
  /** A result the model reads as an answer. */
  const answered = (text: string): any => ({ output: [{ type: "text", text }] });
  /**
   * SendMessage's answer, with what the page's card says of it (`roam/message-row.tsx`): whom it reached, and in `state`
   * what came of it when that is more than "it arrived". A chat is kept by its id alone: the page asks for its title, and
   * who may not open the chat doesn't read it.
   */
  const sent = (text: string, { name, state, ...whom }: { chat?: string; conversation?: string; name?: string; state?: string }): any => ({
    ...answered(text),
    details: {
      ...whom,
      ...(name === undefined ? {} : { name: safeTruncate(name, 120) }),
      ...(state === undefined ? {} : { state: safeTruncate(state, 2000) }),
    },
  });

  const Schedule = scheduleTask({
    start: async ({ id, call, missedNote }, runtime, outer) => {
      await putAwayRuns(id, runtime as Api, await enter(runtime as Api, outer));
      const agent = tools.find(({ name }) => name === SUBAGENT_TOOL_NAMES.AGENT)!;
      // The line a run that stood for missed ones carries goes in beside the call, not in its prompt: the Agent tool
      // puts it at the head of the task once a "/skill:x" prompt has been expanded (see there).
      const said = (await agent.execute(
        missedNote === undefined ? call : { ...call, missedNote },
        scheduledCall(runtime as Api, id) as never,
        outer as never,
      )) as any;
      return said.isError === true ? said.output[0].text : undefined;
    },
    draft: (text, requestId) => messageDraft(text, { kind: "plugin", plugin: "pc.subagents", name: "Schedule" }, requestId),
  });
  /** The settled agents of a job's earlier runs go to the archive: a job every few minutes would fill the list. */
  const putAwayRuns = async (job: string, runtime: Api, context: Context) => {
    const chat = String(runtime.conversationId);
    const earlier = Object.entries(rows)
      .filter(([id, row]) => row.scheduled === job && !(sessionRow(id)?.archived ?? row.archived === true))
      .map(([id]) => id);
    for (const conversation of earlier) {
      // A helper whose first message is still on its way looks idle too.
      let working = false;
      await runtime.commit(async (tx) => {
        working = await messageUnderWay(tx, (_task, to) => to === conversation || rows[to]?.parent === conversation);
      }, context);
      const live = (await runtime.snapshot(LiveDoc, idOf(conversation), context)) as { run?: unknown } | undefined;
      if (!working && live?.run === undefined) await scopeOf(chat).agent.archiveAgent({ conversation, archived: true }, context);
    }
  };
  const jobsOf = async (api: Pick<Api, "snapshot">, context: Context): Promise<Job[]> =>
    Object.values(((await api.snapshot(JobsDoc, (api as Api).conversationId, context)) as { jobs: Record<string, Job> } | undefined)?.jobs ?? {});

  /** Why the last messages with these arguments weren't delivered, for `subject` right after. */
  const whyFailed = new Map<string, string>();
  const sendMessage = async (args: any, api: Api, outer: Context): Promise<any> => {
    const context = await enter(api, outer);
    const me = String(api.conversationId);
    const message = typeof args.message === "string" ? args.message : "";
    if (message.trim() === "") return refused('The "message" field is empty; say what the agent should know.', "The message was empty.");
    const records = await recordsOf(api, me, context);
    const addressed = resolveAddress(String(args.to ?? ""), me, rows[me]?.parent, records);
    if (addressed.kind === "refused") return refused(addressed.message, addressed.why);
    if (addressed.kind === "session") return await sendToChat(addressed.query, message, api, context);
    const send = inner(me, "send");
    if (addressed.kind === "main") {
      await send.execute({ to: "main", message } as never, api as never, context as never);
      const owner = rows[me]?.parent;
      if (owner !== undefined && rows[owner] === undefined) await reported(me, api, context);
      return sent(SENT_TO_MAIN, { conversation: above(rows, me).at(-1) ?? me, name: "main" });
    }
    const deliver = async (record: Record_): Promise<{ outcome: DeliverOutcome; reason?: string; why?: string }> => {
      const helper = record.conversation;
      const outcome = record.run === "queued" ? "queued" : record.run === "running" ? "delivered" : "resumed";
      if (outcome === "resumed") {
        // Waking a finished agent is its owner's: the answer goes to whoever wakes it.
        if (record.parent !== me)
          return {
            outcome: false,
            reason: onlyOwnerResumesText({ label: agentLabelOf(record), id: helper, owner: ownerOf(record, records) }),
            why: `It has finished, and only ${ownerOf(record, records)}, which started it, can wake it.`,
          };
        if (rows[helper]?.stopped === true) return { outcome: false };
        const why = await folderRefused(helper, context);
        if (why !== undefined) return { outcome: false, reason: "Cannot resume " + helper + ": " + why };
      }
      const { refusal } = rows[helper]?.worktree === undefined ? {} : await openCopy(helper, context);
      if (refusal !== undefined) return { outcome: false, reason: refusal };
      if (outcome === "resumed" && rows[helper]?.stoppedByOwner !== undefined)
        await change(helper, { stoppedByOwner: undefined }, undefined, context);
      try {
        await send.execute({ to: record.name, message } as never, api as never, context as never);
      } catch (error) {
        // One that can't be reached from here doesn't keep the message from the others.
        if (context.abortSignal?.aborted === true) throw error;
        const said = error instanceof Error ? error.message : String(error);
        return { outcome: false, reason: said.includes("no subagent is named") ? "it can't be reached from here." : said };
      }
      if (helper === rows[me]?.parent) await reported(me, api, context);
      return { outcome };
    };
    if (addressed.kind === "wildcard") {
      const results: { label: string; outcome: DeliverOutcome; reason?: string }[] = [];
      for (const record of addressed.records) results.push({ label: agentLabelOf(record), ...(await deliver(record)) });
      const { text, isError } = broadcastAnswer(results);
      return isError ? refused(text, "None of them has it:" + text.slice(text.indexOf("\n"))) : sent(text, { state: text });
    }
    const { conversation: helper } = addressed.record;
    // Its name, as its tab and its own messages have it.
    const whom: Parameters<typeof sent>[1] = { conversation: helper, name: addressed.record.name };
    const { outcome, reason, why } = await deliver(addressed.record);
    if (outcome === false) return refused(deliveryText(helper, false, reason), why ?? reason ?? "The agent has ended.");
    if (outcome === "queued") whom.state = "Waiting for the agent to start";
    if (rows[me] !== undefined) return sent(deliveryText(helper, outcome), whom);
    // The chat itself also reads what the agent has used so far.
    let state = "";
    await api.commit(async (tx) => {
      state = deliveryStateText(await usedBy(tx, idOf(helper), around(helper, api)));
    }, context);
    return sent(deliveryText(helper, outcome) + "\n" + state, whom);
  };

  // THE FOUR ARE THE MODEL'S OWN TOOLS, NOT A CODE-MODE NAMESPACE. Roam's harness installs a tool behind code mode
  // (`deferred`, `callers: ["tools"]`) unless it says `direct`, and the CLI's four are what the model reads and calls
  // by name — Agent, SendMessage, ListAgents, TaskStop — exactly as on the laptop. Without the mark they would be a
  // namespace nothing in the prompt names (measured: no tool appeared in the offered set at all).
  const tools: (ToolRegistration<any, any, any> & { readonly direct?: true })[] = [
    {
      name: SUBAGENT_TOOL_NAMES.AGENT,
      ...agentSpec,
      replay: "safe",
      direct: true,
      execute: async (args: any, api: Api, outer: Context) => {
        const context = await enter(api, outer);
        const me = String(api.conversationId);
        /** A scheduled job's run (`scheduledCall`), not a model's call. */
        const { scheduled } = api;
        if (args.schedule !== undefined && rows[me] !== undefined) return refused(SCHEDULE_NESTED_REFUSAL);
        // THE CLI'S ORDER OF THE SENTENCES A HELPER CAN MEET (nested-tools.ts): schedule, then a fork that starts a
        // fork — decided from the caller's own kind and the name it typed, before anything is read — then the file's
        // opt-in, then a removed parameter, then the depth, then the type. A main chat has no such chain and keeps the
        // order its own tool has always had.
        const own0 = rows[me];
        const requested0 = typeof args.subagent_type === "string" ? args.subagent_type : "";
        if (own0 !== undefined && isForkType(own0.type ?? "")) {
          // The sentence is src/shared/nesting.ts's own, never a second copy of it: the caller's file has not been read
          // yet, so the rule is asked with a list that allows everything — only the fork check can answer here.
          const forked = nestedTypes({ fork: true, depth: 0, maxSubagentDepth: 0, allowedSubagents: "all" }, requested0);
          if ("refusal" in forked) return refused(forked.refusal);
        }
        const removed = removedParamError(args);
        if (own0 === undefined && removed !== undefined) return refused(removed);
        const unsupported: [string, string][] = [
          ...(otherFolders
            ? []
            : ([["cwd", 'The "cwd" field is not available here: a helper works in your folder. Omit it, and say in the prompt where to look.']] as [string, string][])),
          ["location", 'The "location" field is not available here: a helper works in your folder. Omit it.'],
          ["schema", 'The "schema" field is not available here: ask for JSON in the task instead.'],
        ];
        for (const [field, why] of unsupported) if (args[field] !== undefined) return refused(why);
        if (typeof args.prompt !== "string" || args.prompt.trim() === "")
          return refused("The Agent call needs a task: say what the agent should do in prompt.");
        if (typeof args.description !== "string" || args.description.trim() === "")
          return refused("The Agent call needs a short description (3-5 words).");

        // Before anything is read of the machine: a chat that moves from here on starts nothing in another folder.
        const checkedAt = args.cwd == null ? undefined : JSON.stringify(await locationOf(api.conversationId, context));
        // THE PERSON'S FILES, for this call (a worker whose server is another user cannot open them): loaded before
        // the rules read a single agent file, and a read that failed is the answer, not an empty registry.
        if (options.rules?.person !== undefined) {
          const person = (await personOf(me, context))!;
          if ("refusal" in person) return refused(person.refusal);
          personNow = person;
        }
        const rules = rulesNow();
        // This call's own: another call of the session puts its person in `personNow` while this one waits.
        const mine = personNow;
        const reached = mine === undefined ? undefined : mine.env !== undefined;
        const { settings } = rules;
        const parent = rows[me]?.parent;
        // A helper answers in the CLI's order: a fork never starts a fork, a file that never set `allowed_subagents`
        // starts no one, then the depth, then the type it named. The main chat has no row: it is no fork and names
        // every type, with the person's fallback. So does a helper this engine started before its row carried its type.
        const own = ownNestingIn(rows, me, rules.registry, settings.maxSubagentDepth, mine?.withheld);
        const plan = planOf(me, args, rules, mine?.withheld);
        if ("refusal" in plan) return refused(plan.refusal);
        const { type, config } = plan;
        const needsYes = ownInstructions(type, config, rules.host);
        if (needsYes !== undefined) {
          // A file that cannot be read has no bytes to put to the person: refused, never hashed as an empty file.
          if ("refusal" in needsYes) return refused(needsYes.refusal);
          // THE METHOD IS ASKED WITH `outer`: this call runs inside the `enter`ed context at the top of it, and chord()
          // breaks on that one (reader, 2026-12-25, about the line this replaces). A throw is no answer at all.
          const heard =
            reached === true ? await options.rules!.ownInstructions!.allowed(needsYes, outer).catch(() => undefined) : undefined;
          if (heard === undefined) return refused(cannotAskText(needsYes));
          if (typeof heard === "object") return refused(heard.refusal);
          if (!heard) return refused(notAllowedText(needsYes));
        }
        // A task that names a skill this machine does not hold: the words go as typed, and the answer says so — the one case
        // where a person could otherwise be sure a skill was read when nothing was (reader, 2026-12-25). Filled below.
        let skillNote = "";
        const note =
          plan.note +
          (config.sessionDir === undefined
            ? ""
            : 'Note: agent type "' + type + '" sets session_dir, which is not followed here: Pi Roam keeps every agent\'s chat itself.\n') +
          skillNote;

        const named = typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
        if (named !== undefined) {
          // This host's ids are numbers.
          const bad = nameRefusal(named, /^\d{4,}$/);
          if (bad !== undefined) return refused(bad);
          const chat = above(rows, me).at(-1) ?? me;
          // Reading the list frees the name of one that is over for long.
          const taken = below(rows, chat).some((id) => sameName(rows[id]!.name, named))
            ? (await recordsOf(api, me, context)).find(({ name, archived }) => sameName(name, named) && archived !== true)
            : undefined;
          if (taken !== undefined)
            return refused(
              'Agent name "' + named + '" is already used by agent "' + taken.name + '" — id ' + taken.conversation + ". Pick another name, or stop that agent first.",
            );
        }
        // Two calls of one turn: a name being started is taken too, before its row is here.
        if (named !== undefined && firsts.has(firstKey(me, named)))
          return refused('Agent name "' + named + '" is already used by an agent that is starting. Pick another name.');
        const name = named ?? autoName(type, rows, me, (one) => firsts.has(firstKey(me, one)) || nameTaken(one));

        const cwd = mine?.cwd ?? cwdOf();
        const placed = cwdCall(args, plan, settings, cwd);
        const { isolation } = placed;
        /** The other folder the call names: checked at the call, and again at each run of a job. */
        const otherFolder = async (): Promise<string | undefined> => {
          if (args.cwd == null) return undefined;
          const env = await machineOf(me, context);
          // Without the machine's own files the list would be this process's, not the person's.
          if (env === undefined || reached === false) throw new Error("`cwd` can't be checked: the machine this chat works on can't be reached now.");
          return await spawnFolder({ env, agentDir: rules.host.agentDir(), trustFiles: mine?.trustFiles, asks: asksFolders }, args.cwd, placed, context);
        };

        const model = plan.model?.choice;
        if (settings.schedulingEnabled === false && (scheduled !== undefined || args.schedule !== undefined)) return refused(SCHEDULING_OFF);
        if (args.schedule !== undefined) {
          if (config.name === "fork") return refused(SCHEDULE_FORK_REFUSAL);
          let folder: string | undefined;
          try {
            folder = await otherFolder();
          } catch (error) {
            return refused(error instanceof Error ? error.message : String(error));
          }
          const { max_turns } = args;
          const call: JobCall = {
            // The caller's own type, not what it resolved to: it is resolved again at each run.
            subagent_type: args.subagent_type,
            prompt: args.prompt,
            description: args.description.trim(),
            ...(max_turns === undefined ? {} : { max_turns }),
            ...(args.isolation === undefined ? {} : { isolation: args.isolation }),
            ...(folder === undefined ? {} : { cwd: folder }),
          };
          try {
            let job: Job | undefined;
            await api.commit(async (tx) => {
              job = await addJob(tx, api.conversationId, Schedule, call, String(args.schedule), now());
            }, context);
            return answered(note + scheduledText(job!, new Date(job!.due).toISOString(), MANAGE_JOBS));
          } catch (error) {
            return refused(error instanceof Error ? error.message : String(error));
          }
        }
        const maxConcurrent = settings.maxConcurrent;

        let folder: string | undefined;
        try {
          folder = await otherFolder();
        } catch (error) {
          return refused(error instanceof Error ? error.message : String(error));
        }
        // The CLI reads both in the folder whose settings the agent has: the other one, not its own copy of the repo.
        const at = folder ?? cwd;
        // A fork is its caller: nothing of a file is added to it.
        const skills = config.name === "fork" ? undefined : config.skills;
        const noSkills = config.name === "fork" ? rows[me]?.noSkills === true : skills === false || Array.isArray(skills);
        let extras: Parameters<typeof helperInstructions>[5];
        let task = String(args.prompt);
        const namesSkill = config.name !== "fork" && !noSkills && task.startsWith("/skill:");
        if (namesSkill || (Array.isArray(skills) && skills.length > 0)) {
          const files = await machineOf(me, context);
          if (files === undefined)
            return refused(`Cannot start agent type "${type}" with its skills — the machine this chat works on can't be reached now.`);
          const agentDir = rules.host.agentDir();
          const home = dirname(dirname(agentDir));
          // The chat's own folder can be one the person hasn't said yes to. Another one was checked above. A list that can't be read is no yes.
          const trust = { env: files, agentDir, trustFiles: mine?.trustFiles, asks: asksFolders };
          const withheld = folder === undefined && at !== home && (await folderRefusal(trust, at, context).catch(() => "")) !== undefined;
          try {
            // On a slice one of the places skills lie in (~/.agents) is closed to the agents' user: the others still count.
            const blocks = await readOn(
              files,
              home,
              context,
              (view) => {
                if (namesSkill) {
                  task = expandSkillTask(view, agentDir, String(args.prompt), at, withheld);
                  if (task === String(args.prompt)) {
                    const name = String(args.prompt).slice(7).split(" ")[0] ?? "";
                    skillNote =
                      'Note: no skill named "' + name + '" is on this machine, so the task went as it was typed. The places looked in are ' +
                      (withheld ? "" : "this folder's .pi/skills and .agents/skills, ") +
                      "your agent folder's skills, and your home's .agents/skills and .pi/skills; " +
                      "a skills folder that is a symbol link is not followed here." +
                      (withheld ? " " + SKILLS_WITHHELD : "") +
                      "\n";
                  }
                }
                return Array.isArray(skills) ? preloadSkills(view, agentDir, skills, at, withheld) : [];
              },
              { closedIsAbsent: true },
            );
            if (blocks.length > 0) extras = { skillBlocks: blocks };
          } catch (error) {
            return refused(error instanceof Error ? error.message : String(error));
          }
        }
        // ITS NOTES, the CLI's own files by the CLI's own code, read and made as the agents' user on their machine.
        let withMemory: string[] | undefined;
        if (config.memory !== undefined && config.name !== "fork") {
          const files = await machineOf(me, context);
          if (files === undefined)
            return refused(`Cannot start agent type "${type}" with its memory — the machine this chat works on can't be reached now.`);
          const offered = offeredHere(api.registry);
          const named = (plan.tools ?? rules.host.builtinToolNames).filter((tool) => offered.has(tool));
          try {
            // The agents' user may not be the person, and napkin on that machine goes by that user's config.
            const userHome = config.memory === "user" && settings.userMemoryDir?.startsWith("vault:") ? await homeOf(files, context) : undefined;
            if (typeof userHome === "object") return refused(userHome.refusal);
            const memory = await readOn(
              files,
              dirname(dirname(rules.host.agentDir())),
              context,
              (view) => agentMemory(view, config, named, at, settings.userMemoryDir),
              userHome === undefined ? {} : { userHome },
            );
            if (plan.tools !== null) withMemory = [...new Set([...plan.tools, ...memory.toolNames])];
            if (memory.memoryBlock !== undefined) extras = { ...extras, memoryBlock: memory.memoryBlock };
          } catch (error) {
            return refused(`Cannot start agent type "${type}" with its memory — ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        // A RUN THAT STOOD FOR MISSED ONES says so at the head of its task — and says it only here, after the
        // expansion above: a scheduled task that names a skill is expanded while it still starts with "/skill:", so a
        // line put in front of it any earlier would silently cost the job its skill. The job's own prompt is untouched.
        const missedNote = (args as { missedNote?: unknown }).missedNote;
        if (typeof missedNote === "string") task = `${missedNote}\n\n${task}`;
        const machine = isolation === undefined && folder === undefined ? undefined : await machineOf(me, context);
        if (isolation !== undefined && machine === undefined)
          return refused(
            options.rules?.machine === undefined
              ? 'Isolation "worktree" is not available here: a helper works in your folder, beside you. Omit `isolation`, or use an agent type that does not ask for it.'
              : 'Cannot run with isolation: "worktree" — the machine this chat works on can\'t be reached now.',
          );
        const copy =
          machine === undefined || isolation === undefined
            ? undefined
            : await runOn(createWorktreeSteps(cwd, crypto.randomUUID().slice(0, 8), await tmpOn(machine, context)), machine, context);
        if (isolation !== undefined && copy === undefined) return refused(WORKTREE_REFUSAL);
        const worksIn = copy?.path ?? folder;

        const spawn = inner(me, "spawn");
        const asked: Record<string, unknown> = { name, task };
        const location = worksIn === undefined ? undefined : await locationOf(api.conversationId, context);
        if (folder !== undefined && JSON.stringify(location) !== checkedAt)
          return refused("This chat was moved while the folder was checked, so no agent was started. Call it again.");
        if (model !== undefined) asked.model = model;
        // THE SPAWN PAIR IS NOT OFFERED WHERE IT COULD ONLY BE REFUSED, as the CLI builds a helper's tool set: a
        // helper that may start no one (no `allowed_subagents` in its file, or at its own cap) gets the messaging
        // pair and nothing that spawns. The file's own list narrows the host's built-ins; Roam's allowlist is what
        // the helper may use at all, so the pair is taken out of that list here, at the one place it is written.
        const childDepth = depthOf(rows, me) + 1;
        const childCap = nestedMaxDepth(own === undefined ? settings.maxSubagentDepth : own.maxSubagentDepth, config.maxSubagentDepth);
        // A FORK IS THE EXCEPTION, as in the CLI (`forkCarriesSpawnPair`): it declares the pair so its request prefix
        // matches its parent's byte for byte, and the call itself is refused in words. Taking the pair out would cost
        // the cached prefix and hide the sentence a person reads.
        // A fork carries the pair only when its own caller had it (`forkCarriesSpawnPair`), so a parent that was
        // narrowed does not hand its fork a tool it never had.
        // The caller's own written list is the one that says whether it was ever offered the pair (a row's `tools`;
        // no list means it had everything, which includes them).
        const parentPair = rows[me]?.parts?.spawns ?? rows[me]?.tools?.includes(SUBAGENT_TOOL_NAMES.AGENT) ?? true;
        const maySpawn =
          (config.name === "fork" && parentPair) || (config.allowedSubagents !== undefined && childDepth < childCap);
        // A fork runs with what its caller has, as in the CLI.
        const file: HelperParts | undefined =
          config.name === "fork"
            ? rows[me]?.parts
            : {
                extensions: config.extensions,
                ...(config.excludeExtensions === undefined ? {} : { excludeExtensions: config.excludeExtensions }),
                ...(config.extSelectors === undefined ? {} : { extSelectors: config.extSelectors }),
                ...(config.disallowedTools === undefined ? {} : { disallowedTools: config.disallowedTools }),
                tools: withMemory ?? plan.tools,
                spawns: maySpawn,
              };
        const parts = file !== undefined && narrows(file) ? file : undefined;
        const has = parts === undefined ? undefined : partsOf(parts, api.registry, offeredHere(api.registry));
        if (parts !== undefined && config.name !== "fork")
          for (const warning of partWarnings(type, parts, api.registry)) rulesNow().host.warn(warning);
        // The host keeps a list of its own, by tool and by namespace (a tool behind code mode has no other name there):
        // the nearest it can say. What the helper gets is `has`, which the host asks for (`helperPartsNow`).
        if (has !== undefined) {
          const namespaces = namespacesOf(api.registry.installed());
          const names = new Set<string>();
          // A tool the model does not call and whose extension names no namespace cannot be asked for by name.
          let nameable = true;
          for (const tool of has.tools) {
            const namespace = namespaces.get(tool.name)?.name;
            const called = tool.callers === undefined || tool.callers.includes("model");
            if (!called && namespace === undefined) nameable = false;
            else names.add(!called && namespace !== undefined ? namespace : tool.name);
          }
          if (nameable) asked.tools = [...names];
        }
        if (config.name === "fork") asked.context = "fork";
        // A fork is the chat's own request over again: its instructions would cost the whole cached prompt.
        const instructions =
          config.name === "fork"
            ? undefined
            : helperInstructions(
                config,
                worksIn ?? cwd,
                worksIn === undefined || machine === undefined ? mine?.env : await envOf(machine, context, worksIn),
                parent === undefined ? undefined : rows[me]?.name,
                copy === undefined ? undefined : { path: copy.path, parentCwd: cwd },
                extras,
              );
        const starting = firstKey(me, name);
        const { scopedModels } = config;
        const turnLimit = turnLimitOf(plan.maxTurns, settings);
        firsts.set(starting, {
          type,
          agent: {
            ...(instructions === undefined ? {} : { instructions }),
            // Its conversation starts as a copy of its owner's, which may have less than this one.
            ...(has ?? (config.name === "fork" ? {} : { extensions: null, tools: null })),
            ...(turnLimit === undefined ? {} : { maxTurns: turnLimit.stopAt }),
            ...(copy === undefined || options.session !== undefined ? {} : { cwd: copy.path }),
          } as never,
          ...(scheduled === undefined ? {} : { scheduled }),
          ...(turnLimit === undefined ? {} : { turnLimit }),
          // A fork's request starts with its parent's, so it leaves out the same.
          ...((config.name === "fork" ? rows[me]?.ownInstructions === true : config.promptMode === "replace")
            ? { ownInstructions: true as const }
            : {}),
          ...(parts === undefined ? {} : { parts }),
          ...(noSkills ? { noSkills } : {}),
          ...(copy === undefined ? {} : { worktree: { ...copy, from: cwd, open: true } }),
          ...(folder === undefined ? {} : { folder }),
          ...(location === undefined ? {} : { location: { ...location, folder: worksIn! } }),
          ...(Array.isArray(scopedModels) ? { models: scopedModels } : scopedModels === false ? { models: [] } : {}),
        });
        let conversation: string | undefined;
        try {
          const made = (await spawn.execute(asked as never, withoutEagerSubmit(api) as never, context as never)) as {
            details?: { conversation?: string };
            output?: { text?: string }[];
          };
          const started = made.details?.conversation;
          if (started === undefined) return refused(made.output?.[0]?.text ?? "The agent was not started.");
          seenCopies.add(started);
          // The provider is here; whether it serves this model can only be asked now: Roam defines a model the session
          // hasn't used yet while it registers the helper that wants it.
          if (plan.model !== undefined && model !== undefined && api.models.getModel(model.provider, model.model) === undefined) {
            await change(started, { stopped: true }, undefined, context);
            await inner(me, "stop").execute({ name, archive: true } as never, api as never, context as never);
            return refused(modelMissingText(type, plan.model.named));
          }
          conversation = started;
        } finally {
          firsts.delete(starting);
          // Nobody works in the copy of an agent that wasn't started.
          if (conversation === undefined && copy !== undefined)
            await runOn(cleanupWorktreeSteps(copy.commonDir, copy, name), machine!, context);
        }
        // WHAT THE ANSWER SAYS, and it must be true. The spawn has just made this helper's carrier; the places that
        // those before it in the session have are what that carrier's own gate will count a moment from now, by
        // the same rule and from the same table — so the sentence and the wait cannot disagree, however many spawns a
        // model makes in one turn. Read in a commit, for the reason the gate is: a snapshot's document read lags.
        let queued = false;
        if (scheduled === undefined)
          await api.commit(async (tx) => {
            const mine = (await spawnsUnderWay(tx)).get(conversation!);
            queued = mine !== undefined && (await placesFull(tx, conversation!, Number(mine.id), maxConcurrent));
          }, context);
        await change(
          conversation,
          {
            parent: me,
            name,
            type,
            description: String(args.description).trim(),
            startedAt: now(),
          },
          undefined,
          context,
        );
        return answered(
          note +
            skillNote +
            spawnResultText({
              id: conversation,
              name,
              type,
              description: String(args.description).trim(),
              nested: parent !== undefined,
              queued,
              maxConcurrent,
            }),
        );
      },
    },
    {
      name: SUBAGENT_TOOL_NAMES.SEND_MESSAGE,
      description: ROAM_SEND_MESSAGE_DESCRIPTION,
      parameters: {
        type: "object",
        required: ["to", "message"],
        properties: {
          to: { type: "string", description: SEND_MESSAGE_TO_TEXT },
          message: { type: "string", description: SEND_MESSAGE_MESSAGE_TEXT },
        },
      },
      replay: "safe",
      direct: true,
      // A settled script keeps this of a call, and no details. Of a failed call it is given the arguments alone.
      subject: (args: any, outcome?: { details?: SentNote }) => {
        const key = JSON.stringify(args);
        const why = whyFailed.get(key);
        whyFailed.delete(key);
        return subjectOf(outcome?.details ?? (why === undefined ? {} : { why }));
      },
      execute: async (args: any, api: Api, outer: Context) => {
        // Before anything can change them: `subject` gets a copy of these.
        const key = JSON.stringify(args);
        whyFailed.delete(key);
        const result = await sendMessage(args, api, outer);
        const why = result.isError === true ? result.details?.why : undefined;
        if (why !== undefined) {
          whyFailed.set(key, why);
          // A call that is not a script's never asks for its own.
          if (whyFailed.size > 50) whyFailed.delete(whyFailed.keys().next().value!);
        }
        return result;
      },
    },
    {
      name: SUBAGENT_TOOL_NAMES.LIST_AGENTS,
      description: LIST_AGENTS_DESCRIPTION,
      parameters: { type: "object", properties: {} },
      replay: "safe",
      direct: true,
      execute: async (_args: any, api: Api, outer: Context) => {
        const context = await enter(api, outer);
        const records = await withLately((await recordsOf(api, String(api.conversationId), context)).filter(({ archived }) => archived !== true), api, context);
        const jobs = await jobsOf(api, context);
        const chats = await chatsOf(CHATS_SHOWN, api, context);
        return answered(
          rosterText(records, now()) +
            (jobs.length === 0 ? "" : "\n" + jobLines(jobs)) +
            (chats === undefined ? "" : "\n\n" + otherChatsText(chats)),
        );
      },
    },
    {
      name: SUBAGENT_TOOL_NAMES.TASK_STOP,
      description: TASK_STOP_DESCRIPTION,
      parameters: {
        type: "object",
        required: ["task_id"],
        properties: { task_id: { type: "string", description: TASK_STOP_TASK_ID_TEXT } },
      },
      replay: "safe",
      direct: true,
      execute: async (args: any, api: Api, outer: Context) => {
        const context = await enter(api, outer);
        const me = String(api.conversationId);
        const asked = String(args.task_id ?? "").trim();
        if (asked === "") return refused('The "task_id" field is empty; name an agent by name or id.');
        if (asked.includes("*"))
          return refused(
            "A wildcard does not stop anything: name one agent by name or id, or call TaskStop once per agent. Nothing was stopped.",
          );
        if (asked.toLowerCase() === "main" || asked.toLowerCase() === "@parent")
          return refused(
            '"' + asked + '" names no agent you can stop: TaskStop takes one agent in your subtree, by name or id. Nothing was stopped.',
          );
        const records = await recordsOf(api, me, context);
        const addressed = resolveAddress(asked, me, rows[me]?.parent, records, "stopped");
        const job = addressed.kind === "agent" ? undefined : (await jobsOf(api, context)).find(({ id, name }) => id === asked || name === asked);
        if (job !== undefined) {
          await api.commit(async (tx) => {
            delete (await tx.doc(JobsDoc, api.conversationId)).jobs[job.id];
          }, context);
          // Its task ends by itself at its next wake; where the harness can be asked, it ends now.
          await durableOf()?.abortTask(Number(job.task) as never, context).catch(() => undefined);
          return answered('Cancelled the scheduled agent "' + job.name + '" (job ' + job.id + "). An agent it started before goes on.");
        }
        if (addressed.kind !== "agent")
          return refused(
            (addressed.kind === "refused" ? addressed.message : notFoundText(asked, "stopped")) +
              notStoppableText(
                records
                  .filter(
                    (one) =>
                      one.conversation !== me && (one.run === "running" || one.run === "queued") && startedBy(me, one, records),
                  )
                  .map((one) => one.name),
              ),
          );
        const { conversation: helper, run: status = "completed" } = addressed.record;
        const target = { label: agentLabelOf(addressed.record), id: helper, owner: ownerOf(addressed.record, records) };
        // A restart runs this call again: the stop it made then is its own, however far it came.
        const call = Number((api as unknown as { taskId: unknown }).taskId);
        let stop: number | undefined;
        await api.commit(async (tx) => {
          const made = await stopAsked(tx, call);
          stop = made?.helper === helper ? made.id : undefined;
        }, context);
        if (stop === undefined) {
          if (!startedBy(me, addressed.record, records)) return refused(notYoursToStopText(target));
          if (status !== "running" && status !== "queued") return refused(notRunningText({ ...target, status }));
        }
        const copies = [helper, ...descendantsOf(rows, helper)].filter((one) => rows[one]?.worktree?.open === true);
        if (stop === undefined)
          await api.commit(async (tx) => {
            stop = await stopIn(tx, helper, call);
          }, context);
        const { state } = (await (api as any).waitForTask(stop, context)) as { state: { outcome: { result?: StopResult } } };
        const kept = state.outcome.result?.kept === true;
        const branches = copies.flatMap((conversation) => {
          const copy = rows[conversation]?.worktree;
          return copy === undefined || (!copy.open && copy.kept === undefined) ? [] : ["`" + (copy.kept ?? copy.branch) + "`"];
        });
        return answered(
          stopAcceptedText(target) +
            (branches.length === 0 ? "" : " Changes in its own copy of the repo, if any, are saved to branch " + branches.join(", ") + ".") +
            (kept ? " A question it had asked the person could not be taken back: the answer to it would start the agent again." : ""),
        );
      },
    },
  ];

  type HostTool = (name: string, args: Record<string, unknown>, context: Context) => Promise<unknown>;
  const hostTool = (api: Api): HostTool | undefined => (api as unknown as { executeTool?: HostTool }).executeTool;

  /** Why the host's own send isn't there for `me`: it is the chat's alone, and a person can switch it off. */
  const notOffered = (me: string): { readonly text: string; readonly why: string } =>
    rows[me] === undefined
      ? { text: "writing to other chats is switched off (Settings, Agent tools, Agent to agent).", why: "Writing to other chats is switched off in Settings." }
      : {
          text: 'only the chat itself writes to other chats, not an agent it started. Send it to "main" and ask for it to be passed on.',
          why: "Only the chat itself writes to other chats, not an agent it started.",
        };

  /** How many pages of the host's list are read for one answer, whatever its cursors say. */
  const MAX_CHAT_PAGES = 20;
  /**
   * The chats this one may write to, from Roam's `pi.agent-to-agent` list, until `enough` are known; `undefined` where
   * the host has no such list or refuses it (the tool is off here).
   */
  const chatsOf = async (enough: number, api: Api, context: Context): Promise<ChatList | undefined> => {
    const exec = hostTool(api);
    if (exec === undefined) return undefined;
    const chats = new Map<string, OtherChat>();
    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_CHAT_PAGES && chats.size < enough; pages++) {
      let page: { isError?: boolean; structuredOutput?: unknown };
      try {
        page = (await exec(HOST_LIST, cursor === undefined ? {} : { cursor }, context)) as typeof page;
      } catch (error) {
        if (context.abortSignal?.aborted === true) throw error;
        return undefined;
      }
      const list = page.structuredOutput as { sessions?: { session?: unknown; name?: unknown }[]; next?: unknown } | undefined;
      if (page.isError === true || !Array.isArray(list?.sessions)) return undefined;
      for (const { session, name } of list.sessions)
        if (typeof session === "string") chats.set(session, { id: session, name: typeof name === "string" ? name : "" });
      if (typeof list.next !== "string") return { chats: [...chats.values()], more: false };
      cursor = list.next;
    }
    return { chats: [...chats.values()], more: true };
  };

  /**
   * A message to another chat of the person's, on this machine: Roam's own \`pi.agent-to-agent\` send, which frames it
   * with the sender the person's page draws. A chat this host cannot reach is refused in plain words.
   */
  const sendToChat = async (asked: string, message: string, api: Api, context: Context): Promise<any> => {
    const exec = hostTool(api);
    // A name is looked up in Roam's own list; an id goes on as it is, and Roam decides whether this chat may write to it.
    const chat: ReturnType<typeof findChat> = isChatId(asked) ? { kind: "chat", id: asked } : findChat(asked, await chatsOf(1000, api, context));
    if (chat.kind === "refused") return refused(chat.message, chat.why);
    const query = chat.id;
    if (exec === undefined)
      return refused(
        'No chat on this machine matches "' + query + '": this host has no way to reach another chat from inside a tool. Nothing was delivered.',
        "Other chats can't be reached from here.",
      );
    // `steer`: into the run under way, as the CLI delivers it. Without it an answer waits until this chat's run is over,
    // and a model that keeps working for the answer never reads it.
    const result = (await exec(HOST_SEND, { session: query, message, steer: true }, context)) as {
      isError?: boolean;
      output?: { text?: string }[];
      diagnostics?: readonly { code?: string; severity?: string; message?: string }[];
    };
    if (result.isError === true) {
      const refusal = hostRefusal(result, notOffered(String(api.conversationId)));
      return refused(
        refusal.unknown
          ? `It is not known whether chat "${query}" has the message: ${refusal.text}`
          : `Nothing was delivered to chat "${query}": ${refusal.text}`,
        refusal.why,
      );
    }
    // How an answer comes back, or a chat asked to wait for one looks for it elsewhere and reports that as the answer.
    return sent(
      chatDeliveredText(chat) +
      " An answer it sends you comes as a message of its own: end your turn to wait for it. What it said last: await " +
        "tools." + HOST_ANSWER + "({ session: " + JSON.stringify(query) + " }).",
      { chat: query },
    );
  };

  // THE EXTENSION'S NAME IS THIS PACKAGE'S. Roam's own subagents plugin is on in Pi Roam (its bar, its list and each
  // helper's tab are what a person sees), and it contributes an extension of its own: the same name is refused ("the
  // extension \"pi.subagents.tasks\" is contributed twice"). The tasks and signals inside are `pc.subagents.*` too
  // (the bundle renames Roam's maker), so a stored carrier resumes under this definition and no other.
  return defineExtension({
    name: "pc.subagents.engine",
    tasks: [Anchor, Carrier, ChatFork as never, Schedule as never, wrapUp.task as never, RunReport as never, Stop as never],
    tools,
    hooks: [
      { task: "pi.tool", handlers: { beforeTool: guard, afterTool: hintOnHostTool } },
      { task: "pi.generation", handlers: {
          beforeRequest,
          afterRun: ownRunEnded,
          afterTools: wrapUp.afterTools,
          // However it ended, also stopped or failed.
          onRunEnd: async (_end: unknown, api: Api, context: Context) => {
            const me = String(api.conversationId);
            // The next run checks its folder again.
            checkedFolders.delete(me);
            await leavePlace(me, context).catch(() => undefined);
            await tellRest(me, context).catch(() => undefined);
          },
        } },
      { task: "pi.compaction", handlers: { beforeCompact } },
    ] as never,
    sections: [drawsFirst({ key: "pc_agent_types", render: () => undefined })] as never,
    wraps: [
      answersWithOurs,
      keepsShown("a2a"),
      listsSkills,
      { kind: "section", section: "codemode", wrap: drawsFirst },
      scriptsWriteOurWay,
      {
        kind: "tool",
        tool: SUBAGENT_TOOL_NAMES.AGENT,
        // Read when a request is made, after the sections: the host copies a tool's fields when it installs it.
        wrap: (tool: object) =>
          Object.defineProperties(
            { ...tool },
            {
              description: { enumerable: true, get: () => agentSpec.description },
              parameters: { enumerable: true, get: () => agentSpec.parameters },
            },
          ),
      },
    ] as never,
  });
}

export { readProviderNaming } from "@cad0p/pi-fallback-provider/providers";
export type { HostModels, PersonEnv, PersonFiles, ProjectBrings } from "../shared/index.js";
export { durableHost, envOf, homeOf, parseFrontmatter, personRules, readFolderFile, readPersonFiles } from "../shared/index.js";
export { keepPick, modelListOf, offList, readPicks, walkOf } from "./chat-profile.js";
export { piTools } from "./pi-tools.js";

function idOf(conversation: string): ConversationId {
  return Number(conversation) as ConversationId;
}

/**
 * The api Roam's spawn is given: its conversation handles take no message.
 *
 * WHAT THIS FIXES (2026-12-23, measured). Roam's spawn submits a subagent's first message itself, right after it
 * registers the agent, "so the subagent works when the call returns". That one submit is why a spawn past the cap
 * started at once while the Agent tool answered "Position: queued (max N concurrent)": the carrier's setup — the one
 * place this engine can wait for a place — was not the thing that started the run. The carrier's deliver phase sends
 * the same request (same request id, admitted once), so nothing is lost by letting it be the only sender: it delivers
 * as soon as a place frees, in the order the spawns were made, and it is a stored task, so a queued spawn survives a
 * restart. Everything else the spawn does — the anchor, the conversation, the carrier, the registration, the model
 * check — is untouched.
 */
function withoutEagerSubmit(api: Api): Api {
  const held = new WeakMap<object, object>();
  return new Proxy(api as object, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "conversation" || typeof value !== "function") return value;
      return async (id: unknown, context: Context) => {
        const handle = await (value as (of: unknown, at: Context) => Promise<object | undefined>).call(
          target,
          id,
          context,
        );
        if (handle === undefined) return undefined;
        let quiet = held.get(handle);
        if (quiet === undefined) {
          quiet = new Proxy(handle, {
            get(from, name) {
              if (name === "submit") return async () => undefined;
              return Reflect.get(from, name, from);
            },
          });
          held.set(handle, quiet);
        }
        return quiet;
      };
    },
  }) as Api;
}

/**
 * A stored task's runtime as the api of a tool call, for the Agent call a scheduled job makes: its commit answers with
 * what the change returned, where a task's own takes that for the task's next state.
 */
function scheduledCall(runtime: Api, job: string): Api {
  return new Proxy(runtime as object, {
    get(target, key) {
      if (key === "scheduled") return job;
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (change: (tx: Tx) => unknown, context: Context) => {
        let answer: unknown;
        await runtime.commit(async (tx) => {
          answer = await change(tx);
        }, context);
        return answer;
      };
    },
  }) as Api;
}

/** A model choice as pi-durable stores it. */
function modelOf(model: ModelChoice): Parameters<typeof configure>[2] {
  const thinkingLevel = model.thinking as never;
  return {
    model: { provider: model.provider, modelId: model.model },
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}

/**
 * A report's draft saying `text`: an input, or the entry written for a sender that is archived. Its last part is what
 * the helper said; the one before names the helper, and the page leaves it out by its place.
 */
function saying(draft: any, text: string): unknown {
  const said = (parts: readonly unknown[]) => [...parts.slice(0, -1), { type: "text", text }];
  if (draft.type === "input") return { ...draft, content: said(draft.content) };
  const [message, ...rest] = draft.entry.model;
  return { ...draft, entry: { ...draft.entry, model: [{ ...message, content: said(message.content) }, ...rest] } };
}

/** What a report's draft says. */
function said(draft: any): string {
  const content: { text?: string }[] = draft.type === "input" ? draft.content : draft.entry.model[0].content;
  return content.at(-1)?.text ?? "";
}

/** Whoever started conversation, nearest first. */
function above(rows: HelperRows, conversation: string): string[] {
  const parent = parentOfRow(rows, conversation);
  return parent === undefined ? [] : [parent, ...above(rows, parent)];
}

/** Every helper started below conversation. */
function below(rows: HelperRows, conversation: string): string[] {
  const own = Object.keys(rows).filter((one) => rows[one]!.parent === conversation);
  return own.flatMap((one) => [one, ...below(rows, one)]);
}

/** The parent conversation a stored row names, if any. */
function parentOfRow(rows: HelperRows, conversation: string): string | undefined {
  return rows[conversation]?.parent;
}

/** A name for a helper the caller did not name: readable, and free among this parent's helpers. */
function autoName(type: string, rows: HelperRows, parent: string, starting: (name: string) => boolean): string {
  const base = type.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "agent";
  const taken = new Set(
    Object.values(rows)
      .filter((row) => row.parent === parent && row.archived !== true && row.quiet !== true)
      .map((row) => row.name),
  );
  const free = (name: string) => !taken.has(name) && !starting(name);
  if (free(base)) return base;
  for (let at = 2; at < 1000; at++) if (free(base + "-" + at)) return base + "-" + at;
  return base + "-" + Date.now();
}

/** The entry of the newest thing conversation answered. */
async function newestAnswer(tx: Tx, conversation: ConversationId): Promise<number | undefined> {
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 20, cursor);
    const found = page.items.find((entry) => AssistantEntry.is(entry));
    if (found !== undefined) return found.id;
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

/** What a helper's owner heard last: the entry of the answer, the task of the failed run, and when (epoch milliseconds). */
type Told = { readonly answer: number; readonly failed: number; readonly at: number };

/** Whether helper was given nothing since entry `since` but the time cap's word to report. */
async function onlyCapSince(tx: Tx, conversation: ConversationId, since: number): Promise<boolean> {
  let asked = false;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 100, cursor);
    for (const entry of page.items) {
      if (entry.id <= since) return asked;
      for (const message of entry.model ?? []) {
        if (message.role !== "user") continue;
        const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        if (text !== CAP_REPORT_STEER && text !== CAP_REPORT_NOTICE) return false;
        asked = true;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return asked;
}

/** runtime, whose task sleeps on as `checkpoint` says where it would end. */
function staying(runtime: any, ms: number, checkpoint: object): any {
  return new Proxy(runtime, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return (write: (tx: Tx) => unknown, ...rest: unknown[]) =>
        target.commit(async (tx: Tx) => {
          const next = (await write(tx)) as { status?: string; outcome?: { status?: string } } | undefined;
          const ends = next?.status === "terminal" && next.outcome?.status === "completed";
          return ends ? { status: "sleeping", until: runtime.now() + ms, checkpoint } : next;
        }, ...rest);
    },
  });
}

/** How a helper's newest run failed. */
type RunFailure = { readonly reason: string; readonly detail?: string };
const runFailureOf = ({ runFailure }: { runFailure?: RunFailure }): RunFailure | undefined =>
  runFailure === undefined ? undefined : { reason: runFailure.reason, detail: runFailure.detail };

/**
 * What a message that settled as `signal` came to once nobody goes on with it. One whose run failed on its model settles
 * there and then; when another model took over, what came of it is the `newest` answer, or how the last run failed
 * (`failure`). `again`: the message was reported before, and only what came after it counts.
 */
function cameTo(signal: SettledSubmissionRecord, newest: number | undefined, failure: RunFailure | undefined, again = false): SettledSubmissionRecord {
  if (again && (failure ?? newest) !== undefined) {
    const { status: _status, answer: _answer, reason: _reason, detail: _detail, ...message } = signal as any;
    return (failure !== undefined ? { ...message, status: "unanswered", ...failure } : { ...message, status: "done", answer: newest }) as SettledSubmissionRecord;
  }
  if (signal.status === "unanswered" && signal.reason === "model_error") {
    const { reason: _reason, detail, ...message } = signal as any;
    if (failure !== undefined) return { ...signal, detail, ...failure } as SettledSubmissionRecord;
    if (newest !== undefined) return { ...message, status: "done", answer: newest } as SettledSubmissionRecord;
  }
  return signal.status === "done" && newest !== undefined && newest > signal.answer! ? ({ ...signal, answer: newest } as SettledSubmissionRecord) : signal;
}

/**
 * runtime, whose settled message is what it came to (`cameTo`), and whose report is what `words` makes of the engine's
 * own, in the commit that sends it. `after` is done once the report is sent.
 */
function answering(
  runtime: any,
  newest: number | undefined,
  failure: RunFailure | undefined,
  again: boolean,
  words: (tx: Tx, text: string, settled: SettledSubmissionRecord | undefined) => Promise<{ text: string; after(): Promise<void> }>,
): unknown {
  let settled: SettledSubmissionRecord | undefined;
  return new Proxy(runtime, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      if (key === "conversation")
        return async (...args: unknown[]) => {
          const reader = await value.apply(target, args);
          return reader === undefined
            ? undefined
            : new Proxy(reader, {
                get(from, name) {
                  const member = from[name];
                  if (typeof member !== "function") return member;
                  if (name !== "admit") return member.bind(from);
                  return async (tx: Tx, draft: object) => {
                    const { text, after } = await words(tx, said(draft), settled);
                    const sent = await member.call(from, tx, saying(draft, text));
                    await after();
                    return sent;
                  };
                },
              });
        };
      if (key !== "readSignal") return value.bind(target);
      return async (...args: unknown[]) => {
        const read = await value.apply(target, args);
        const signal = read?.kind === "value" ? read.value : undefined;
        if (signal?.status !== "done" && signal?.status !== "unanswered") return read;
        settled = cameTo(signal, newest, failure, again);
        return { ...read, value: settled };
      };
    },
  });
}
