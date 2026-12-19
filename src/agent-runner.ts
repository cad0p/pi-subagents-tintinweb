/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type AssistantMessage, getCurrentSystemMessage, getCurrentSystemPrompt, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult, ModelRegistry, ScopedModel, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultPackageManager,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  type InlineExtension,
  type PackageManager,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { shortAgentId } from "./agent-id.js";
import { agentRef } from "./agent-name.js";
import { SUBAGENT_TOOL_NAMES } from "./agent-tools-text.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "./agent-types.js";
import { runInChildSessionContext } from "./child-context.js";
import { registerChildSession, releaseChildSession } from "./child-sessions.js";
import { extractText } from "./context.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { type ForkAnchor, type ForkSettings, forkCarriesSpawnPair, forkLoaderFlags, forkPrefixMismatch, forkProjection, forkRefusal } from "./fork.js";
import { livePublications, retractConstructionPublicationsSince, routedAcquireSlot, routedExtensionError, routedManagerFor, routedRoot, routedScopeBlockReason } from "./impl-route.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { availableModelsRuntime, type ModelRegistry as ModelLookupRegistry, modelRuntimeOf, resolveSpawnModel } from "./model-resolver.js";
import { createNestedSubagentTools, getMaxSubagentDepth, type NestedAgentManager, type NestedToolContext } from "./nested-tools.js";
import { parentExtensionFlags } from "./parent-cli.js";
import { buildAgentPrompt, forkIdentity, type PromptExtras } from "./prompts.js";
import { writeForkEntry, writeRoleEntry } from "./session-role.js";
import { preloadSkills } from "./skill-loader.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentConfig, EffectiveThinkingLevel, SubagentType, ThinkingLevel } from "./types.js";
import { createChildUIProxy, onChildDialogFlag } from "./ui/child-ui.js";

/** Names of tools registered by this extension that subagents must NOT inherit. */
export const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest actually
 * lists this entry. That "declares this entry" check is deliberate: our own test
 * fixtures live under this repo, whose root manifest declares `./src/index.ts`
 * as `@cad0p/pi-subagents-tintinweb`, so a looser rule would misattribute
 * every co-located file to `pi-subagents-tintinweb`.
 */
function extensionPackageName(extPath: string): string | undefined {
  // `builtin:<name>` names no file; climbing from it would read the process cwd's manifest.
  if (extPath.startsWith("builtin:")) return undefined;
  const entry = resolve(extPath);
  let dir = dirname(extPath);
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") return undefined;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => typeof e === "string" && resolve(dir, e) === entry)
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      return short.toLowerCase();
    }
    return undefined;
  }
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/**
 * The files pi's loader resolves extension `sources` to under `additionalExtensionPaths`
 * (`temporary`, as pi's `reload()` resolves them): an npm or git source to its install entry,
 * a directory package to each manifest entry, a local file to itself. No sources, no pi call.
 */
async function resolveExtensionFiles(packageManager: PackageManager, sources: string[]): Promise<Set<string>> {
  if (sources.length === 0) return new Set();
  const resolved = await packageManager.resolveExtensionSources(sources, { temporary: true });
  return new Set(resolved.extensions.filter((r) => r.enabled).map((r) => r.path));
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
    if (!isPathEntry) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/**
 * Mirror of pi's `createToolNameMatcher` (mcp-servers.js): exact names plus `*`
 * globs. `disallowed_tools` is handed to pi verbatim, so pi removes a wildcard
 * match from the registry — this side has to agree, or the prompt advertises a
 * tool pi already dropped and the scope gate would let it through.
 */
function toolNameMatcher(entries: readonly string[]): (name: string) => boolean {
  const exact = new Set(entries.filter((entry) => !entry.includes("*")));
  const patterns = entries
    .filter((entry) => entry.includes("*"))
    .map((entry) => new RegExp(`^${entry.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
  return (name) => exact.has(name) || patterns.some((pattern) => pattern.test(name));
}

/** Set once the child's tool scope is known; until then the gate admits everything. */
export type NestedCallGate = { allows?: (name: string) => boolean };

/** Name of the inline scope-gate extension; its loader path is `<inline:${SCOPE_GATE_NAME}>`. */
const SCOPE_GATE_NAME = "pi-subagents-scope";

/**
 * Inline extension that applies the subagent's tool scope to every tool call, wherever
 * it comes from.
 *
 * pi gates registration by the session's `tools:` allowlist, but keeps a registered
 * MCP tool callable through `ctx.executeTool()` whether or not the agent selected it —
 * so a codemode script could reach a tool outside its scope. Those nested calls run
 * past extensions' `tool_call` handlers only, never `agent.beforeToolCall`, and a
 * `tool_search`-activated tool reaches the model the same way. One `tool_call` handler
 * covers both.
 */
function scopeGateExtension(gate: NestedCallGate): InlineExtension {
  return {
    name: SCOPE_GATE_NAME,
    hidden: true,
    factory: (ext) => {
      // Read per call through impl-route: a child reloaded by the new code runs the live gate.
      ext.on("tool_call", (event) => {
        const reason = routedScopeBlockReason(gate, event.toolName);
        return reason === undefined ? undefined : { block: true, reason };
      });
    },
  };
}

/** Name of the inline slot-gate extension; its loader path is `<inline:${SLOT_GATE_NAME}>`. */
const SLOT_GATE_NAME = "pi-subagents-slot-gate";

/**
 * Inline extension that holds a pool member's provider request until the manager grants it a
 * concurrency slot, so `maxConcurrent` counts running turns rather than spawned agents.
 *
 * pi awaits `before_provider_request` handlers before it sends the payload, so a held request is
 * simply not sent yet. An idle request is a cache-warm replay, not a turn, and passes ungated.
 * When the run aborts the wait resolves and the request goes out on the aborted signal.
 */
export function slotGateExtension(agentId: string): InlineExtension {
  return {
    name: SLOT_GATE_NAME,
    hidden: true,
    factory: (ext) => {
      let waiting = false;
      ext.on("before_provider_request", async (_event, ctx) => {
        // One wait at a time: a request arriving behind a held one passes instead of queueing again.
        if (waiting || ctx.isIdle() || !ctx.signal) return;
        waiting = true;
        try {
          await routedAcquireSlot(agentId, ctx.signal);
        } finally {
          waiting = false;
        }
      });
    },
  };
}

const CHILD_PROMPT_SECTION_NAME = "pi-subagents-child-prompt";

/**
 * Writes an append-mode child's block as the `<subagent>` section of the prompt pi renders for the
 * child (#364). Custom sections render after pi's own, so the child's prompt is pi's prompt for its
 * session followed by the block. Set on every run: a run's prompt options start from pi's base ones.
 */
function childPromptSection(block: string): InlineExtension {
  return {
    name: CHILD_PROMPT_SECTION_NAME,
    hidden: true,
    factory: (ext) => {
      ext.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.subagent = block;
      });
    },
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/**
 * Resolve the child session's model scope from `scoped_models` frontmatter.
 *
 * undefined/true ("inherit" in frontmatter) → pi's settings scope, the
 * merged `enabledModels` list read per spawn. false → no scope; string[] → an
 * explicit list, resolved by pi.
 *
 * Delegated, not re-implemented: a pattern means what it means in pi's
 * `enabledModels` / `--models` (globs, `:thinking` suffixes, available-only
 * filtering), and delegating is the only way that survives a pi upgrade.
 * Diagnostics never fail the spawn.
 */
export async function resolveScopedModels(
  configured: true | string[] | false | undefined,
  settingsPatterns: readonly string[] | undefined,
  registry: ModelLookupRegistry,
  warn: (message: string) => void = () => {},
): Promise<ScopedModel[]> {
  const patterns = configured === undefined || configured === true
    ? settingsPatterns
    : configured === false
      ? []
      : configured;
  if (!patterns || patterns.length === 0) return [];

  // `availableModelsRuntime` hands pi's resolver the registry's availability
  // list, so a pi release that reads another runtime member, or a failing
  // registry, throws here — caught below rather than failing the spawn.
  try {
    const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(
      [...patterns],
      availableModelsRuntime(registry),
    );
    // Embeds the user's pattern: a multi-line YAML scalar would put a newline
    // into an activity name.
    for (const diagnostic of diagnostics) warn(`scoped_models: ${toSingleLine(diagnostic.message)}`);
    return scopedModels;
  } catch (err) {
    // An empty scope, never another scope (the parent's or the settings one may
    // carry the models this list excludes). Not a fence — pi reads empty as no
    // scope — but it is what an unmatched entry already produced, and
    // pi-fallback-provider finds no candidates in it.
    const reason = toSingleLine(err instanceof Error ? err.message : String(err));
    warn(`scoped_models: "${patterns.map((pattern) => toSingleLine(pattern)).join(", ")}" could not be resolved — no scope${reason ? ` (${reason})` : ""}`);
    return [];
  }
}

/**
 * Prefixes of the synthetic `end` events that carry a spawn-time diagnostic
 * through the tool-activity channel. They ride the same callback as real tool
 * events but are not tool uses; counting them inflated `toolUses` — and the
 * fleet row and header built from it — by one per warning.
 */
const DIAGNOSTIC_ACTIVITY_PREFIXES = ["scoped-models-error:", "extension-error:", "tools-error:"];

/** True for a diagnostic event masquerading as a tool activity. */
export function isDiagnosticActivity(toolName: string): boolean {
  return DIAGNOSTIC_ACTIVITY_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

/**
 * What a run takes from its parent session, read once while the caller's context is live.
 *
 * pi's `ExtensionContext` getters assert liveness against the session's `ExtensionRunner`, and a session
 * that ends is retired (`session.dispose()` → `runner.invalidate()`), after which every getter throws
 * `This extension ctx is stale after session replacement or reload.` A spawn the manager accepted must
 * start anyway: it may sit in the queue for minutes, and the parent that queued it is exactly the one
 * likely to end its turn next (#287). So everything the start needs from the parent is snapshotted here,
 * at spawn time, and the start reads these values instead of the parent's ctx.
 */
export interface ParentHandles {
  /** The parent session's own working directory: the branch's base cwd, and the config root a redirected spawn keeps. */
  cwd: string;
  /** The parent's theme, so a child's `ctx.ui.theme` reads real colors. */
  uiTheme?: Theme;
  /** The parent's project-trust decision, which the child inherits. */
  projectTrusted: boolean;
  /** The parent's registry, for model pins and the child's scope. A reference, not a copy: it outlives the session. */
  modelRegistry: ModelRegistry;
  /**
   * The section names of the parent's current system message, i.e. what its own prompt is made of.
   * A fork's loader flags follow them (#267): a parent started with `--no-skills` or with no
   * AGENTS.md must not get a child that loads them, or the child would rebuild a different prompt.
   */
  sections?: Record<string, string | null>;
  /**
   * The parent's leaf and the id of the tool call that spawns this child, captured in the tool call
   * before it awaits anything (#267). Absent when a caller spawns without one, which a fork refuses.
   */
  forkAnchor?: ForkAnchor;
  /**
   * The tools the parent session declares, which gate its `defaultActive: false` tools in the child. Snapshotted
   * because `pi` is activation-scoped too: reading it through a retired child session's `pi` throws the same
   * stale-context error as a ctx getter. Undefined when the host has no `getActiveTools`.
   */
  activeTools?: string[];
  /** The parent session's file and directory, which the child's own session nests under (none for an in-memory parent). */
  session: { file?: string; dir?: string };
}

/**
 * Snapshot the parent's contributions to a run. Call it while the caller's context is live — in the tool
 * call, never from a callback that runs after it returns.
 */
export function captureParentHandles(ctx: ExtensionContext, options: Pick<RunOptions, "inheritContext" | "pi" | "forkAnchor">): ParentHandles {
  const sessionManager = ctx.sessionManager;
  // The session file and its directory are what the child's own session nests under; a fork opens
  // that file instead of creating one.
  const file = sessionManager.getSessionFile();
  return {
    cwd: ctx.cwd,
    uiTheme: ctx.ui?.theme,
    projectTrusted: ctx.isProjectTrusted(),
    modelRegistry: ctx.modelRegistry,
    // The prompt's own sections, read off the branch the parent is about to fork: a fork's loader flags
    // are derived from them, so the child rebuilds the prompt the copied entry carries.
    sections: options.inheritContext
      ? getCurrentSystemMessage(sessionManager.buildSessionProjection().messages)?.sections
      : undefined,
    forkAnchor: options.forkAnchor,
    activeTools: options.pi.getActiveTools?.(),
    session: { file, dir: file === undefined ? undefined : sessionManager.getSessionDir() },
  };
}

/** The parent handles of a run: the caller's snapshot, else the live context a direct caller holds. */
function parentHandlesOf(ctx: ExtensionContext | undefined, options: RunOptions): ParentHandles {
  if (options.parent) return options.parent;
  if (ctx) return captureParentHandles(ctx, options);
  throw new Error("A run needs the parent's ExtensionContext or a snapshot of it (RunOptions.parent).");
}

export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /**
   * The parent session's values, snapshotted at spawn (`captureParentHandles`). The manager always sets
   * it, and then `ctx` is never read: the parent's run may have ended before this one starts (#287).
   */
  parent?: ParentHandles;
  /**
   * Settings for a record whose session file records a fork marker (#267): a crash-recovered run re-derives
   * them off the ledger, and the fork's tool set has to come back with them.
   */
  forkedSession?: boolean;
  /** Manager-assigned id; routes this run's child dialogs, extension errors, and slot gate. */
  agentId?: string;
  /**
   * The child's pi session name, applied once the session exists and before
   * `onSessionCreated`. A resume applies it only when the reopened file has no
   * name of its own, so a user's `/name` in the child always wins.
   */
  sessionName?: string;
  /** Id of the agent that spawned this one; undefined for a top-level agent. A nested child holds a pool slot like any other run. */
  parentAgentId?: string;
  model?: Model<any>;
  maxTurns?: number;
  /** Turns counted across the owner's lifecycle (every run); created by the owner, reset on resume. */
  turnBudget?: TurnBudget;
  /** Receives this lifecycle's run boundaries (start, end, settle). */
  observer?: RunObserver;
  signal?: AbortSignal;
  inheritContext?: boolean;
  /**
   * The fork point of a `fork` spawn: the parent's leaf and the spawn's own tool call,
   * captured synchronously in the tool call (#267). Copied into the parent handles, never read here.
   */
  forkAnchor?: ForkAnchor;
  thinkingLevel?: ThinkingLevel;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Worktree isolation context, set by the manager when `cwd` is a temporary
   * worktree copy of `parentCwd`. Renders a prompt directive so the agent
   * stays in the copy instead of escaping to the shared checkout.
   */
  worktree?: { path: string; parentCwd: string };
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. A nested spawn passes
   * its branch's root; a `SpawnOptions.cwd` run leaves it unset, so it loads its
   * target's config as a pi started there would (#360).
   *
   * WARNING for future callers: a `cwd` the user did not open loads that
   * directory's `.pi` extensions in this process. The manager only does that for
   * a target `cwdRoot` names, which pi's own trust rules passed.
   */
  configCwd?: string;
  /**
   * The trust-checked `cwd` target this branch runs in (#360). Set, the run is trusted
   * as a pi started in that target would be, instead of inheriting the parent's decision.
   */
  cwdRoot?: string;
  /**
   * The config root of the session that resolved this agent's type, when it differs from
   * `configCwd` (a `cwd` spawn). Relative `extensions:` paths in the agent file resolve
   * here, since the file is that session's, not the target's (#360 call 17).
   */
  typeRoot?: string;
  /**
   * The agent config to run, when the caller already resolved it from its own
   * registry. A nested spawn resolves agents from its branch's config root,
   * which is not necessarily what the process-global registry holds — passing
   * the resolved config keeps the run from silently falling back to the
   * unknown-type default (general-purpose, every tool).
   */
  agentConfig?: AgentConfig;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /**
   * Called when a child extension's dialog is parked or its queue changes. The manager writes
   * `record.dialog` from it; the record's status deliberately stays `running`.
   */
  onChildDialog?: (dialog: { since: number; title: string } | undefined) => void;
  /** The parent's theme, so a child's `ctx.ui.theme` reads real colors. */
  uiTheme?: Theme;
  /**
   * Whether a human can reach this child's parked dialogs. Only the TUI's FleetView can answer one;
   * every other host (print, JSON, RPC) must resolve them to pi's no-op values instead of parking
   * the child's await forever.
   */
  dialogsAnswerable?: boolean;
  onSessionCreated?: (session: AgentSession, lifecycle: SessionLifecycle) => void;
  /** Called with the resolved child settings before its session is built, so a failed reload can rebuild it. */
  onChildSettings?: (settings: ChildSessionSettings) => void;
  /**
   * The run's session file, reported as soon as the session manager exists: after `resolveChildSettings`
   * (the run's first await) and before the session is created, so before `onSessionCreated`. The path is
   * pi's planned one — the file itself appears with the first message — and it is undefined for an
   * in-memory run. Not synchronous with `spawn()`: a caller that needs it at spawn time awaits the
   * manager's `sessionFileOf`, which is ordered after this and never waits for the session.
   */
  onSessionFile?: (file: string | undefined) => void;
  /**
   * The owner's warning sink. Two messages take it: pi's `modelFallbackMessage` when a reopened session
   * could not restore its model and pi fell back to another one (#264), and the fork pre-flight's warning
   * when a fork starts off the model its copied prefix ran (#267). Both are one line for a notification;
   * nothing reads them back.
   */
  onModelFallback?: (message: string) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called when the session may have appended usage: a read signal, no payload. The owner reads
   * the session's own cumulative totals (`getSessionStats()`), which is what pi counts for every
   * bucket of the session file. Assistant and toolResult messages are persisted after this fires,
   * so their read accounts the previous object; the owner's settle read flushes the last one.
   */
  onUsage?: () => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * True when this resolution reopens an existing session (resume or crash
   * recovery): resolve the scope, but never apply pi's fresh-session scope
   * pivot. pi itself gates that pivot on `!hasExistingSession`; overriding a
   * restored session's model would freeze the wrong default into it.
   */
  forResume?: boolean;
  /**
   * Runtime bridge for opt-in nested delegation. Present only for agents the
   * manager spawned (a top-level run has no parent to scope children to).
   */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    /** This agent's own depth; its children spawn at depth + 1. */
    depth: number;
    /** Branch cap inherited from the spawn, else the project setting. */
    maxSubagentDepth?: number;
    /** The branch's cwd before any worktree isolation. A relative `session_dir`
     *  resolves from it, never from an ancestor's worktree. */
    rootCwd?: string;
  };
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
}

/**
 * Subscribe to a session and collect the last assistant message text, plus the
 * last assistant message itself as reported by its `message_end` event.
 * Returns `getText()` and `getLastAssistant()` getters and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  let lastAssistant: AssistantMessage | undefined;
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // message_start also fires for user and toolResult messages — resetting on
    // those would wipe assistant text already collected. Reset only when a new
    // ASSISTANT message begins, so getText() is the last assistant message's text.
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      lastAssistant = event.message;
    }
  });
  return { getText: () => text, getLastAssistant: () => lastAssistant, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). Defaults to 0 (a
 * fresh spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Two failure shapes, both keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * "aborted" is handled by the manager's abort flag / "stopped" guard, not here.
 * `observed` is the final assistant message seen via `message_end` during this
 * invocation, and it is authoritative: a context_edit can hide the failed turn
 * from session.messages, and a walk-back would then report an older turn's
 * success. The session.messages walk is only a fallback for runs that emitted no
 * assistant message_end. Bounded by `startIndex` (like the text fallback) so a
 * resume with no assistant message of its own never inherits a PRIOR turn's stop
 * reason.
 */
function finalTurnError(session: AgentSession, startIndex = 0, observed?: AssistantMessage): string | undefined {
  let final = observed;
  if (!final) {
    for (let i = session.messages.length - 1; i >= startIndex; i--) {
      const msg = session.messages[i];
      if (msg.role === "assistant") {
        final = msg;
        break;
      }
    }
  }
  if (!final) return undefined;
  if (final.stopReason === "error") {
    return final.errorMessage?.trim() || "provider error with no output";
  }
  if (final.stopReason === "length" && !extractText(final.content).trim()) {
    return "run hit the output token limit before producing any text";
  }
  return undefined;
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => session.abort();
  // An already-aborted signal never fires its event, so abort now instead of
  // letting the child run on with a signal its owner believes is dead.
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** Event hooks of one prompt. The lifecycle forwards each session event to the current prompt's hooks. */
export type SessionHooks = Pick<RunOptions, "onToolActivity" | "onTextDelta" | "onTurnEnd" | "onUsage" | "onCompaction">;

/** Turns counted across every run of one lifecycle. The owner creates it and resets it on resume. */
export interface TurnBudget {
  turns: number;
  softLimitReached: boolean;
}

/** What one settled run produced. */
export interface RunOutcome {
  text: string;
  failure?: string;
  aborted: boolean;
  steered: boolean;
}

/** Run boundaries of a session, reported to the lifecycle's owner. */
export interface RunObserver {
  runStarted(): void;
  agentEnded(): void;
  runSettled(outcome: RunOutcome): void;
}

/** What one prompt needs: its abort signal, the lifecycle's max_turns budget, its observer and its hooks. */
export interface SessionRun {
  signal?: AbortSignal;
  maxTurns?: number;
  budget?: TurnBudget;
  observer?: RunObserver;
  hooks?: SessionHooks;
}

export interface SessionPromptResult {
  text: string;
  failure?: string;
  aborted: boolean;
  steered: boolean;
}

/** One session's persistent subscription and abort forwarding, from attach to teardown. */
export interface SessionLifecycle {
  prompt(text: string, run?: SessionRun): Promise<SessionPromptResult>;
  detach(): void;
}

const lifecycles = new WeakMap<AgentSession, SessionLifecycle>();

/**
 * Attach the session's single event subscription and abort forwarder. Idempotent per session.
 * The subscription tracks run boundaries for the observer of the latest prompt, and counts turns
 * into that prompt's budget, so runs pi starts between prompts are tracked like any other.
 * The abort binding is per prompt. The current hooks receive every session event.
 */
export function attachSessionLifecycle(session: AgentSession): SessionLifecycle {
  const existing = lifecycles.get(session);
  if (existing) return existing;

  let run: SessionRun = {};
  let budget: TurnBudget = { turns: 0, softLimitReached: false };
  let inRun = false;
  let runStartLen = 0;
  let runAborted = false;
  let lastAssistant: AssistantMessage | undefined;
  let currentMessageText = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    const hooks = run.hooks;
    const maxTurns = run.maxTurns;
    const observer = run.observer;
    if (event.type === "agent_start" && !inRun) {
      inRun = true;
      runStartLen = session.messages.length;
      runAborted = false;
      lastAssistant = undefined;
      observer?.runStarted();
    }
    if (event.type === "agent_end") observer?.agentEnded();
    // pi's _startRun race: the loser's agent_settled arrives while the winner's run is live. Only an idle session settles.
    if (event.type === "agent_settled" && !session.agent.state.isStreaming) {
      inRun = false;
      observer?.runSettled({
        text: getLastAssistantText(session, runStartLen).trim(),
        failure: finalTurnError(session, runStartLen, lastAssistant),
        aborted: runAborted,
        steered: budget.softLimitReached,
      });
    }
    if (event.type === "turn_end") {
      budget.turns++;
      hooks?.onTurnEnd?.(budget.turns);
      if (maxTurns != null) {
        if (!budget.softLimitReached && budget.turns >= maxTurns) {
          budget.softLimitReached = true;
          session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
        } else if (budget.softLimitReached && budget.turns >= maxTurns + graceTurns) {
          runAborted = true;
          session.abort();
        }
      }
    }
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentMessageText += event.assistantMessageEvent.delta;
      hooks?.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
    }
    if (event.type === "tool_execution_start") {
      hooks?.onToolActivity?.({ type: "start", toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      hooks?.onToolActivity?.({ type: "end", toolName: event.toolName });
    }
    if (event.type === "message_end" && event.message.role === "assistant") lastAssistant = event.message;
    // A read after every event that can have appended usage, deliberately not gated on the entry
    // type: an entry kind this release does not know still triggers a read, which is what makes a
    // future pi bucket free. pi persists an assistant or toolResult message AFTER this listener
    // runs, so that read accounts the object announced by the previous one and the owner's settle
    // read flushes the last; compaction_end and entry_appended are emitted after their append, so
    // their read already includes it.
    if ((event.type === "message_end" && (event.message.role === "assistant" || event.message.role === "toolResult")) || event.type === "compaction_end" || event.type === "entry_appended") {
      hooks?.onUsage?.();
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      hooks?.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });

  let detachAbort = () => {};
  const lifecycle: SessionLifecycle = {
    async prompt(text, next = {}) {
      run = next;
      budget = next.budget ?? { turns: 0, softLimitReached: false };
      currentMessageText = "";
      detachAbort();
      detachAbort = forwardAbortSignal(session, next.signal);
      // Boundary for the history fallback: only assistant text produced by this prompt counts.
      const startLen = session.messages.length;
      const collector = collectResponseText(session);
      try {
        await session.prompt(text);
      } finally {
        collector.unsubscribe();
      }
      return {
        text: collector.getText().trim() || getLastAssistantText(session, startLen),
        aborted: runAborted,
        steered: budget.softLimitReached,
        failure: finalTurnError(session, startLen, collector.getLastAssistant()),
      };
    },
    detach() {
      lifecycles.delete(session);
      unsubscribe();
      detachAbort();
    },
  };
  lifecycles.set(session, lifecycle);
  return lifecycle;
}

const TEARDOWN_ABORT_TIMEOUT_MS = 5_000;

/** Abort a session, but stop waiting after `timeoutMs` so a hung run cannot block teardown. */
async function abortWithTimeout(session: AgentSession, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.abort(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run one teardown step. A failure is logged and never stops the next step. */
async function teardownStep(name: string, step: () => unknown): Promise<void> {
  try {
    await step();
  } catch (err) {
    console.warn(`[pi-subagents] child session teardown: ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * End a child session for good: abort, `session_shutdown` (reason quit), abort again if a run is
 * still streaming, then dispose. Every step is isolated and each abort is bounded by `abortTimeoutMs`.
 */
export async function teardownChildSession(session: AgentSession, abortTimeoutMs = TEARDOWN_ABORT_TIMEOUT_MS): Promise<void> {
  await teardownStep("abort", () => abortWithTimeout(session, abortTimeoutMs));
  await teardownStep("session_shutdown", () => session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }));
  if (session.isStreaming) await teardownStep("abort again", () => abortWithTimeout(session, abortTimeoutMs));
  await teardownStep("dispose", () => session.dispose());
  releaseChildSession(session.sessionManager);
  // The record this session's dialog flag was written to may already be gone: stop the hook with it.
  const unsubscribe = dialogFlagHooks.get(session);
  dialogFlagHooks.delete(session);
  unsubscribe?.();
}

/** The dialog-flag subscription of each live child session, released by its teardown. */
const dialogFlagHooks = new WeakMap<AgentSession, () => void>();

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

type AgentSessionOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;

/**
 * Resolved inputs of a child session. Plain data: the same settings build the
 * same session again, without the spawn context.
 */
export interface ChildSessionSettings {
  type: SubagentType;
  agentConfig: AgentConfig | undefined;
  effectiveCwd: string;
  configCwd: string;
  /** Where the agent file's relative `extensions:` paths resolve: the session that resolved the type (#360). */
  typeRoot: string;
  projectTrusted: boolean;
  extensions: AgentConfig["extensions"];
  excludeExtensions: string[] | undefined;
  extSelectors: string[];
  noSkills: boolean;
  systemPrompt: string;
  toolNames: string[];
  parentActiveTools: Set<string>;
  nestedTools: ToolDefinition[];
  /** The request for a session that has no messages yet; a session with messages restores its own (#264). */
  model: AgentSessionOptions["model"];
  /** The requested level for a session with no messages yet (`"off"` included); a session with messages restores its own (#264). */
  thinkingLevel: EffectiveThinkingLevel | undefined;
  scopedModels: ScopedModel[];
  parentModelRuntime: AgentSessionOptions["modelRuntime"];
  /**
   * Set when this child is a fork of its parent's session (#267): the loader flags, the tool list and
   * the identity block the fork is built from. A fork's system prompt and tool declarations are the
   * parent's, so the settings carry no prompt of their own — `systemPrompt` is empty.
   */
  fork?: ForkSettings;
  /**
   * True when the spawn pins a model and/or a thinking level that must be passed even though the
   * session has messages (#267 D6). A fork pins or restores; a normal child only ever restores (#264).
   */
  pinSelection?: boolean;
}

/**
 * Builds and binds a child session from its resolved settings: the resource
 * loader, the tool allowlist and the session. The caller owns sessionManager.
 */
export async function createChildSession(
  settings: ChildSessionSettings,
  sessionManager: SessionManager,
  options: Pick<
    RunOptions,
    "agentId" | "onToolActivity" | "parentAgentId" | "onChildDialog" | "uiTheme" | "dialogsAnswerable" | "onModelFallback"
  >,
): Promise<AgentSession> {
  const publications = livePublications();
  try {
    return await buildChildSession(settings, sessionManager, options);
  } catch (error) {
    // This construction never gets its session_start retraction. Its own loads publish nothing (they run in the open
    // token and read CHILD at the factory), but a sibling's load that outlived its construction reads ROOT and can
    // publish while this build is in flight, and this sweep is what withdraws that claim.
    retractConstructionPublicationsSince(publications);
    throw error;
  }
}

async function buildChildSession(
  settings: ChildSessionSettings,
  sessionManager: SessionManager,
  options: Pick<
    RunOptions,
    "agentId" | "onToolActivity" | "parentAgentId" | "onChildDialog" | "uiTheme" | "dialogsAnswerable" | "onModelFallback"
  >,
): Promise<AgentSession> {
  const {
    type,
    agentConfig,
    effectiveCwd,
    configCwd,
    typeRoot,
    projectTrusted,
    extensions,
    excludeExtensions,
    extSelectors,
    noSkills,
    systemPrompt,
    toolNames,
    parentActiveTools,
    nestedTools,
    model,
    thinkingLevel,
    scopedModels,
    parentModelRuntime,
    fork,
    pinSelection,
  } = settings;
  // This session's identity, recorded before its extensions load: a load that runs inside a finished construction
  // reads as root at the factory (child-context.ts), and this is what tells its session_start otherwise.
  registerChildSession(sessionManager);
  const agentDir = getAgentDir();

  // Extension loading:
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // A replace-mode agent suppresses AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — pi's
  // buildSystemPrompt() adds both after systemPromptOverride, which would defeat
  // prompt_mode: replace. An append-mode agent gets the prompt pi renders for the
  // main session, from the parent's own prompt flags (#364).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload.
  const { extNames, narrowing } = parseExtSelectors(extSelectors);
  const noExtensions = extensions === false;
  const disallowed = agentConfig?.disallowedTools?.length
    ? toolNameMatcher(agentConfig.disallowedTools)
    : undefined;

  const extensionsSpec = Array.isArray(extensions)
    ? parseExtensionsSpec(extensions, typeRoot)
    : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
  // It's only needed when we're neither loading everything without excludes
  // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  // #92: the child follows the parent's CLI `-e` paths unless the agent says
  // `extensions: false`. Identical paths dedupe, as pi's own merge does.
  const parentExtensionPaths = noExtensions ? [] : parentExtensionFlags.extensionPaths;
  const childExtensionPaths = [...new Set([...parentExtensionPaths, ...(extensionsSpec?.paths ?? [])])];
  const additionalExtensionPaths = childExtensionPaths.length > 0 ? childExtensionPaths : undefined;
  // Same inputs as the loader's own package manager, so the sources resolve as pi resolves them.
  const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
  const packageManager = new DefaultPackageManager({ cwd: configCwd, agentDir, settingsManager });
  const parentFiles = await resolveExtensionFiles(packageManager, parentExtensionPaths);
  const agentFiles = await resolveExtensionFiles(packageManager, extensionsSpec?.paths ?? []);
  const ownFiles = new Set([...parentFiles, ...agentFiles]);
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  let discoveredNames: Set<string> | undefined;
  // #92: with a parent `-e` file, the override also runs for inherit-all agents, so the discovered
  // copy of an extension the parent loaded with `-e` is dropped. Pi dedupes by realpath only; dropping
  // by canonical name is this fork's rule.
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    noExtensions || (loadAll && !hasExcludes && parentFiles.size === 0)
      ? undefined
      : (base) => {
          discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
          const parentNames = new Set(
            base.extensions.filter((e) => parentFiles.has(e.path)).flatMap((e) => extensionCanonicalNames(e.path)),
          );
          return {
            ...base,
            extensions: base.extensions.filter((e) => {
              if (e.path === `<inline:${SCOPE_GATE_NAME}>`) return true; // ours, not the agent's
              if (e.path === `<inline:${SLOT_GATE_NAME}>`) return true; // ours, not the agent's
              if (e.path === `<inline:${CHILD_PROMPT_SECTION_NAME}>`) return true; // ours, not the agent's
              const canons = extensionCanonicalNames(e.path);
              // A discovered copy yields to a loaded parent `-e` extension of the same name. Files the parent
              // or the agent names are never dropped.
              if (!ownFiles.has(e.path) && canons.some((n) => parentNames.has(n))) return false;
              if (canons.some((n) => excludeNames.has(n))) return false; // exclude wins
              return loadAll || canons.some((n) => keepNames.has(n));
            }),
          };
        };

  // That trust covers the config root (`configCwd`), not a working directory elsewhere. The session answers `ctx.isProjectTrusted()` for its own cwd, which
  // pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session keeps the
  // parent project's settings but reports its cwd as untrusted. The loader keeps the
  // trusted manager: it loads the parent project's extensions.
  const sessionSettingsManager =
    resolve(effectiveCwd) === resolve(configCwd)
      ? settingsManager
      : Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
          isProjectTrusted: () => false,
        });
  const nestedCallGate: NestedCallGate = {};

  const nestedToolNames = new Set(nestedTools.map((tool) => tool.name));

  // Extension-registered tools the subagent may use, keyed by name, read from the
  // loader's LIVE extension tool maps: extensions register tools long after load
  // (pi's MCP registers a server's tools once it connects) and `registerTool` writes
  // into the very maps this reads. The prompt override and the allowlist below take a
  // snapshot; the scope gate re-derives it per call, so a late tool is in scope from
  // the moment it exists.
  //
  // Opt-in flip: when any `ext:` selector is present, extension tools become an
  // explicit allowlist — a loaded extension not named by a selector contributes
  // no tools (its handlers still ran), and `ext:foo/bar` narrows `foo` to `bar`.
  // Tools an `ext:` selector names explicitly. Naming an extension is the agent
  // saying it wants its tools, which is the same consent `--tools` gives pi.
  const explicitlySelected = new Set<string>();
  const scopedExtensionTools = (loaded: LoadExtensionsResult): Map<string, ToolDefinition> => {
    const tools = new Map<string, ToolDefinition>();
    if (noExtensions) return tools;
    const optInActive = extNames.size > 0;
    for (const extension of loaded.extensions) {
      const canons = extensionCanonicalNames(extension.path);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const [toolName, tool] of extension.tools) {
        if (narrowed && !narrowed.has(toolName)) continue;
        tools.set(toolName, tool.definition);
        // Every tool reaching this line belongs to an extension the agent named,
        // so it is selected on purpose rather than merely loaded.
        if (optInActive) explicitlySelected.add(toolName);
      }
    }
    return tools;
  };

  // The master tool allowlist applied at session construction. pi-mono's
  // `allowedToolNames` gates registration and activates what it names, so listing the
  // exact final set here means the session is correctly scoped from the first instant.
  // Naming a tool is also how pi activates one registered `defaultActive: false` (its
  // `codemode` and `tool_search` among them), which is what a subagent wants for its
  // own scope.
  const scopedToolNames = (tools: Map<string, ToolDefinition>): string[] =>
    [...toolNames, ...tools.keys(), ...nestedToolNames].filter((t) => {
      // The orchestration tools stay stripped from every subagent — except the
      // nested ones this agent opted into, which carry the same names on purpose.
      if ((EXCLUDED_TOOL_NAMES.includes(t) && !nestedToolNames.has(t)) || disallowed?.(t)) return false;
      // Built-ins carry no definition here and are always declared; the rule is
      // about extension tools pi would leave dormant.
      if (tools.get(t)?.defaultActive !== false) return true;
      return explicitlySelected.has(t) || parentActiveTools.has(t);
    });

  // Names pi would DECLARE to the model: `direct`/`model-only` exposure only. A
  // `codemode`/`deferred` tool (pi's MCP server tools by default) stays reachable
  // through codemode and `tool_search` without being advertised.
  const declarableTools = (tools: Map<string, ToolDefinition>): string[] =>
    scopedToolNames(tools).filter((name) => {
      const exposure = tools.get(name)?.exposure ?? "direct";
      return exposure === "direct" || exposure === "model-only";
    });

  /**
   * A fork declares exactly the parent's tools, in the parent's order: it is the parent's request
   * that has to repeat byte for byte. A reopen passes none, and pi restores the loadout from the
   * copied transcript (`_restoreToolsFromTranscript`) — the loadout this spawn declared.
   */
  const forkToolNames = (): string[] | undefined => {
    if (!fork?.tools) return undefined;
    const keep = fork.tools.filter((name) =>
      (!EXCLUDED_TOOL_NAMES.includes(name) || nestedToolNames.has(name)) && !disallowed?.(name));
    // A nested tool the parent did not declare is the child's own (an agent that opted into nesting
    // under a parent that never had the pair); its declarations follow the parent's.
    return [...keep, ...[...nestedToolNames].filter((name) => !fork.tools?.includes(name))];
  };

  // An append-mode child's prompt is the one pi renders for its own session — its model, tools, rules,
  // codemode, AGENTS.md and skills — with its block as the last section. A replace-mode child's is
  // its own text. A fork's is the parent's, copied (#267).
  const appendPrompt = !fork && agentConfig?.promptMode !== "replace";
  const replacePrompt = !fork && !appendPrompt;

  const loader: DefaultResourceLoader = new DefaultResourceLoader({
    settingsManager,
    // pi's CLI hands its built-in extensions to the loader it builds; this one started
    // with none, so a `builtin:<name>` entry in `extensions:` resolved to nothing and
    // pi's MCP, codemode, and tool search were out of reach for every subagent. As
    // `builtin:` resources they load as in the main session — on by default, disabled by
    // `-builtin:<name>` in settings — and the per-agent allowlist filters them like any
    // other extension. Fresh factories per spawn: MCP state lives in the closure.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
      { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      // Under `noExtensions` the static allowlist gates the registry itself.
      ...(noExtensions ? [] : [scopeGateExtension(nestedCallGate)]),
      // Outside the `noExtensions` check: pi loads inline factories under `extensions: false` too.
      ...(options.agentId !== undefined ? [slotGateExtension(options.agentId)] : []),
      // Last, so the block follows the sections pi's built-ins write (codemode) and the prefix before it
      // is the parent's whenever the child runs the parent's model and tools.
      ...(appendPrompt ? [childPromptSection(systemPrompt)] : []),
    ],
    // Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
    // keeps all the built-ins out. Discovered extensions still follow `extensions:`.
    disabledBuiltinExtensions: parentExtensionFlags.noExtensions
      ? ["codemode", "tool-search", "mcp"]
      : parentExtensionFlags.noMcp
        ? ["mcp"]
        : undefined,
    cwd: configCwd,
    agentDir,
    // #92: under the parent's `-ne` the loader loads only the `-e` paths, as pi's CLI does.
    noExtensions: noExtensions || parentExtensionFlags.noExtensions,
    additionalExtensionPaths,
    extensionsOverride,
    // A fork's loader follows the parent's own prompt sections (#267): a parent without skills or
    // without AGENTS.md must not get a child that adds them, or the rebuilt prompt would differ.
    noSkills: fork ? fork.noSkills : noSkills || parentExtensionFlags.noSkills,
    // An agent with `skills: false` or its own preloaded list loads none of the parent's `--skill` paths either;
    // a fork mirrors the parent's flags exactly.
    additionalSkillPaths: !fork && noSkills ? [] : parentExtensionFlags.skillPaths,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: fork ? fork.noContextFiles : replacePrompt || parentExtensionFlags.noContextFiles,
    // The parent's `--system-prompt`/`--append-system-prompt`, so pi rebuilds the parent's prompt for a
    // fork and an append child. A replace child's overrides discard both.
    systemPrompt: parentExtensionFlags.systemPrompt,
    appendSystemPrompt: parentExtensionFlags.appendSystemPrompt,
    ...(replacePrompt ? {
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
    } : {}),
  });
  // Marked as a child session: the extension factory runs inside reload(), and a
  // subagent activation must not register the parent-facing tools (see
  // child-context.ts).
  await runInChildSessionContext(() => loader.reload());

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  if (agentConfig?.builtinToolNames?.length) {
    const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
    for (const name of agentConfig.builtinToolNames) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  if (hasExcludes && discoveredNames) {
    for (const name of excludeNames) {
      if (!discoveredNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  if (keepNames.size > 0 || extNames.size > 0) {
    const survivingNames = new Set(
      loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
    );
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  const extensionTools = scopedExtensionTools(loader.getExtensions());
  const allowedTools = forkToolNames() ?? scopedToolNames(extensionTools);
  const declaredTools = fork ? allowedTools : declarableTools(extensionTools);
  // The same scope, for calls that skip the allowlist: pi keeps a registered MCP tool
  // callable through `ctx.executeTool()` (a codemode script) and through `tool_search`
  // even when the agent never selected it.
  nestedCallGate.allows = (name) =>
    ((!EXCLUDED_TOOL_NAMES.includes(name) || nestedToolNames.has(name)) &&
      !disallowed?.(name) &&
      (toolNames.includes(name) || nestedToolNames.has(name) || scopedExtensionTools(loader.getExtensions()).has(name)));

  // pi restores an existing session's own selection — its branch's model and thinking level — but
  // only when the request passes neither (core/sdk.js:84-101, 121-127). #264: a session with
  // messages continues where it stopped, as `pi --session <file>` does; a session with none keeps
  // the spawn request. pi's own predicate is messages, not entries (core/sdk.js:84-85).
  const restores = sessionManager.buildSessionContext().messages.length > 0 && pinSelection !== true;
  const sessionOpts: AgentSessionOptions = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager: sessionSettingsManager,
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime }),
    ...(restores ? {} : { model }),
    scopedModels,
    // A reopened fork declares nothing: pi restores the loadout from the copied transcript.
    ...(!fork || fork.tools ? { tools: allowedTools } : {}),
    // The denylist has to reach pi as well as the allowlist math: MCP tools are
    // kept registered even when the allowlist does not name them (pi only filters
    // MCP when the allowlist mentions `mcp__`), so a `disallowed_tools: mcp__…`
    // entry would otherwise stay registered, listable by `tool_search`, and merely
    // blocked at call time by the scope gate. Excluding it here removes it from the
    // registry instead.
    ...(disallowed && { excludeTools: agentConfig?.disallowedTools }),
    ...(nestedTools.length > 0 && { customTools: nestedTools }),
    resourceLoader: loader,
  };
  if (thinkingLevel && !restores) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  const { session, modelFallbackMessage } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
  if (modelFallbackMessage) options.onModelFallback?.(modelFallbackMessage);

  // pi activates every tool its allowlist names, `codemode`/`deferred` exposure
  // included. Those must stay undeclared, as in the main session, so take back the
  // ones pi would not declare. They stay registered and re-activatable: codemode and
  // `tool_search` reach them, and the scope gate above still applies.
  // A fork's allowlist is the parent's declared set, so nothing of it is undeclared.
  const undeclared = allowedTools.filter((name) => !declaredTools.includes(name));
  if (undeclared.length > 0) {
    const keep = new Set(session.getActiveToolNames());
    for (const name of undeclared) keep.delete(name);
    session.setActiveToolsByName([...keep]);
  }

  // Bind extensions so that session_start fires and extensions can initialize
  // (e.g. loading credentials, setting up state). Tool gating already happened
  // at session construction via the `tools:` allowlist above — no separate
  // post-bind filter is needed. All ExtensionBindings fields are optional.
  const childId = options.agentId ?? "child";
  if (options.onChildDialog) dialogFlagHooks.set(session, onChildDialogFlag(childId, options.onChildDialog));
  await session.bindExtensions({
    uiContext: createChildUIProxy(childId, {
      theme: options.uiTheme,
      answerable: options.dialogsAnswerable === true,
    }),
    onError: (err) => routedExtensionError(err.extensionPath, options.agentId, options.onToolActivity),
  });

  return session;
}

/**
 * Resolves what a child session is built from (agent config, cwd, model, tools, prompt) without creating
 * the session. A recovered run rebuilds the same settings in a new process through this.
 */
export async function resolveChildSettings(
  ctx: ExtensionContext | undefined,
  type: SubagentType,
  options: RunOptions,
  parent: ParentHandles = parentHandlesOf(ctx, options),
): Promise<ChildSessionSettings> {
  const resolvedConfig = options.agentConfig;
  const agentConfig = resolvedConfig ?? getAgentConfig(type);
  // Every derived field comes from the same config: a nested spawn resolves the
  // agent from its branch's config root, and re-deriving tools or extension
  // policy from the process-global registry would run a different agent than the
  // one the caller validated (all built-ins, general-purpose's extensions).
  const config = resolvedConfig
    ? {
        displayName: resolvedConfig.displayName ?? resolvedConfig.name,
        description: resolvedConfig.description,
        builtinToolNames: resolvedConfig.builtinToolNames ?? [...BUILTIN_TOOL_NAMES],
        extensions: resolvedConfig.extensions,
        excludeExtensions: resolvedConfig.excludeExtensions,
        skills: resolvedConfig.skills,
        promptMode: resolvedConfig.promptMode,
      }
    : getConfig(type);

  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = options.cwd ?? parent.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd. They differ for a nested
  // spawn whose branch root is elsewhere (a worktree copy's parent branch, a `cwd` target).
  const configCwd = options.configCwd ?? effectiveCwd;

  // Every parent value comes from the handles taken at spawn, never from a live read here: a /reload
  // that lands during the prelude leaves the old ctx and pi stale (plan M1), and a queued spawn's
  // parent may have ended long before this ran (#287). The rest of runAgent uses locals only.
  // Get parent system prompt for append-mode agents
  // The child inherits the parent's project-trust decision. pi's SettingsManager
  // defaults to trusted, so without this a subagent in a project the user declined to
  // trust would load its `.pi` extensions and settings, and pi's built-in MCP would
  // start the stdio servers in its `.pi/mcp.json`.
  // A `cwd` branch passed pi's own trust rules for its target instead (#360).
  const projectTrusted = options.cwdRoot !== undefined ? true : parent.projectTrusted;
  // Tools the parent session currently declares. A `defaultActive: false` tool —
  // pi's `codemode` and `tool_search`, and anything an extension registers dormant —
  // is activated in the child only when the parent has it active or this agent names
  // its extension. Otherwise every subagent would carry codemode's tool spec, and the
  // capability that comes with it, for a user who never turned it on: "as in the main
  // session" has to mean the main session's actual tool set, not every tool that
  // happens to be loaded. Read per run: the parent's set changes with `--tools` and
  // with whatever `tool_search` activated.
  const parentActiveTools = new Set(parent.activeTools ?? options.pi.getActiveTools?.() ?? []);
  const parentModelRegistry = parent.modelRegistry;

  const env = await detectEnv(options.pi, effectiveCwd);

  // Build prompt extras (memory, skill preloading). A nested child is told the address of the agent that started
  // it; a top-level child is not, so its attribution sentence keeps naming the main session alone. The address
  // comes from the run's real parent (parentAgentId, undefined for a top-level agent) — never from
  // nestedRuntime.parentAgentId, which is this child's own id.
  const parentId = options.parentAgentId;
  const parentRecord = parentId === undefined ? undefined : options.nestedRuntime?.manager.getRecord(parentId);
  const parentRef = parentId === undefined
    ? undefined
    : parentRecord ? agentRef(parentRecord) : shortAgentId(parentId);
  const extras: PromptExtras = { worktree: options.worktree, ...(parentRef ? { parentRef } : {}) };

  const { extensions, excludeExtensions, skills } = config;

  // Skill preloading: when skills is string[], preload their content into prompt
  if (Array.isArray(skills)) {
    const loaded = preloadSkills(skills, configCwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  let toolNames = resolvedConfig ? [...config.builtinToolNames] : getToolNamesForType(type);

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  if (agentConfig?.memory) {
    const existingNames = new Set(toolNames);
    const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
    const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = getMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = getReadOnlyMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    }
  }

  // A fork keeps the parent's system prompt and tool declarations, and carries its own identity in
  // the first user message instead (#267 D3): pi would put anything passed as an override at the head
  // of the request, which is exactly the prefix the fork exists to share.
  const fork = options.inheritContext === true;
  // A reopen of a fork rebuilds the fork it reopens, not a fresh one: nothing is forked here, and the
  // marker that made a caller reopen it also keeps the fork's tool set (#267 §6).
  const forkReopen = options.forkedSession === true;
  // The parent's declared tools, in its order: exactly what a fork declares, and what tells the nested
  // set which orchestration names it has to carry for the child's block to match (#267).
  const parentTools = parent.activeTools ?? options.pi.getActiveTools?.() ?? [];
  // The spawn pair is a declaration for every fork, spawned or reopened (#267 F1): the block has to match
  // the parent's, and the call itself is refused at execute. At spawn the parent's list is the rule; on a
  // reopen there is none — pi restores the loadout from the copied transcript.
  const spawnPair = forkReopen || (fork && forkCarriesSpawnPair(parentTools));
  const agentName = agentConfig?.name ?? type;
  const forkIdentityBlock = fork ? forkIdentity(agentName, effectiveCwd, env, parentRef) : undefined;

  // Build system prompt from agent config
  let systemPrompt = "";
  if (fork) {
    // The copied prompt is the child's prompt; nothing is built here.
  } else if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, extras);
  } else {
    // Unknown type fallback: spread the canonical general-purpose config (defensive —
    // unreachable in practice since index.ts resolves unknown types before calling runAgent).
    const fallback = DEFAULT_AGENTS.get("general-purpose");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, extras);
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = skills === false || Array.isArray(skills);

  // Nested delegation tools. The messaging pair is unconditional for a
  // manager-spawned child; the spawn pair needs the agent's `allowed_subagents`
  // and depth left on the branch. Their names collide with EXCLUDED_TOOL_NAMES by
  // design, so the scoping below re-admits them explicitly.
  const inheritedMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // A per-agent cap may only tighten the inherited one — an agent can never
  // grant itself more nesting room than the project allows.
  const effectiveMaxDepth = agentConfig?.maxSubagentDepth === undefined
    ? inheritedMaxDepth
    : Math.min(inheritedMaxDepth, agentConfig.maxSubagentDepth);
  // At (or past) the cap this agent can never spawn, so it gets no `Agent` and no
  // `TaskStop` — that is what makes maxSubagentDepth 0/1 mean "nesting off"
  // instead of "nesting always fails" — but it keeps the messaging pair: a leaf
  // still reports to its parent and still sees the roster.
  const runtime = options.nestedRuntime;
  // A fork is its caller (#366), so it may start what the caller may: any type from the main session, else
  // the caller's own `allowed_subagents`. Another fork is refused at execute.
  const spawner = fork || forkReopen
    ? parentId === undefined ? "all" : parentRecord?.childSettings?.agentConfig?.allowedSubagents
    : agentConfig?.allowedSubagents;
  const spawnable = spawner !== undefined && runtime !== undefined && runtime.depth < effectiveMaxDepth;
  const nestedContext: NestedToolContext | undefined = runtime === undefined
    ? undefined
    : {
        // Getters: a child reloaded by the new code keeps these closures, so the live root is read per call.
        // A spawn stays with the manager that owns this parent — a parent a draining activation still holds keeps
        // its spawns in that pool, so its children go with it — while the roster, addressing and every delivery
        // reach the live root, which lists the draining pools and forwards to them: a draining parent still sees
        // and reaches the agents a reload created.
        get manager() {
          return routedManagerFor({ manager: runtime.manager, pi: options.pi }, runtime.parentAgentId);
        },
        get root() {
          return routedRoot({ manager: runtime.manager, pi: options.pi }).manager;
        },
        get pi() {
          return routedRoot({ manager: runtime.manager, pi: options.pi }).pi;
        },
        parentAgentId: runtime.parentAgentId,
        depth: runtime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        ...(spawnable && spawner !== undefined ? { allowedSubagents: spawner } : {}),
        // An agent that never opted into nesting keeps the pair as a definition only — the call is
        // refused in `execute`, which is where #304 checks allowed types.
        ...(spawnPair ? { carriesSpawnPair: true } : {}),
        ...(fork || forkReopen ? { fork: true } : {}),
        extensionConfig: { extensions, excludeExtensions, extSelectors: agentConfig?.extSelectors },
        configCwd,
        ...(options.cwdRoot !== undefined ? { cwdRoot: options.cwdRoot } : {}),
      };
  const nestedTools = nestedContext === undefined ? [] : createNestedSubagentTools(nestedContext);
  // pi's settings, merged exactly as the child session's own manager merges
  // them — but deliberately a throwaway reader. It is not stored in the frozen
  // ChildSessionSettings, which freeze the scope and the tools, not the selection: a resume
  // restores its own model and level (#264) and builds fresh managers for compaction, retry and
  // every other setting rather than reusing spawn-time state forever.
  const resolutionSettings = SettingsManager.create(configCwd, getAgentDir(), { projectTrusted });

  // Child-session model scope: agent frontmatter override, else pi's settings
  // scope (`enabledModels`). The parent session's live scope is never read.
  const scopedModels = await resolveScopedModels(
    agentConfig?.scopedModels,
    resolutionSettings.getEnabledModels(),
    parentModelRegistry,
    (message) => options.onToolActivity?.({ type: "end", toolName: `scoped-models-error:${message}` }),
  );

  // Resolve model: explicit option > config.model pin > pi's startup scope
  // pivot > undefined (pi's own settings-default chain inside createAgentSession).
  // The pin goes through pi's resolver, and an unauthed provider refuses the run
  // here — before createAgentSession, so the record settles `error` with the text
  // and no session or request exists. This is the run-start refusal of the
  // synchronous callers (the Symbol.for registry and the reload hand-over); a
  // resume never reads the pin (D3, #264): pi restores the session's own model.
  let model = options.model;
  let pinThinkingLevel: ThinkingLevel | undefined;
  if (model === undefined && options.forResume !== true && agentConfig?.model) {
    // An explicit level (already a spawn option or the agent's `thinking:`) beats the
    // pin's `:suffix`, exactly as `--thinking` does.
    const resolved = await resolveSpawnModel(parentModelRegistry, agentConfig.model, options.thinkingLevel ?? agentConfig.thinking);
    if ("error" in resolved) throw new Error(resolved.error);
    model = resolved.model;
    pinThinkingLevel = resolved.thinkingLevel;
  }

  // Resolve thinking level: explicit option > agent config > the pin's `:suffix` >
  // a scoped entry's `:thinking` suffix > undefined (pi's per-model/default/medium chain).
  let thinkingLevel: EffectiveThinkingLevel | undefined = options.thinkingLevel ?? agentConfig?.thinking ?? pinThinkingLevel;

  // Mirror pi's startup pivot (pi 1.5+ buildSessionOptions: the saved default
  // when it is in scope, else the first scoped entry). pi keeps this in its CLI
  // rather than exporting it; the fallback chain stays delegated because an
  // empty scope passes no model at all. Fresh spawns only — a resume reopens an
  // existing session file, where pi restores the file's own model (#264).
  // A fork never takes a settings default: unpinned, it restores the parent's live selection from the
  // copied branch, which is the only selection that keeps its request on the parent's prefix (§5).
  if (!fork && model === undefined && options.forResume !== true && scopedModels.length > 0) {
    const savedProvider = resolutionSettings.getDefaultProvider();
    const savedModelId = resolutionSettings.getDefaultModel();
    const savedInScope = savedProvider && savedModelId
      ? scopedModels.find((scoped) => scoped.model.provider === savedProvider && scoped.model.id === savedModelId)
      : undefined;
    const pivot = savedInScope ?? scopedModels[0];
    model = pivot.model;
    if (thinkingLevel === undefined && pivot.thinkingLevel !== undefined) {
      thinkingLevel = pivot.thinkingLevel;
    }
  }

  // ExtensionContext exposes only the ModelRegistry facade; the runtime it wraps
  // is what createAgentSession needs to keep extension-registered providers
  // (test/e2e/isolated-provider.e2e.test.ts guards the private `.runtime` reach).
  const parentModelRuntime: AgentSessionOptions["modelRuntime"] = modelRuntimeOf(parentModelRegistry);
  // What a fork is built from beyond the agent's own knobs: the parent's loader flags and tools, and the
  // identity block that opens its first prompt. A pinned fork records the model and level it changes.
  const forkSettings: ForkSettings | undefined = fork
    ? {
        ...forkLoaderFlags(parent.sections),
        // The parent's declared tools, in its order. The nested pair this child provides carries the same
        // names the parent declared, so the list is the parent's own.
        tools: parentTools,
        identity: forkIdentityBlock,
      }
    : undefined;
  const settings: ChildSessionSettings = {
    type,
    agentConfig,
    ...(fork ? { fork: forkSettings } : {}),
    // A pinned fork passes its pins even though the session has messages, and records each one it
    // changes; an unpinned one passes none and pi restores the branch's own (#267 D6).
    ...(fork && (model !== undefined || thinkingLevel !== undefined) ? { pinSelection: true } : {}),
    effectiveCwd,
    configCwd,
    typeRoot: options.typeRoot ?? configCwd,
    projectTrusted,
    extensions,
    excludeExtensions,
    extSelectors: agentConfig?.extSelectors ?? [],
    noSkills,
    systemPrompt,
    toolNames,
    parentActiveTools,
    nestedTools,
    model,
    thinkingLevel,
    scopedModels,
    parentModelRuntime,
  };
  return settings;
}

/** What the fork pre-flight reads off the session it just built. */
export interface ForkPreflightSubject {
  /** The session's projected messages: the copied prefix, as pi will send it. */
  messages: readonly { role: string }[];
  /** The prompt pi rebuilds for this child from its loader and tools. */
  systemPrompt: string;
  /** The tools pi declares to the model, in order. */
  getActiveToolNames(): string[];
  /** The model the child will call: its identity, and its mid-conversation system-message support. */
  model?: { provider?: string; id?: string; compat?: unknown };
}

/** What a fork's spawn takes from the parent's session file. */
interface ForkTarget {
  /** The manager that now IS the child's session. */
  manager: SessionManager;
  /** The parent's file, named in the fork marker. */
  parentSession: string;
  /** The entry the copy ends at. */
  forkPointId: string;
  /** What the copied branch last recorded, i.e. what pi restores for an unpinned child. */
  copiedSelection: { model: { provider: string; modelId: string } | null; thinkingLevel: string };
}

/**
 * pi's own fork of the parent's file, opened at the fork point captured in the spawn's tool call.
 * An in-memory parent has no file and a spawn with no captured anchor has no point to cut at: both
 * are refused rather than guessed, because a fork that cannot start from the parent's bytes is not
 * the call the user made (#267 Q9, D2).
 */
function forkParentOf(
  parent: ParentHandles,
  parentSession: string | undefined,
  parentSessionDir: string | undefined,
  configuredSessionDir: string | undefined,
  cwd: string,
): ForkTarget {
  if (parentSession === undefined) throw new Error(forkRefusal("your session has no file to fork"));
  const anchor = parent.forkAnchor;
  if (anchor === undefined) throw new Error(forkRefusal("your session has no message to fork from, only the call being made now"));
  const projection = forkProjection(parentSession, configuredSessionDir ?? parentSessionDir, cwd, anchor);
  // Read before the spawn appends anything: the selection pi restores into an unpinned child.
  const { model, thinkingLevel } = projection.manager.buildSessionContext();
  return {
    manager: projection.manager,
    parentSession,
    forkPointId: projection.forkPointId,
    copiedSelection: { model, thinkingLevel },
  };
}

/**
 * Appends the selection a pinned fork changed, so the file, the footer, `sessionSelection` and a
 * later resume name the pin rather than the model it was copied from (#267 D6). A pin equal to the
 * copied selection writes nothing: the child and the parent are on one model either way.
 */
function appendForkSelection(
  sessionManager: SessionManager,
  session: AgentSession,
  copied: ForkTarget["copiedSelection"] | undefined,
): void {
  const model = session.model;
  if (model && (copied?.model?.provider !== model.provider || copied.model.modelId !== model.id)) {
    sessionManager.appendModelChange(model.provider, model.id);
  }
  if (copied !== undefined && session.thinkingLevel !== copied.thinkingLevel) {
    sessionManager.appendThinkingLevelChange(session.thinkingLevel);
  }
}

/**
 * The settings a fork's reopen uses (#267 §6): the marker in the file keeps fork mode, so the child
 * keeps the prompt it copied instead of gaining the append-mode override, the loader flags follow the
 * sections that prompt carries, and nothing is passed for the tools or the selection — pi restores
 * both from the transcript, which is the loadout the spawn declared and the selection it recorded.
 */
export function resumeForkSettings(
  settings: ChildSessionSettings,
  sections: Record<string, string | null> | undefined,
): ChildSessionSettings {
  return {
    ...settings,
    model: undefined,
    thinkingLevel: undefined,
    pinSelection: undefined,
    fork: forkLoaderFlags(sections),
  };
}

/**
 * Why this fork would not start with the parent's bytes, or undefined when it would (#267 §3).
 *
 * The system comparison is the pair pi itself diffs before a run: the replay of the copied system
 * messages against the prompt it rebuilds for this child. Equal means pi appends no patch, so the
 * copied head — the cached prefix — goes out untouched. Not equal means a patch is coming: fatal
 * where the provider rewrites the head with it, a warning where the model keeps mid-conversation
 * system messages and the patch lands after the prefix instead.
 *
 * The tool comparison is ordered, because order is part of the prefix: the last tool definition is
 * the one Anthropic marks as a cache breakpoint.
 */
export function forkPreflight(
  session: ForkPreflightSubject,
  fork: ForkSettings,
  options: {
    parentModel?: { provider: string; modelId: string } | null;
    /** The spawn moved the child to a model of its own (a `model:` pin), which forks to pay the miss. */
    pinned?: boolean;
  } = {},
): { refusal?: string; warning?: string } {
  // A child on another model than the copy cannot hit its prefix's cache whatever the prompt: a provider
  // keys its cache per model, so the checks below would protect nothing and would refuse the pinned fork
  // the design allows (§5/Q5). A pin pays that miss knowingly and says so nowhere; an unpinned fork that
  // landed elsewhere anyway — pi could not restore the copy's model, no auth for its provider — warns,
  // because nothing else would tell its owner the prefix is cold (#331 F8).
  const child = session.model;
  const parent = options.parentModel;
  if (
    parent !== undefined && parent !== null &&
    child?.provider !== undefined && child.id !== undefined &&
    (child.provider !== parent.provider || child.id !== parent.modelId)
  ) {
    if (options.pinned === true) return {};
    return {
      warning: `fork: the child runs ${child.provider}/${child.id}, not ${parent.provider}/${parent.modelId}, the model its copied prefix ran, so the provider cannot reuse that prefix's cache; the copied messages are still the fork's.`,
    };
  }
  const messages = session.messages;
  const mismatch = forkPrefixMismatch({
    replayPrompt: getCurrentSystemPrompt(messages),
    replaySections: getCurrentSystemMessage(messages)?.sections,
    rebuiltPrompt: session.systemPrompt,
    tools: session.getActiveToolNames(),
    expectedTools: fork.tools ?? session.getActiveToolNames(),
  });
  if (mismatch.tools !== undefined) return { refusal: forkRefusal(mismatch.tools) };
  if (mismatch.system === undefined) return {};
  // pi treats an unset flag as "the API's own default", so only an explicit true is a promise the head
  // stays put; anything else refuses rather than risk a rewritten prefix.
  const compat = session.model?.compat;
  const keepsMidConvoSystem =
    typeof compat === "object" && compat !== null && "supportsMidConvoSystemMessages" in compat &&
    compat.supportsMidConvoSystemMessages === true;
  if (!keepsMidConvoSystem) return { refusal: forkRefusal(mismatch.system) };
  return { warning: `fork: ${mismatch.system}, so pi appends a system message to this child's first request; the copied prefix stays byte-identical.` };
}

export async function runAgent(
  ctx: ExtensionContext | undefined,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  // Read the parent before the first await, and only from the snapshot the manager took at spawn: a
  // queued spawn starts after its parent's run may have ended, and that parent's ctx throws by then.
  // A direct caller (no snapshot) passes its own live ctx instead.
  const parent = parentHandlesOf(ctx, options);
  const parentSession = parent.session.file;
  const parentSessionDir = parent.session.dir;
  const settings = await resolveChildSettings(ctx, type, options, parent);
  const { effectiveCwd, agentConfig } = settings;
  // A relative `session_dir` resolves from the branch's cwd before any worktree
  // isolation, never from a worktree that cleanup deletes. `nestedRuntime.rootCwd`
  // is that root for a nested agent at any depth: its own `worktree.parentCwd`
  // would be its parent's worktree. For a top-level isolated spawn
  // `worktree.parentCwd` is that root — agent-manager sets it to the same
  // `baseCwd` it uses for the worktree copy. Without either, `effectiveCwd` is
  // already the agent's cwd. Read `options.nestedRuntime`, not the depth-filtered
  // `nestedRuntime` local in `resolveChildSettings`: an agent at the cap has no spawn tool,
  // but its own base still applies.
  const configuredSessionDir = resolveConfiguredSessionDir(
    agentConfig?.sessionDir,
    options.nestedRuntime?.rootCwd ?? options.worktree?.parentCwd ?? effectiveCwd,
  );
  // A subagent session is ALWAYS written to disk while it runs: a crashed or
  // killed run must leave a transcript pi's /resume can recover. Retention
  // after the run settles is the manager's decision (`persist_session`), never a
  // creation-time one.
  //
  // The exception is a host session that is itself in-memory: pi's own
  // `--no-session`, or any SDK host that built `SessionManager.inMemory`. Its
  // absence of a session file is the exact signal — an argv scan would miss the
  // SDK host and let an ephemeral session leave children on disk.
  // The same path is `parentSession`, which nests the child under its spawner.
  //
  // Without `session_dir`, the file goes in the parent session's own directory.
  // pi already resolved `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, the
  // `sessionDir` setting or `--session <file>` when it opened the parent, so the
  // parent is asked rather than those sources being re-read here. A nested
  // agent's parent is its spawner, so its child follows the spawner's directory.
  //
  // A fork (#267) is the exception to the "create a session" rule: pi's fork is a file operation, so
  // the child's manager IS the parent's session file, branched at the spawn call. The copy keeps the
  // parent's messages with their ids and gets its own fresh header, so the child's request starts
  // with the parent's bytes and the provider cache hits.
  const forkTarget = options.inheritContext === true
    ? forkParentOf(parent, parentSession, parentSessionDir, configuredSessionDir, effectiveCwd)
    : undefined;
  const sessionManager = forkTarget
    ? forkTarget.manager
    : parentSession === undefined
      ? SessionManager.inMemory(effectiveCwd)
      : SessionManager.create(
          effectiveCwd,
          configuredSessionDir ?? parentSessionDir,
          { parentSession },
        );
  // The child records its own role before anything binds to the session: a `session_start` handler
  // in a child extension reads `getEntries()` and must already see it (#310). A `custom` entry
  // yields no context message, so the child's request stays byte-identical to the main session's.
  writeRoleEntry(sessionManager, {
    id: options.agentId,
    name: options.sessionName,
    type,
    // This agent's own depth, which the manager sets on every spawn; `writeRoleEntry` reads an
    // absent one as top level unless a `parentAgentId` says otherwise.
    depth: options.nestedRuntime?.depth,
    parentAgentId: options.parentAgentId,
  });
  // The fork boundary, right after the role entry: a custom entry adds no context message, so it
  // changes no byte of the child's request, and the view, the output transcript and a reopen read it
  // to tell the copied prefix from the child's own turns.
  if (forkTarget) {
    writeForkEntry(sessionManager, { parentSession: forkTarget.parentSession, forkPointId: forkTarget.forkPointId });
  }
  options.onChildSettings?.(settings);
  // The planned file, before the session is created: a caller that reports it at spawn (the Agent tool's
  // result) reaches the manager's waiter here, one await after `spawn()` returned — after
  // `resolveChildSettings`, never after the session.
  options.onSessionFile?.(sessionManager.getSessionFile());
  const session = await createChildSession(settings, sessionManager, options);
  // A pinned fork records the selection it changed, so the file, the footer, `sessionSelection` and a
  // later resume name the pin rather than the parent's model (#267 D6). Written before the prompt and
  // after the fork marker; an unpinned fork writes neither and restores the branch's own.
  if (settings.fork && settings.pinSelection) appendForkSelection(sessionManager, session, forkTarget?.copiedSelection);

  if (settings.fork) {
    // The parent's model comes from the copied branch, so a pin that changes it can skip the
    // cache pre-flight: a different model cannot hit the parent's cache anyway (#267 §5).
    const preflight = forkPreflight(session, settings.fork, {
      parentModel: forkTarget?.copiedSelection.model,
      pinned: settings.pinSelection === true,
    });
    // The owner's warning sink, not the tool-activity channel: a diagnostic name is only ever counted or
    // skipped, so a message sent that way reached no surface (#331 F8).
    if (preflight.warning !== undefined) options.onModelFallback?.(preflight.warning);
    if (preflight.refusal !== undefined) {
      // The copy is unlinked before the refusal settles, so neither it nor the role and marker entries
      // survive in /resume: a refused fork leaves nothing behind, exactly as the static gate's refusal
      // (#304) leaves no record behind.
      await teardownChildSession(session);
      const file = sessionManager.getSessionFile();
      if (file !== undefined) rmSync(file, { force: true });
      throw new Error(preflight.refusal);
    }
  }

  // Before the lifecycle and onSessionCreated: a hook that paints the child already reads the name, and the
  // name is in memory from here (it reaches the file with the child's first prompt).
  if (options.sessionName) session.setSessionName(options.sessionName);

  const lifecycle = attachSessionLifecycle(session);
  options.onSessionCreated?.(session, lifecycle);

  // A fork child opens its first prompt with the identity block the parent's system prompt used to carry
  // (#267 §4): it sits after the cached prefix, so it changes no cached byte.
  const effectivePrompt = settings.fork?.identity ? settings.fork.identity + "\n\n" + prompt : prompt;

  const maxTurns = normalizeMaxTurns(options.maxTurns ?? agentConfig?.maxTurns ?? defaultMaxTurns);
  const result = await lifecycle.prompt(effectivePrompt, {
    signal: options.signal,
    maxTurns,
    budget: options.turnBudget,
    observer: options.observer,
    hooks: options,
  });
  return {
    responseText: result.text,
    session,
    aborted: result.aborted,
    steered: result.steered,
    failure: result.failure,
  };
}

/**
 * Send a new prompt to an existing session (resume).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: {
    onToolActivity?: (activity: ToolActivity) => void;
    onTextDelta?: (delta: string, fullText: string) => void;
    onTurnEnd?: (turnCount: number) => void;
    onUsage?: () => void;
    onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
    signal?: AbortSignal;
    /** The resumed run gets its own max_turns budget: a finished record starts over, as a fresh spawn does. */
    maxTurns?: number;
    turnBudget?: TurnBudget;
    observer?: RunObserver;
    /** Applied only when the reopened session has no name: the child's own or a user's `/name` is never overwritten. */
    sessionName?: string;
  } = {},
): Promise<{ text: string; failure?: string }> {
  if (options.sessionName && session.sessionName === undefined) session.setSessionName(options.sessionName);
  const result = await attachSessionLifecycle(session).prompt(prompt, {
    signal: options.signal,
    maxTurns: options.maxTurns,
    budget: options.turnBudget,
    observer: options.observer,
    hooks: options,
  });
  return { text: result.text, failure: result.failure };
}
