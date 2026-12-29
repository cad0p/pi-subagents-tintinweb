/**
 * model-resolver.ts — model pins through pi's own resolver.
 *
 * Every `model:` pin and every model string is resolved by pi's exported
 * `resolveCliModel`, the function behind `pi --model`, so an agent file accepts
 * exactly what the CLI accepts and refuses exactly what it refuses. Nothing here
 * matches, normalizes or filters models: a pin pi cannot resolve is an error,
 * never a silent fallback to the settings default or to another provider.
 *
 * Two entry points, one resolver: `resolveModelPin` is synchronous and reads the
 * cached auth snapshot (labels, `/agent`), `resolveSpawnModel` adds pi's full
 * first-prompt auth predicate (snapshot, else `checkAuth`) for every spawn path.
 */

import type { Model } from "@earendil-works/pi-ai";
import { type ModelRuntime, resolveCliModel } from "@earendil-works/pi-coding-agent";
import { toSingleLine } from "./shared/text-safety.js";
import type { ThinkingLevel } from "./types.js";

export interface ModelRegistry {
  find(provider: string, modelId: string): any;
  getAll(): any[];
  getAvailable?(): any[];
  /** pi's cached auth snapshot for a model's provider, when the facade carries it. */
  hasConfiguredAuth?(model: Model<any>): boolean;
}

/** A pin's resolution, before (or without) the auth question. */
export type ResolvedPin =
  | { model: Model<any>; thinkingLevel?: ThinkingLevel; warning?: string; hasAuth: boolean }
  | { error: string };

/**
 * The ModelRuntime behind pi's registry facade. `ExtensionContext.modelRegistry`
 * is a `ModelRegistry` wrapping the session's runtime, which `resolveCliModel`
 * (and every spawn's `createAgentSession`) needs. The one private reach in this
 * code base; `test/e2e/isolated-provider.e2e.test.ts` guards it against a pi
 * release that renames the field.
 */
export function modelRuntimeOf(registry: ModelRegistry): ModelRuntime | undefined {
  return (registry as unknown as { runtime?: ModelRuntime }).runtime;
}

/**
 * The registry's availability list, seen as the `ModelRuntime` pi's scope
 * resolver (`resolveModelScopeWithDiagnostics`) reads.
 *
 * pi's resolver reads only `getAvailable`, so it gets the registry's list rather
 * than the live ModelRuntime: there, `getAvailable(undefined)` queues a
 * per-provider auth refresh on every call and rethrows a credential error. Only
 * the availability list — `getAll()` would admit uncredentialed models. The
 * stand-in is cast because ModelRuntime is a class with private fields, so a pi
 * release that reads another member, or a registry that exposes no list, throws
 * at the call site rather than here. Read per call, so it is current.
 */
export function availableModelsRuntime(registry: ModelRegistry): ModelRuntime {
  return {
    getAvailable: async () => {
      const available = registry.getAvailable?.();
      if (!available) throw new Error("the model registry exposes no availability list");
      return available;
    },
  } as unknown as ModelRuntime;
}

/**
 * Both display forms of a model. The short one goes on tight rows (FleetView,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 *
 * The short form is a display copy and is sanitized: pi builds a custom model
 * with `name` and `id` both equal to the pin's id part, the text after
 * `provider/` (a project agent file's `model:`), so it can carry an escape sequence or a newline straight into a
 * row. The canonical id stays raw: the record's `modelId` is also a lookup key
 * (`registry.find`, the usage ledger's model), not only a label.
 */
export function describeModel(
  model: { provider: string; id: string; name?: string },
): { modelName: string; modelId: string } {
  return {
    modelName: toSingleLine((model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase()),
    modelId: `${model.provider}/${model.id}`,
  };
}

/**
 * Resolve a pin with pi's resolver, synchronously. `thinking` is an explicit
 * request (frontmatter `thinking:` or a caller's option) and beats the pin's
 * `:suffix`, exactly as `--thinking` beats the suffix in `pi --model`.
 *
 * pi's `error` and `warning` echo the pin verbatim, and the pin is frontmatter
 * text, so both go through `toSingleLine` before any consumer can render them.
 */
export function resolveModelPin(registry: ModelRegistry, text: string, thinking?: ThinkingLevel): ResolvedPin {
  const modelRuntime = modelRuntimeOf(registry);
  if (!modelRuntime) return { error: "the model registry exposes no ModelRuntime" };
  const result = resolveCliModel({ cliModel: text, cliThinking: thinking, modelRuntime });
  if (!result.model) {
    // `resolveCliModel` returns all-undefined for an empty `cliModel`; an undefined
    // error must never read as success.
    return { error: toSingleLine(result.error ?? `Model "${text}" not found.`) };
  }
  return {
    model: result.model,
    // pi's resolver returns pi-agent-core's level type, which includes "off" (a `:off` suffix);
    // the spawn surfaces take pi-ai's narrower `ThinkingLevel` and pi honours "off" at runtime,
    // the same cast `MainProfile.apply` makes for `setThinkingLevel`.
    thinkingLevel: (thinking ?? result.thinkingLevel) as ThinkingLevel | undefined,
    warning: result.warning ? toSingleLine(result.warning) : undefined,
    hasAuth: modelRuntime.hasConfiguredAuth(result.model.provider),
  };
}

/**
 * Resolve a pin for a spawn. On top of `resolveModelPin`, an unauthed provider is
 * checked the way pi's first prompt checks it: the snapshot, else `checkAuth`, so
 * a `/login` in another pi process is honoured. Only a pin about to be refused
 * awaits, and nothing here queues an availability refresh.
 */
export async function resolveSpawnModel(registry: ModelRegistry, text: string, thinking?: ThinkingLevel): Promise<ResolvedPin> {
  const resolved = resolveModelPin(registry, text, thinking);
  if ("error" in resolved) return resolved;
  if (resolved.hasAuth) return resolved;
  if ((await modelRuntimeOf(registry)?.checkAuth(resolved.model.provider)) !== undefined) return resolved;
  return { error: noApiKeyMessage(resolved.model.provider, text) };
}

/**
 * The refusal a pin whose provider has no auth reads, shared by every spawn path
 * and by `/agent` in every view. Adapted from pi's own first-prompt text
 * (`core/auth-guidance.js`, not exported): its first sentence with the pin named,
 * and a `/login` hint in place of pi's doc-path line.
 */
export function noApiKeyMessage(provider: string, text: string): string {
  return `No API key found for ${provider} (model "${toSingleLine(text)}"). Use /login to log into a provider via OAuth or API key.`;
}
