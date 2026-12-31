/**
 * settings.ts — `subagents.json`: what a file may say, what each setting is when none says it, and how the
 * global file and the project's combine.
 */

// Persistence for pi-subagents operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — the defaults for every project; changed by hand or on Pi Roam's page, never by /agents
// - Project: <cwd>/.pi/subagents.json — written by /agents → Settings, one setting at a time; overrides global on load

import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NO_FALLBACK } from "./agent-types.js";
import { MEMORY_REMOVED } from "./custom-agents.js";
import { type FleetKeyConfig, sanitizeFleetKeys } from "./fleet-keys.js";
import type { Host } from "./host.js";

export interface SubagentsSettings {
  maxConcurrent?: number;
  /** Minutes a settled run stays resumable before eviction removes its record. Integer, minimum 1. */
  evictAfterMinutes?: number;
  /**
   * 0 = unlimited — the extension's single source of truth for that convention:
   * `normalizeMaxTurns()` in turn-limit.ts treats 0 → `undefined`, and the
   * `/agents` → Settings input prompt explicitly says "0 = unlimited".
   */
  defaultMaxTurns?: number;
  graceTurns?: number;
  /**
   * Master switch for the schedule subagent feature. Defaults to `true`.
   * When `false`: the `Agent` tool's `schedule` param is stripped from the
   * tool spec at registration (zero LLM-context cost), the
   * scheduler doesn't bind to the session, and the `/agents → Scheduled jobs`
   * menu entry is hidden. Schema-level removal applies at extension load
   * (next pi session); runtime menu/runtime-fire short-circuit is immediate.
   */
  schedulingEnabled?: boolean;
  /**
   * Master switch for cross-session messaging: the decision to open a listening
   * socket at all. Defaults to `true`, and false wins over `peerInbound`.
   */
  peerMessaging?: boolean;
  /** What this session does with a frame another pi session sends it. Defaults to `"accept"`. */
  peerInbound?: "accept" | "hold" | "refuse";
  /**
   * When true, the effective model of each subagent spawn is validated
   * against `enabledModels` from pi's settings — both global
   * (`<agentDir>/settings.json`) and project-local (`<cwd>/.pi/settings.json`),
   * with project overriding global (mirrors pi's SettingsManager deep-merge).
   *
   * scopeModels guards against frontmatter-pinned models drifting out of the
   * user's allowlist. Out-of-scope handling is warning toast + the pinned model
   * runs: the agent's author/installer chose the pin, so frontmatter stays
   * authoritative. An unpinned agent needs no parallel warning path — its scope
   * pivot is already built from `enabledModels` itself.
   *
   * No-op when pi's `enabledModels` is empty or absent, or no entry resolves
   * to an available model — nothing to validate against. Defaults to false:
   * pinned models run without the out-of-scope warning.
   */
  scopeModels?: boolean;
  /** Max chars for failure preview before truncation. Defaults to 65536 (64 KiB). */
  failurePreviewMaxChars?: number;
  /**
   * When true, an unreadable or unparseable agent `.md` aborts extension load
   * instead of being skipped with a warning — pi exits, naming the file.
   *
   * Startup only, by design. Mid-session reloads (one per `Agent` call) keep
   * warning: a bad edit at 3pm should not kill the session on the next
   * unrelated spawn, where the failure would look disconnected from its cause.
   * For a checked-in `.pi/agents/`, failing at startup is the point — the
   * alternative is running a *different* agent than the file names.
   * Defaults to false.
   */
  strictAgentFiles?: boolean;
  /**
   * When true, the three built-in default agents (general-purpose, Explore, Plan)
   * are not registered at startup. User-defined agents from project/global custom
   * agent dirs are completely unaffected — only the hardcoded DEFAULT_AGENTS are suppressed.
   * Defaults to false.
   */
  disableDefaultAgents?: boolean;
  /**
   * Hard ceiling on nested subagent delegation, counted from the main session:
   * main = 0, its subagents = 1, their children = 2. Defaults to `2`; `0` or `1`
   * disables nesting project-wide. Read when a subagent session is built, so a
   * change applies to agents started after it. A per-agent `max_subagent_depth`
   * can only tighten this, never raise it.
   */
  maxSubagentDepth?: number;
  /**
   * Whether `isolation: "worktree"` may create a worktree at all. Defaults to
   * `true`. Set `false` on a repo where worktrees are too slow or too large to
   * be worth it: a requested worktree is then dropped and the agent runs in the
   * main checkout.
   *
   * The drop is deliberately silent — there is no per-result note, because the
   * setting exists for projects whose model asks for a worktree on every call,
   * where a note would be noise on every result. What keeps the orchestrator
   * from claiming a `pi-agent-*` branch anyway is that it is never told the
   * capability exists: `isolationParam` (invocation-config.ts) drops the field
   * from the tool schema, and the field carries all the prose about it.
   * Anything that reintroduces the prose elsewhere has to reintroduce a note
   * with it.
   *
   * Deliberately a downgrade rather than an error. The fail-loud rule covers
   * worktrees that *cannot* be created; this is the user declining one, and
   * throwing would reject exactly the calls that the `isolation: "off"` value
   * exists to tolerate. Enforced below the tool boundary, so it also covers the
   * scheduler and the unvalidated cross-extension RPC path.
   */
  worktreeIsolation?: boolean;
  /**
   * Agent type substituted when a caller-supplied `subagent_type` doesn't
   * resolve to exactly one enabled agent (unknown, disabled, or ambiguous by
   * case). Omitted keeps the historical `general-purpose` fallback; a type name
   * routes those calls to that agent instead; `"none"` disables the fallback so
   * dispatch fails closed with an error naming the available types.
   *
   * The boolean `false` is accepted as a spelling of `"none"`, because a boolean
   * would otherwise be dropped as the wrong type and silently leave the
   * PERMISSIVE default in place while the author believes strict dispatch is on
   * — the wrong direction to fail for this setting. Every other value is an
   * agent name, so a mistaken `"off"` fails loudly at dispatch rather than
   * meaning one thing here and another in the resolver.
   */
  fallbackSubagent?: string;
  /**
   * Whether the subagent surfaces show an estimated dollar cost next to their
   * token counts (FleetView, conversation viewer, completion notifications).
   * Defaults to `true`. Applied live.
   *
   * Rendered as `~$0.0042` — the tilde marks it as pi's reported estimate rather
   * than a billed figure, and it is omitted entirely when the model has no
   * pricing data, so a local model shows tokens and no dollars.
   *
   * Independent of what the parent session's totals count: this one is what a
   * human reads.
   */
  showCost?: boolean;
  /**
   * Whether FleetView's running rows name the model driving each agent and the
   * thinking level it is running at. Defaults to `false`.
   *
   * Off by default because the FleetView row already carries the description,
   * turns, tool uses, tokens and elapsed time, and every character it gains is
   * one the description loses on a narrow terminal. The conversation viewer shows
   * the pair either way — it has a line to itself.
   */
  showModel?: boolean;
  /**
   * FleetView's extra navigation keys — the ones that work even while the prompt holds a
   * draft. Per direction (`up`, `down`, `left`, `right`) one key or a list of keys, each
   * modifier+arrow (e.g. "shift+up", "ctrl+alt+down"); omitted directions keep the shipped
   * shift+arrow defaults. The plain arrows stay the empty-prompt keys and are not
   * configurable. Hand-edit only: there is no /agents → Settings row for it. Applied live.
   */
  fleetKeys?: FleetKeyConfig;
  /**
   * Whether each subagent is reported to the terminal as an OSC 7501 child record
   * (`subagents/<id>`) — a Program Status Protocol terminal then lists the agents
   * beside pi's own session record. Defaults to `true`. Applied live: turning it
   * off clears the records this session wrote.
   *
   * On by default because a terminal that does not implement the protocol ignores
   * the sequences, and one that does exists to show exactly this. Only the root
   * activation writes: a child session that loads this extension reports nothing.
   */
  programStatus?: boolean;
}

/**
 * What each setting is when no file sets it. `fallbackSubagent` and `fleetKeys` have no value to name
 * here: leaving them out is a meaning of its own (general-purpose; the shipped keys).
 */
export const DEFAULT_SETTINGS: Readonly<Required<Omit<SubagentsSettings, "fallbackSubagent" | "fleetKeys">>> = {
  maxConcurrent: 4,
  evictAfterMinutes: 60,
  defaultMaxTurns: 0,
  graceTurns: 5,
  schedulingEnabled: true,
  peerMessaging: true,
  peerInbound: "accept",
  scopeModels: false,
  failurePreviewMaxChars: 65536, // 64 KiB at ASCII
  strictAgentFiles: false,
  disableDefaultAgents: false,
  maxSubagentDepth: 2,
  worktreeIsolation: true,
  showCost: true,
  showModel: false,
  programStatus: true,
};

// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
export const FAILURE_PREVIEW_MAX_CHARS_CEILING = 1_048_576;

/** The smallest and the largest whole number each numeric setting may be. */
export const NUMBER_RANGES = {
  maxConcurrent: [1, 1024],
  evictAfterMinutes: [1, Number.MAX_SAFE_INTEGER],
  defaultMaxTurns: [0, 10_000],
  graceTurns: [1, 1_000],
  maxSubagentDepth: [0, 16],
  failurePreviewMaxChars: [1, FAILURE_PREVIEW_MAX_CHARS_CEILING],
} as const satisfies { readonly [key in keyof SubagentsSettings]?: readonly [number, number] };
export type NumberSetting = keyof typeof NUMBER_RANGES;

export function inRange(key: NumberSetting, value: unknown): value is number {
  const [least, most] = NUMBER_RANGES[key];
  return Number.isInteger(value) && (value as number) >= least && (value as number) <= most;
}

/** "1 to 1024", for a person; "1 or more" where there is no largest one worth naming. */
export function rangeWords(key: NumberSetting): string {
  const [least, most] = NUMBER_RANGES[key];
  return most === Number.MAX_SAFE_INTEGER ? `${least} or more` : `${least} to ${most}`;
}

/**
 * Drop fields that don't match the expected shape. Silent — garbage becomes absent, with one
 * exception: `fleetKeys` entries that fail validation warn once per dropped value
 * (see sanitizeFleetKeys), because a mistyped key binding silently falling back to shift+arrows
 * is exactly the kind of surprise the malformed-file warning below exists to prevent.
 */
function sanitize(host: Host, raw: unknown): SubagentsSettings {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: SubagentsSettings = {};
  for (const key of Object.keys(NUMBER_RANGES) as NumberSetting[]) {
    const value = r[key];
    if (inRange(key, value)) out[key] = value;
  }
  if (typeof r.schedulingEnabled === "boolean") {
    out.schedulingEnabled = r.schedulingEnabled;
  }
  if (typeof r.peerMessaging === "boolean") {
    out.peerMessaging = r.peerMessaging;
  }
  if (r.peerInbound === "accept" || r.peerInbound === "hold" || r.peerInbound === "refuse") {
    out.peerInbound = r.peerInbound;
  }
  if (typeof r.scopeModels === "boolean") {
    out.scopeModels = r.scopeModels;
  }
  if (typeof r.strictAgentFiles === "boolean") {
    out.strictAgentFiles = r.strictAgentFiles;
  }
  if (typeof r.disableDefaultAgents === "boolean") {
    out.disableDefaultAgents = r.disableDefaultAgents;
  }
  if (typeof r.worktreeIsolation === "boolean") {
    out.worktreeIsolation = r.worktreeIsolation;
  }
  if (typeof r.showCost === "boolean") {
    out.showCost = r.showCost;
  }
  if (typeof r.showModel === "boolean") {
    out.showModel = r.showModel;
  }
  if (typeof r.programStatus === "boolean") {
    out.programStatus = r.programStatus;
  }
  const fleetKeys = sanitizeFleetKeys(host, r.fleetKeys);
  if (fleetKeys) out.fleetKeys = fleetKeys;
  if (r.fallbackSubagent === false) {
    // The only non-string spelling worth accepting: a boolean would otherwise be
    // dropped, silently leaving the PERMISSIVE default in place. Every string is
    // an agent name except the `none` sentinel, which the resolver recognizes —
    // so a mistaken "off" fails loudly at dispatch instead of meaning something
    // different here than it does there.
    out.fallbackSubagent = NO_FALLBACK;
  } else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
    out.fallbackSubagent = r.fallbackSubagent.trim();
  }
  return out;
}

function globalPath(host: Host): string {
  return join(host.agentDir(), "subagents.json");
}

function projectPath(cwd: string): string {
  return join(cwd, ".pi", "subagents.json");
}

/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be parsed is reported so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(host: Host, path: string): SubagentsSettings {
  // Through the host's view (HostFiles): the person's settings may be on a machine this process cannot open, and a
  // file that is absent is `null` rather than an error.
  const text = host.files.read(path);
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed?.userMemoryDir !== undefined) host.warn(`Ignoring removed setting "userMemoryDir" in ${path} — ${MEMORY_REMOVED}`);
    return sanitize(host, parsed);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    host.warn(`Ignoring malformed settings at ${path}: ${reason}`);
    return {};
  }
}

/** Load merged settings: global provides defaults, project overrides. A setting no file names stays absent (`DEFAULT_SETTINGS`). */
export function loadSettings(host: Host, cwd: string): SubagentsSettings {
  return { ...readSettingsFile(host, globalPath(host)), ...readSettingsFile(host, projectPath(cwd)) };
}

/**
 * The rows of /agents → Settings that count outside a terminal, for a page that shows both files (`settingText` changes
 * one). The others are about pi's own list of agents, its start and its check of a pinned model.
 */
export const SETTING_KEYS = [
  "maxConcurrent",
  "maxSubagentDepth",
  "defaultMaxTurns",
  "graceTurns",
  "schedulingEnabled",
  "worktreeIsolation",
  "disableDefaultAgents",
  "fallbackSubagent",
  "showCost",
  "failurePreviewMaxChars",
] as const satisfies readonly (keyof SubagentsSettings)[];
export type SettingKey = (typeof SETTING_KEYS)[number];

/** Where the two files are, and what each says by itself. */
export function settingsFiles(host: Host, cwd: string): Record<"global" | "project", { readonly path: string; readonly says: SubagentsSettings }> {
  const file = (path: string) => ({ path, says: readSettingsFile(host, path) });
  return { global: file(globalPath(host)), project: file(projectPath(cwd)) };
}

/** A page's words for a setting as `settingText` takes it: digits, "true" or "false", a name; undefined takes it out. */
export function settingPatch(key: SettingKey, words: string | undefined): SubagentsSettings {
  if (words === undefined) return { [key]: undefined };
  if (key === "fallbackSubagent") return { [key]: words.trim() };
  if (typeof DEFAULT_SETTINGS[key] === "number") return { [key]: /^\d+$/.test(words) ? Number(words) : Number.NaN };
  return { [key]: words === "true" ? true : words === "false" ? false : words };
}

/**
 * A settings file's text with the named settings set, or taken out (undefined); `text` is null where there is no file.
 * Every other key stays, also one nobody knows. Throws, in words for the person, where the file isn't a JSON object or
 * the loader would drop a value.
 */
export function settingText(host: Host, text: string | null, patch: SubagentsSettings): string {
  let file: unknown;
  try {
    // 1e999 is read as Infinity, which JSON can't say again: it would come back as null.
    const kept = (_key: string, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("too large");
      return value;
    };
    file = text === null || text.trim() === "" ? {} : JSON.parse(text, kept);
  } catch {
    throw new Error("The settings file isn't valid JSON, so it isn't changed here. Put it right in the terminal.");
  }
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new Error("The settings file isn't a list of settings, so it isn't changed here.");
  const next = new Map(Object.entries(file));
  const taken = sanitize(host, patch);
  for (const key of Object.keys(patch) as (keyof SubagentsSettings)[]) {
    if (patch[key] === undefined) next.delete(key);
    else if (taken[key] === undefined) throw new Error("This value can't be used here.");
    else next.set(key, taken[key]);
  }
  const indent = /^\s*\{\r?\n([ \t]+)"/.exec(text ?? "")?.[1] ?? 2;
  return JSON.stringify(Object.fromEntries(next), null, indent) + (text === null || text.endsWith("\n") ? "\n" : "");
}

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The new text comes in one step, so a full disk or a second save at the same moment never leaves half a file. */
function replaceFile(path: string, text: string, there: boolean): void {
  const beside = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(beside, text, { encoding: "utf-8", flush: true });
    if (there) chmodSync(beside, statSync(path).mode);
    renameSync(beside, path);
  } finally {
    rmSync(beside, { force: true });
  }
}

/**
 * Change the named settings in the project's file; what else it says stays, so a setting the person never touched keeps
 * following the global file and the defaults. Returns `false` when that failed, also for a file that can't be read or
 * isn't JSON, which is left as it is: the caller says so, since the change then lasts only for this session.
 */
export function saveSettings(host: Host, patch: SubagentsSettings, cwd: string): boolean {
  const path = projectPath(cwd);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const old = textOf(path);
    replaceFile(old === null ? path : realpathSync(path), settingText(host, old, patch), old !== null);
    return true;
  } catch {
    return false;
  }
}
