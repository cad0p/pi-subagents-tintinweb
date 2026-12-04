/**
 * Reads `enabledModels` from pi's settings: global `<agentDir>/settings.json`
 * and project-local `<cwd>/.pi/settings.json`.
 *
 * **Project overrides global**, mirroring pi's own `SettingsManager`
 * deep-merge behavior and matching the precedence we use for our own
 * `subagents.json` settings (see `src/settings.ts:loadSettings`). If the
 * project file has `enabledModels` set, it wholly replaces global's (array
 * fields are replaced, not concatenated).
 *
 * Only the read lives here. The patterns are resolved by pi's own
 * `resolveModelScopeWithDiagnostics` (see `modelScopeWarning`), so an entry
 * means what it means to pi — a glob, a bare id, a `:thinking` suffix, filtered
 * to the available models — and this fork cannot drift into a matcher of its
 * own ([#289](https://github.com/cad0p/pi-subagents-tintinweb/issues/289)).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Paths to pi's settings.json files: [project, global] (project takes precedence). */
function settingsPaths(cwd: string): [project: string, global: string] {
  return [
    join(cwd, ".pi", "settings.json"),
    join(getAgentDir(), "settings.json"),
  ];
}

/** Read `enabledModels` from a single settings.json file. Undefined when missing or absent. */
function readField(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (Array.isArray(raw?.enabledModels)) return raw.enabledModels as string[];
  } catch {
    /* corrupt file — silent */
  }
  return undefined;
}

/**
 * Read enabledModels from pi's settings — project-local overrides global.
 * Returns undefined when neither file has the field.
 */
export function readEnabledModels(cwd: string): string[] | undefined {
  const [project, global] = settingsPaths(cwd);
  return readField(project) ?? readField(global);
}
