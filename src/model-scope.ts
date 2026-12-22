/**
 * model-scope.ts — the `scopeModels` policy (`shared/model-scope.ts`) in the pi CLI, shared by the top-level Agent tool
 * and the nested delegation tools so a nested spawn cannot escape the allowlist
 * the top-level path enforces.
 *
 * State lives here (rather than in an index.ts closure) for the same reason
 * `disableDefaults` lives in agent-types.ts: both entry points need it, and a
 * setting only one path can read is a setting the other path silently ignores.
 *
 * This fork has no caller-supplied model on the `Agent` tool (the
 * `model`/`thinking` tool params were removed), so the spawn paths that call
 * this policy only have a model to validate when frontmatter pins one. An
 * unpinned spawn passes no model here and resolves pi's settings scope itself;
 * a pinned one is always warn-and-proceed. See the
 * SubagentsSettings.scopeModels docstring for the rationale.
 */

import { resolveModelScopeWithDiagnostics, type ScopedModel } from "@earendil-works/pi-coding-agent";
import { availableModelsRuntime, type ModelRegistry } from "./model-resolver.js";
import { piHost } from "./pi-host.js";
import { type ModelScopeCheck as SharedModelScopeCheck, modelScopeWarning as sharedModelScopeWarning } from "./shared/model-scope.js";
import { DEFAULT_SETTINGS } from "./shared/settings.js";

/**
 * When enabled, subagent model choices are validated against `enabledModels`
 * from pi's settings — both global `<agentDir>/settings.json` and project-local
 * `<cwd>/.pi/settings.json` (project overrides global). Off by default; opt-in
 * via `/agents → Settings`.
 */
let scopeModelsEnabled = DEFAULT_SETTINGS.scopeModels;

export function isScopeModelsEnabled(): boolean { return scopeModelsEnabled; }
export function setScopeModelsEnabled(enabled: boolean): void { scopeModelsEnabled = enabled; }

/**
 * Resolve patterns the way pi resolves `--models` and `/scoped-models`:
 * an exact `provider/id`, a bare or partial id, a glob over `provider/id` or the
 * bare id, and a `:thinking` suffix, filtered to the available models and with
 * every provider an ambiguous entry names. Delegated rather than re-implemented
 * — the fork's own resolver accepted only exact `provider/id` entries, so an
 * allowlist of globs resolved to nothing and the check never warned (#289) — and
 * delegating is the only way that survives a pi upgrade.
 *
 * `availableModelsRuntime` hands pi's resolver the registry's availability list, so a pi
 * release that reads another runtime member, or a failing registry, throws here; the shared
 * rules catch it rather than fail the spawn.
 */
export async function resolvePiModelPatterns(
  patterns: string[],
  registry: ModelRegistry,
): Promise<{ scopedModels: ScopedModel[]; diagnostics: readonly { message: string }[] }> {
  return resolveModelScopeWithDiagnostics(patterns, availableModelsRuntime(registry));
}

export type ModelScopeCheck = Omit<SharedModelScopeCheck, "resolvePatterns"> & { modelRegistry: ModelRegistry };

/** The out-of-scope warning for a pinned model, or undefined, also when `scopeModels` is off. Both entry points proceed regardless. */
export async function modelScopeWarning(args: ModelScopeCheck): Promise<string | undefined> {
  if (!scopeModelsEnabled) return undefined;
  const { modelRegistry, ...check } = args;
  return sharedModelScopeWarning(piHost, {
    ...check,
    resolvePatterns: (patterns) => resolvePiModelPatterns(patterns, modelRegistry),
  });
}
