/**
 * settings.ts — `subagents.json` in the pi CLI: the shared loader (`shared/settings.ts`) on pi's agent folder,
 * applied to this process and reported to the `/agents` menu.
 */

import type { FleetKeyConfig } from "./fleet-keys.js";
import { piHost } from "./pi-host.js";
import { IMPLICIT_FALLBACK } from "./shared/agent-types.js";
import { DEFAULT_SETTINGS, loadSettings as loadSharedSettings, type SubagentsSettings, saveSettings as saveSharedSettings } from "./shared/settings.js";

export { FAILURE_PREVIEW_MAX_CHARS_CEILING, inRange, NUMBER_RANGES, type NumberSetting, rangeWords, type SubagentsSettings } from "./shared/settings.js";

/** Shipped default for `showCost`: a file that omits the key applies nothing. */
export const DEFAULT_SHOW_COST = DEFAULT_SETTINGS.showCost;

/** What the last load of a folder's settings complained about: they are read several times at a start, and a problem is shown once. */
const warnedLastLoad = new Map<string, Set<string>>();

/** Load merged settings: global provides defaults, project overrides. */
export function loadSettings(cwd: string = process.cwd()): SubagentsSettings {
  const before = warnedLastLoad.get(cwd);
  const now = new Set<string>();
  warnedLastLoad.set(cwd, now);
  const warn = (message: string) => {
    now.add(message);
    if (!before?.has(message)) piHost.warn(message);
  };
  return loadSharedSettings({ ...piHost, warn }, cwd);
}

/** Change the named settings in the project's file. Returns `false` when that failed. */
export function saveSettings(patch: SubagentsSettings, cwd: string = process.cwd()): boolean {
  return saveSharedSettings(piHost, patch, cwd);
}

/**
 * What the `fallbackSubagent` row shows and offers.
 *
 * The current value is always included in `values`. pi-tui's cycle handler
 * computes `values.indexOf(currentValue)` and writes `values[0]` when that is
 * -1, so a row whose current value is absent from its own list turns a single
 * Enter into a silent rewrite to whatever happens to sort first — a custom
 * agent, once the defaults are disabled. Including it makes Enter mean "cycle
 * from what is shown", which is what every other row means.
 *
 * `unresolvable` reports a fallback target dispatch would refuse — deleted,
 * disabled, or a default with `disableDefaultAgents` on. Dispatch refuses in
 * that state, so the row must say so rather than presenting it as a working
 * target. The unset default is checked too: it targets `general-purpose`, which
 * resolves to the permissive hardcoded tier only while no agent file claims the
 * name. A registered-but-disabled (or case-ambiguous) `general-purpose` is
 * refused whether the value is implicit or explicit, so the row flags both.
 */
export function fallbackRow(
  configured: string | undefined,
  available: readonly string[],
  noneValue: string,
  resolvable: (name: string) => boolean,
): { value: string; values: string[]; unresolvable: boolean } {
  const value = configured ?? IMPLICIT_FALLBACK;
  // `resolvable` is `isFallbackResolvable`, i.e. the resolver's own policy. The
  // uniqueness rule needs the full registry (a disabled agent still claims its
  // name), which `available` alone cannot express — so the caller supplies the
  // verdict rather than this function re-deriving a half-truth.
  // An unset fallback is checked as general-purpose, the name it targets: with
  // nothing claiming that name dispatch still uses the permissive hardcoded tier,
  // which `resolvable` reports. A registered-but-disabled general-purpose is a
  // refusal, and the row must show it instead of a target that never works.
  const unresolvable = value.trim().toLowerCase() !== noneValue && !resolvable(value);
  return { value, values: [...new Set([value, ...available, noneValue])], unresolvable };
}

/** Setter hooks used by applySettings to wire persisted values into in-memory state. */
export interface SettingsAppliers {
  setMaxConcurrent: (n: number) => void;
  setEvictAfterMinutes: (n: number) => void;
  setDefaultMaxTurns: (n: number) => void;
  setGraceTurns: (n: number) => void;
  setSchedulingEnabled: (b: boolean) => void;
  setScopeModels: (enabled: boolean) => void;
  setStrictAgentFiles: (b: boolean) => void;
  setFailurePreviewMaxChars: (chars: number) => void;
  setDisableDefaultAgents: (b: boolean) => void;
  setMaxSubagentDepth: (n: number) => void;
  setWorktreeIsolation: (b: boolean) => void;
  setFallbackSubagent: (v: string | undefined) => void;
  setShowCost: (b: boolean) => void;
  setShowModel: (b: boolean) => void;
  setProgramStatus: (b: boolean) => void;
  setFleetKeys: (v: FleetKeyConfig) => void;
}

/** Emit callback — a subset of `pi.events.emit` to keep helpers testable. */
export type SettingsEmit = (event: string, payload: unknown) => void;

/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (typeof s.maxConcurrent === "number") appliers.setMaxConcurrent(s.maxConcurrent);
  if (typeof s.evictAfterMinutes === "number") appliers.setEvictAfterMinutes(s.evictAfterMinutes);
  if (typeof s.defaultMaxTurns === "number") appliers.setDefaultMaxTurns(s.defaultMaxTurns);
  if (typeof s.graceTurns === "number") appliers.setGraceTurns(s.graceTurns);
  if (typeof s.maxSubagentDepth === "number") appliers.setMaxSubagentDepth(s.maxSubagentDepth);
  if (typeof s.schedulingEnabled === "boolean") appliers.setSchedulingEnabled(s.schedulingEnabled);
  if (typeof s.scopeModels === "boolean") appliers.setScopeModels(s.scopeModels);
  if (typeof s.strictAgentFiles === "boolean") appliers.setStrictAgentFiles(s.strictAgentFiles);
  if (typeof s.failurePreviewMaxChars === "number") appliers.setFailurePreviewMaxChars(s.failurePreviewMaxChars);
  if (typeof s.disableDefaultAgents === "boolean") appliers.setDisableDefaultAgents(s.disableDefaultAgents);
  if (typeof s.worktreeIsolation === "boolean") appliers.setWorktreeIsolation(s.worktreeIsolation);
  if (typeof s.fallbackSubagent === "string") appliers.setFallbackSubagent(s.fallbackSubagent);
  if (typeof s.showCost === "boolean") appliers.setShowCost(s.showCost);
  if (typeof s.showModel === "boolean") appliers.setShowModel(s.showModel);
  if (typeof s.programStatus === "boolean") appliers.setProgramStatus(s.programStatus);
  if (s.fleetKeys) appliers.setFleetKeys(s.fleetKeys);
}

/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(
  successMsg: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMsg, level: "info" }
    : { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
}

/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): SubagentsSettings {
  const settings = loadSettings(cwd);
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

/**
 * Persist the setting that was changed, emit the `subagents:settings_changed`
 * event (regardless of persist outcome so listeners see the in-memory change),
 * and return the toast the UI should display. The event carries the whole
 * `snapshot`, and the `persisted` flag so listeners can react to write failures.
 */
export function saveAndEmitChanged(
  patch: SubagentsSettings,
  snapshot: SubagentsSettings,
  successMsg: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): { message: string; level: "info" | "warning" } {
  const persisted = saveSettings(patch, cwd);
  emit("subagents:settings_changed", { settings: snapshot, persisted });
  return persistToastFor(successMsg, persisted);
}
