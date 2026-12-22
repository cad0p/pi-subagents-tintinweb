/**
 * agent-types.ts — the agent type registry and the rules that pick a type from it.
 *
 * Merges embedded default agents with user-defined agents from .pi/agents/*.md, .agents/agents/*.md, and global agents.
 * User agents override defaults with the same name. Disabled agents are kept but excluded from spawning.
 *
 * A registry is a plain map the caller holds, so a host can keep one per project.
 */

import { DEFAULT_AGENTS, FORK_AGENT_CONFIG, FORK_TYPE } from "./default-agents.js";
import type { Host } from "./host.js";
import type { AgentConfig } from "./types.js";

/** `fallbackSubagent` value that disables the fallback entirely (strict dispatch). */
export const NO_FALLBACK = "none";

/**
 * The agent type an unset `fallbackSubagent` targets. Naming it explicitly is
 * equivalent to leaving the setting unset — see `resolveSpawnTypeIn`.
 */
export const IMPLICIT_FALLBACK = "general-purpose";

/**
 * Build a registry map: DEFAULT_AGENTS first (unless disabled via settings),
 * then user agents overlaid on top (same name overrides the default).
 * Pure — callers that must not disturb the process-wide registry (nested
 * delegation resolving agents from its own config root) build their own map.
 */
export function buildAgentRegistry(
  userAgents: Map<string, AgentConfig>,
  opts: { disableDefaults: boolean },
): Map<string, AgentConfig> {
  const registry = new Map<string, AgentConfig>();
  if (!opts.disableDefaults) {
    for (const [name, config] of DEFAULT_AGENTS) registry.set(name, config);
  }
  for (const [name, config] of userAgents) registry.set(name, config);
  // Reserved: set last, so neither `disableDefaults` nor a same-named file removes it (#366).
  registry.set(FORK_TYPE, FORK_AGENT_CONFIG);
  return registry;
}

/** Case-insensitive key resolution within a registry. */
function resolveKeyIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
  if (registry.has(name)) return name;
  const lower = name.toLowerCase();
  for (const key of registry.keys()) {
    if (key.toLowerCase() === lower) return key;
  }
  return undefined;
}

/** Resolve a type name case-insensitively in a registry. Returns the canonical key or undefined. */
export function resolveTypeIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
  return resolveKeyIn(registry, name);
}

/** Get the agent config for a type (case-insensitive) from a registry. */
export function getAgentConfigIn(registry: Map<string, AgentConfig>, name: string): AgentConfig | undefined {
  const key = resolveKeyIn(registry, name);
  return key ? registry.get(key) : undefined;
}

/** Check if a type is valid and enabled (case-insensitive) in a registry. */
export function isValidTypeIn(registry: Map<string, AgentConfig>, type: string): boolean {
  const key = resolveKeyIn(registry, type);
  if (!key) return false;
  return registry.get(key)?.enabled !== false;
}

/** Get all enabled type names in a registry (for spawning and tool descriptions). */
export function getAvailableTypesIn(registry: Map<string, AgentConfig>): string[] {
  return [...registry.entries()]
    .filter(([_, config]) => config.enabled !== false)
    .map(([name]) => name);
}

/**
 * Case-insensitive resolution that refuses to guess. An exact match always wins;
 * otherwise the name must match exactly one key. Two agents differing only in
 * case are reachable (`loadCustomAgents` keys by filename across three
 * directories), and picking whichever came first would silently dispatch a
 * different agent, model and tool policy than the caller meant.
 */
function resolveUnambiguousKeyIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
  if (registry.has(name)) return name;
  const lower = name.toLowerCase();
  const matches = [...registry.keys()].filter(key => key.toLowerCase() === lower);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Whether any key in the registry matches `name` case-insensitively. */
function isNameClaimed(registry: Map<string, AgentConfig>, name: string): boolean {
  const lower = name.toLowerCase();
  return [...registry.keys()].some((key) => key.toLowerCase() === lower);
}

/**
 * The canonical key for a caller-supplied name that identifies exactly one
 * ENABLED agent, or undefined. Strict by construction: no fallback, no guessing
 * between case-variants.
 */
export function resolveEnabledTypeIn(
  registry: Map<string, AgentConfig>,
  requested: unknown,
): string | undefined {
  const raw = typeof requested === "string" ? requested.trim() : "";
  if (!raw) return undefined;
  const key = resolveUnambiguousKeyIn(registry, raw);
  return key !== undefined && registry.get(key)?.enabled !== false ? key : undefined;
}

/**
 * Why `general-purpose` cannot serve as the implicit fallback, if it cannot.
 *
 * `undefined` means it can: either nothing in the registry claims the name, so
 * dispatch uses the hardcoded all-tools tier, or exactly one enabled key claims
 * it. "disabled" and "ambiguous" are the two states `resolveSpawnTypeIn` refuses,
 * the same rule a configured `fallbackSubagent` naming general-purpose follows.
 * Also for callers that spawn the type directly instead of resolving it: the
 * agent generator must refuse in both states, or it builds the hybrid of a
 * disabled file's prompt with the built-in tier's tools.
 */
export function implicitFallbackProblem(registry: Map<string, AgentConfig>): "disabled" | "ambiguous" | undefined {
  const key = resolveUnambiguousKeyIn(registry, IMPLICIT_FALLBACK);
  if (key !== undefined) return registry.get(key)?.enabled === false ? "disabled" : undefined;
  return isNameClaimed(registry, IMPLICIT_FALLBACK) ? "ambiguous" : undefined;
}

/** Outcome of resolving a caller-supplied `subagent_type` into a spawnable type. */
export type SpawnTypeResolution =
  /** Spawn this type. `fellBackFrom` is set when it isn't what the caller asked for. */
  | { ok: true; type: string; fellBackFrom?: string }
  /** Refuse the spawn and return this message to the caller. */
  | { ok: false; message: string };

/**
 * Resolve a caller-supplied agent type against a registry, applying the
 * `fallbackSubagent` policy. The single decision point for every caller-supplied
 * spawn — the Agent tool, the scheduler and cross-extension RPC — so a type that
 * fails here never reaches `runAgent`, where `getConfig` would silently
 * substitute general-purpose.
 *
 * Unknown, disabled, and case-ambiguous names are all treated the same way:
 * the caller named something that doesn't identify exactly one enabled agent.
 *
 * `fallbackSubagent` is the setting of that name; undefined keeps general-purpose.
 *
 * Pure over `registry` — callers that need fresh agent files reload before
 * calling (the Agent tool already does, per spawn). Reloading here would mean
 * importing custom-agents.ts, which imports this module.
 */
export function resolveSpawnTypeIn(
  registry: Map<string, AgentConfig>,
  requested: unknown,
  fallbackSubagent: string | undefined,
): SpawnTypeResolution {
  const raw = typeof requested === "string" ? requested.trim() : "";
  const available = () => getAvailableTypesIn(registry).join(", ") || "(none)";

  const key = resolveEnabledTypeIn(registry, raw);
  if (key !== undefined) return { ok: true, type: key };

  // A missing type follows the same policy as a wrong one rather than always
  // erroring: before this setting existed an empty type fell back like any
  // other unresolvable name, and only opting in should change that.
  const reason = raw ? `Unknown or disabled agent type: "${raw}".` : "No agent type given.";

  // Trimmed like `requested`: a padded value set programmatically would
  // otherwise be reported as a missing agent.
  const configured = typeof fallbackSubagent === "string" ? fallbackSubagent.trim() : undefined;

  if (configured !== undefined && configured.toLowerCase() === NO_FALLBACK) {
    return { ok: false, message: `${reason} Available: ${available()}.` };
  }

  if (configured !== undefined) {
    const fallbackKey = resolveUnambiguousKeyIn(registry, configured);
    // The fork is the caller itself, never a stand-in for another type.
    if (fallbackKey === FORK_TYPE) return { ok: false, message: `${reason} Available: ${available()}.` };
    if (fallbackKey === undefined || registry.get(fallbackKey)?.enabled === false) {
      // Naming the implicit default is not a misconfiguration when nothing in the
      // registry claims the name at all: an unset fallback already targets it, and
      // the permissive hardcoded tier is what that resolves to even when the
      // default agents are disabled — the case the settings row's own default
      // cycles through. A registered-but-disabled general-purpose, or a
      // case-ambiguous name, stays an error like any other: someone wrote that on
      // purpose, and quietly running the all-tools tier is what `fallbackSubagent`
      // exists to prevent. `none` is how strict dispatch is expressed.
      if (configured.toLowerCase() === IMPLICIT_FALLBACK && !isNameClaimed(registry, configured)) {
        return { ok: true, type: IMPLICIT_FALLBACK, fellBackFrom: raw };
      }
      // An explicitly configured fallback that is itself unusable is a
      // misconfiguration, not a second chance to guess — say so rather than
      // quietly dropping to general-purpose.
      return {
        ok: false,
        message:
          `${reason} The configured fallbackSubagent "${configured}" is itself ` +
          `unknown or disabled. Available: ${available()}.`,
      };
    }
    return { ok: true, type: fallbackKey, fellBackFrom: raw };
  }

  // Unset: the implicit fallback is general-purpose, held to the same rule as a
  // configured one: a registered general-purpose that is disabled, or that two
  // case-variants claim, is refused (#142). Dispatching it would build a hybrid
  // child — the file's prompt, model and memory on the built-in tier's tools and
  // extensions, and with two case-variants whichever key came first. This also
  // covers an explicit "general-purpose" request, which lands here once it fails
  // the enabled check. A name nothing claims still resolves to the hardcoded
  // all-tools tier, as it does for a configured one.
  const implicitProblem = implicitFallbackProblem(registry);
  if (implicitProblem !== undefined) {
    return {
      ok: false,
      message:
        `${reason} ${IMPLICIT_FALLBACK} is ${implicitProblem}, so it cannot serve as the fallback agent. ` +
        `Enabled agent types you can use instead: ${available()}.`,
    };
  }
  return { ok: true, type: IMPLICIT_FALLBACK, fellBackFrom: raw };
}

/**
 * Whether a configured `fallbackSubagent` names something dispatch would accept.
 *
 * Mirrors `resolveSpawnTypeIn`'s policy exactly, including the ambiguity over ALL
 * registry keys (not just the enabled ones) and the implicit default's unregistered
 * case. The settings row uses this so it cannot tell the user a value is fine while
 * dispatch refuses it, or the reverse.
 */
export function isFallbackResolvableIn(registry: Map<string, AgentConfig>, configured: string): boolean {
  const name = configured.trim();
  const key = resolveUnambiguousKeyIn(registry, name);
  if (key === FORK_TYPE) return false;
  if (key !== undefined) return registry.get(key)?.enabled !== false;
  return name.toLowerCase() === IMPLICIT_FALLBACK && !isNameClaimed(registry, name);
}

/** Tool names required for memory management. */
const MEMORY_TOOL_NAMES = ["read", "write", "edit"];

/**
 * Get memory tool names (read/write/edit) not already in the provided set.
 */
export function getMemoryToolNames(existingToolNames: Set<string>): string[] {
  return MEMORY_TOOL_NAMES.filter(n => !existingToolNames.has(n));
}

/** Tool names needed for read-only memory access. */
const READONLY_MEMORY_TOOL_NAMES = ["read"];

/**
 * Get read-only memory tool names not already in the provided set.
 */
export function getReadOnlyMemoryToolNames(existingToolNames: Set<string>): string[] {
  return READONLY_MEMORY_TOOL_NAMES.filter(n => !existingToolNames.has(n));
}

/** Get built-in tool names for a type (case-insensitive). */
export function getToolNamesForTypeIn(host: Host, registry: Map<string, AgentConfig>, type: string): string[] {
  const raw = getAgentConfigIn(registry, type);
  const config = raw?.enabled !== false ? raw : undefined;
  // `undefined` (definition omitted the field) → all built-ins; an explicit `[]`
  // (`tools: none` or a `tools:` with only `ext:` entries) → zero built-ins.
  return config?.builtinToolNames ?? [...host.builtinToolNames];
}

/** Get config for a type (case-insensitive, returns a SubagentTypeConfig-compatible object). Falls back to general-purpose. */
export function getConfigIn(host: Host, registry: Map<string, AgentConfig>, type: string): {
  displayName: string;
  description: string;
  builtinToolNames: string[];
  extensions: true | string[] | false;
  excludeExtensions?: string[];
  skills: true | string[] | false;
  promptMode: "replace" | "append";
} {
  const config = getAgentConfigIn(registry, type);
  if (config && config.enabled !== false) {
    return {
      displayName: config.displayName ?? config.name,
      description: config.description,
      builtinToolNames: config.builtinToolNames ?? host.builtinToolNames,
      extensions: config.extensions,
      excludeExtensions: config.excludeExtensions,
      skills: config.skills,
      promptMode: config.promptMode,
    };
  }

  // Fallback for unknown/disabled types — general-purpose config
  const gp = registry.get("general-purpose");
  if (gp && gp.enabled !== false) {
    return {
      displayName: gp.displayName ?? gp.name,
      description: gp.description,
      builtinToolNames: gp.builtinToolNames ?? host.builtinToolNames,
      extensions: gp.extensions,
      excludeExtensions: gp.excludeExtensions,
      skills: gp.skills,
      promptMode: gp.promptMode,
    };
  }

  // Absolute fallback (should never happen)
  return {
    displayName: "Agent",
    description: "General-purpose agent for complex, multi-step tasks",
    builtinToolNames: host.builtinToolNames,
    extensions: true,
    skills: true,
    promptMode: "append",
  };
}
