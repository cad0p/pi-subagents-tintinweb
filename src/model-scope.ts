/**
 * model-scope.ts — the `scopeModels` policy, shared by the top-level Agent tool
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
import { readEnabledModels } from "./enabled-models.js";
import { availableModelsRuntime, type ModelRegistry } from "./model-resolver.js";
import { toSingleLine } from "./text-safety.js";

/**
 * When enabled, subagent model choices are validated against `enabledModels`
 * from pi's settings — both global `<agentDir>/settings.json` and project-local
 * `<cwd>/.pi/settings.json` (project overrides global). Off by default; opt-in
 * via `/agents → Settings`.
 */
let scopeModelsEnabled = false;

export function isScopeModelsEnabled(): boolean { return scopeModelsEnabled; }
export function setScopeModelsEnabled(enabled: boolean): void { scopeModelsEnabled = enabled; }

export interface ModelScopeCheck {
  model: { provider: string; id: string } | undefined;
  /** Where pi's settings are read from — the branch's config root. */
  cwd: string;
  modelRegistry: ModelRegistry;
  /** Display name used in the warning. */
  agentLabel: string;
  /** The raw `model:` frontmatter input, when there was one. */
  modelInput?: string;
}

/**
 * Check the effective resolved model against the user's enabledModels list.
 *
 * Returns the warning to surface, or undefined when the model is in scope or
 * there is nothing to validate against (feature off, no allowlist, no pinned
 * model, no entry resolving to an available model). Both entry points proceed
 * regardless: frontmatter is authoritative — the agent's author/installer chose
 * the pin.
 */
export async function modelScopeWarning(args: ModelScopeCheck): Promise<string | undefined> {
  const { model, cwd, modelRegistry, agentLabel, modelInput } = args;
  if (!scopeModelsEnabled || !model) return undefined;

  const scoped = await resolveEnabledModels(readEnabledModels(cwd), modelRegistry);
  if (scoped.length === 0 || isModelInScope(model, scoped)) return undefined;

  // Both fields come from agent frontmatter (untrusted, LLM- or user-authored)
  // and land in a toast or a tool result: collapse newlines and strip control
  // bytes here so neither caller has to remember.
  const modelLabel = toSingleLine(modelInput ?? `${model.provider}/${model.id}`);
  return `Agent "${toSingleLine(agentLabel)}" using out-of-scope model "${modelLabel}"`;
}

/**
 * Resolve `enabledModels` the way pi resolves `--models` and `/scoped-models`:
 * an exact `provider/id`, a bare or partial id, a glob over `provider/id` or the
 * bare id, and a `:thinking` suffix, filtered to the available models and with
 * every provider an ambiguous entry names. Delegated rather than re-implemented
 * — the fork's own resolver accepted only exact `provider/id` entries, so an
 * allowlist of globs resolved to nothing and the check never warned (#289).
 *
 * Empty means "nothing to validate against", which is also what pi makes of an
 * entry that matches no model; diagnostics are dropped, not surfaced.
 */
async function resolveEnabledModels(
  patterns: string[] | undefined,
  registry: ModelRegistry,
): Promise<ScopedModel[]> {
  if (!patterns || patterns.length === 0) return [];
  try {
    const { scopedModels } = await resolveModelScopeWithDiagnostics([...patterns], availableModelsRuntime(registry));
    return scopedModels;
  } catch {
    // Advisory policy: a registry that exposes no availability list (or a pi
    // release that reads another runtime member) leaves the check a no-op
    // rather than failing a spawn.
    return [];
  }
}

/**
 * True when `model` is one of the resolved entries. pi keeps a model once, so
 * provider+id identifies it; the match is case-insensitive.
 */
function isModelInScope(model: { provider: string; id: string }, scoped: readonly ScopedModel[]): boolean {
  const provider = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  return scoped.some((entry) => entry.model.provider.toLowerCase() === provider && entry.model.id.toLowerCase() === id);
}
