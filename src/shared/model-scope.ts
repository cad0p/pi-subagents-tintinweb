/**
 * model-scope.ts — which models an agent may run on: the list it carries (`scoped_models`), the one it starts on
 * when nothing pins a model, and the warning for a pin outside the user's enabled models.
 *
 * What a pattern means is the host's: `resolvePatterns` turns patterns (globs, bare ids, `:thinking` suffixes) into
 * the models available to the calling session. pi's own resolver does it in the CLI.
 */

import type { Host } from "./host.js";
import { toSingleLine } from "./text-safety.js";

/** A model as the rules compare it. */
export interface ModelRef { provider: string; id: string }

/** One resolved entry of a scope. A host's own entry may carry more, such as a thinking level. */
export interface ScopedModelRef { model: ModelRef }

export type ResolveModelPatterns<S extends ScopedModelRef> = (
  patterns: string[],
) => Promise<{ scopedModels: S[]; diagnostics: readonly { message: string }[] }>;

/**
 * Whose list of models an agent goes on with when its own model fails: `own` is the one its file brings, an empty one too.
 *
 * A FORK WITHOUT ONE KEEPS ITS CHAT'S. It is the chat, copied whole, so an account the chat may not go to must not read
 * the copy either. Any other agent starts with its task alone and has the person's settings, whatever its parent is held
 * to (#268).
 */
export function modelListFrom(own: true | readonly string[] | false | undefined, fork: boolean): "own" | "chat" | "settings" {
  if (Array.isArray(own) || own === false) return "own";
  return fork ? "chat" : "settings";
}

/**
 * Resolve an agent's model scope from its `scoped_models`, in the order the author wrote it.
 *
 * undefined/true ("inherit" in frontmatter) → the user's enabled models. false → no scope; string[] → an
 * explicit list. Diagnostics never fail the spawn.
 */
export async function resolveScopedModels<S extends ScopedModelRef>(
  configured: true | string[] | false | undefined,
  enabledModels: readonly string[] | undefined,
  resolvePatterns: ResolveModelPatterns<S>,
  warn: (message: string) => void = () => {},
): Promise<S[]> {
  const patterns = configured === undefined || configured === true
    ? enabledModels
    : configured === false
      ? []
      : configured;
  if (!patterns || patterns.length === 0) return [];

  try {
    const { scopedModels, diagnostics } = await resolvePatterns([...patterns]);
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
 * The model an unpinned agent starts on: the user's saved default when it is in scope, else the first scoped
 * entry. Undefined for an empty scope, which leaves the host's own default in charge.
 */
export function startingModel<S extends ScopedModelRef>(
  scoped: readonly S[],
  saved: { provider: string | undefined; id: string | undefined },
): S | undefined {
  const savedInScope = saved.provider && saved.id
    ? scoped.find((entry) => entry.model.provider === saved.provider && entry.model.id === saved.id)
    : undefined;
  return savedInScope ?? scoped[0];
}

export interface ModelScopeCheck {
  model: ModelRef | undefined;
  /** Where the enabled models are read from — the branch's config root. */
  cwd: string;
  resolvePatterns: ResolveModelPatterns<ScopedModelRef>;
  /** Display name used in the warning. */
  agentLabel: string;
  /** The raw `model:` frontmatter input, when there was one. */
  modelInput?: string;
}

/**
 * Check a pinned model against the user's enabled models (the `scopeModels` setting; the caller checks that it is on).
 *
 * Returns the warning to surface, or undefined when the model is in scope or
 * there is nothing to validate against (no allowlist, no pinned
 * model, no entry resolving to an available model). The spawn proceeds
 * regardless: frontmatter is authoritative — the agent's author/installer chose
 * the pin.
 */
export async function modelScopeWarning(host: Host, args: ModelScopeCheck): Promise<string | undefined> {
  const { model, cwd, resolvePatterns, agentLabel, modelInput } = args;
  if (!model) return undefined;

  const scoped = await resolveEnabledModels(host.enabledModels(cwd), resolvePatterns);
  if (scoped.length === 0 || isModelInScope(model, scoped)) return undefined;

  // Both fields come from agent frontmatter (untrusted, LLM- or user-authored)
  // and land in a toast or a tool result: collapse newlines and strip control
  // bytes here so neither caller has to remember.
  const modelLabel = toSingleLine(modelInput ?? `${model.provider}/${model.id}`);
  return `Agent "${toSingleLine(agentLabel)}" using out-of-scope model "${modelLabel}"`;
}

/**
 * Empty means "nothing to validate against", which is also what an
 * entry that matches no model leaves; diagnostics are dropped, not surfaced.
 */
async function resolveEnabledModels(
  patterns: string[] | undefined,
  resolvePatterns: ResolveModelPatterns<ScopedModelRef>,
): Promise<ScopedModelRef[]> {
  if (!patterns || patterns.length === 0) return [];
  try {
    return (await resolvePatterns([...patterns])).scopedModels;
  } catch {
    // Advisory policy: a resolver that cannot answer (in pi, a registry that
    // exposes no availability list) leaves the check a no-op rather than failing a spawn.
    return [];
  }
}

/** True when `model` is one of the resolved entries: provider+id identifies it, whatever the case. */
function isModelInScope(model: ModelRef, scoped: readonly ScopedModelRef[]): boolean {
  const provider = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  return scoped.some((entry) => entry.model.provider.toLowerCase() === provider && entry.model.id.toLowerCase() === id);
}
