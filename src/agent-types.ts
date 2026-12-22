/**
 * agent-types.ts — the pi CLI's agent registry: the one map this process spawns from and the two settings that
 * shape it, over the rules in `shared/agent-types.ts`. The `...In` functions take another registry, for a nested
 * branch that resolves its agents from its own config root.
 */

import { piHost } from "./pi-host.js";
import * as rules from "./shared/agent-types.js";
import { FORK_TYPE } from "./shared/default-agents.js";
import { DEFAULT_SETTINGS } from "./shared/settings.js";
import type { AgentConfig } from "./shared/types.js";

export {
  getAgentConfigIn,
  getAvailableTypesIn,
  getMemoryToolNames,
  getReadOnlyMemoryToolNames,
  IMPLICIT_FALLBACK,
  isFallbackResolvableIn,
  isValidTypeIn,
  NO_FALLBACK,
  resolveEnabledTypeIn,
  resolveTypeIn,
  type SpawnTypeResolution,
} from "./shared/agent-types.js";

/** All known built-in tool names. */
export const BUILTIN_TOOL_NAMES: string[] = piHost.builtinToolNames;

/** Unified runtime registry of all agents (defaults + user-defined). */
const agents = new Map<string, AgentConfig>();

/** When true, DEFAULT_AGENTS are skipped during registration. */
let disableDefaults = DEFAULT_SETTINGS.disableDefaultAgents;

/** Check whether default agents are disabled. */
export function isDefaultsDisabled(): boolean { return disableDefaults; }

/** Set whether default agents are disabled. */
export function setDefaultsDisabled(b: boolean): void { disableDefaults = b; }

/**
 * Agent type substituted when a caller-supplied `subagent_type` doesn't resolve
 * to exactly one enabled agent. `undefined` keeps the historical behavior
 * (general-purpose); `NO_FALLBACK` makes dispatch fail closed. Set from
 * `subagents.json` (`fallbackSubagent`).
 *
 * Module state rather than an index.ts closure because every caller-supplied
 * spawn path needs it — the Agent tool, the scheduler, and cross-extension RPC.
 */
let fallbackSubagent: string | undefined;

/** Get the configured fallback agent type. undefined = general-purpose. */
export function getFallbackSubagent(): string | undefined { return fallbackSubagent; }

/** Set the configured fallback agent type. undefined = general-purpose. */
export function setFallbackSubagent(v: string | undefined): void { fallbackSubagent = v; }

/** `buildAgentRegistry` with this process's `disableDefaultAgents`. */
export function buildAgentRegistry(userAgents: Map<string, AgentConfig>): Map<string, AgentConfig> {
  return rules.buildAgentRegistry(userAgents, { disableDefaults });
}

/**
 * Register agents into the unified registry.
 * Starts with DEFAULT_AGENTS, then overlays user agents (overrides defaults with same name).
 * Disabled agents (enabled === false) are kept in the registry but excluded from spawning.
 */
export function registerAgents(userAgents: Map<string, AgentConfig>): void {
  agents.clear();
  for (const [name, config] of buildAgentRegistry(userAgents)) {
    agents.set(name, config);
  }
}

/** Resolve a type name case-insensitively. Returns the canonical key or undefined. */
export function resolveType(name: string): string | undefined {
  return rules.resolveTypeIn(agents, name);
}

/** Get the agent config for a type (case-insensitive). */
export function getAgentConfig(name: string): AgentConfig | undefined {
  return rules.getAgentConfigIn(agents, name);
}

/** Get all enabled type names (for spawning and tool descriptions). */
export function getAvailableTypes(): string[] {
  return rules.getAvailableTypesIn(agents);
}

/**
 * The enabled types a user picks by name: a main-session profile, the fallback agent. The fork is
 * only a spawn type — it is the caller itself — so it is not one of them.
 */
export function getSelectableTypes(): string[] {
  return getAvailableTypes().filter((name) => name !== FORK_TYPE);
}

/** Get all type names including disabled (for the `/agents` list). The reserved fork has no file to manage. */
export function getAllTypes(): string[] {
  return [...agents.keys()].filter((name) => name !== FORK_TYPE);
}

/** Get names of default agents currently in the registry. */
export function getDefaultAgentNames(): string[] {
  return [...agents.entries()]
    .filter(([_, config]) => config.isDefault === true)
    .map(([name]) => name);
}

/** Get names of user-defined agents (non-defaults) currently in the registry. */
export function getUserAgentNames(): string[] {
  return [...agents.entries()]
    .filter(([_, config]) => config.isDefault !== true)
    .map(([name]) => name);
}

/** Check if a type is valid and enabled (case-insensitive). */
export function isValidType(type: string): boolean {
  return rules.isValidTypeIn(agents, type);
}

/** `resolveEnabledTypeIn` on the process registry: the `/agent <type>` lookup. */
export function resolveEnabledType(requested: unknown): string | undefined {
  const key = rules.resolveEnabledTypeIn(agents, requested);
  return key === FORK_TYPE ? undefined : key;
}

/** Why `general-purpose` cannot serve as the implicit fallback, if it cannot; the process registry by default. */
export function implicitFallbackProblem(registry: Map<string, AgentConfig> = agents): "disabled" | "ambiguous" | undefined {
  return rules.implicitFallbackProblem(registry);
}

/** Resolve a caller-supplied agent type against a registry, with this process's `fallbackSubagent`. */
export function resolveSpawnTypeIn(registry: Map<string, AgentConfig>, requested: unknown): rules.SpawnTypeResolution {
  return rules.resolveSpawnTypeIn(registry, requested, fallbackSubagent);
}

/** Resolve a caller-supplied agent type against the process-wide registry. */
export function resolveSpawnType(requested: unknown): rules.SpawnTypeResolution {
  return resolveSpawnTypeIn(agents, requested);
}

/** Whether a configured fallback resolves, against the process-wide registry. */
export function isFallbackResolvable(configured: string): boolean {
  return rules.isFallbackResolvableIn(agents, configured);
}

/** Get built-in tool names for a type (case-insensitive). */
export function getToolNamesForType(type: string): string[] {
  return rules.getToolNamesForTypeIn(piHost, agents, type);
}

/** Get config for a type (case-insensitive). Falls back to general-purpose. */
export function getConfig(type: string): ReturnType<typeof rules.getConfigIn> {
  return rules.getConfigIn(piHost, agents, type);
}

// Seed the defaults at module load so consumers that run before the extension's
// init (direct store use, tools) see the same registry production uses;
// registerAgents() re-seeds on every explicit call.
registerAgents(new Map());
