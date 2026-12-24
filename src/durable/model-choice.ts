/**
 * model-choice.ts — which model and thinking level a helper starts on, by the pi CLI's order, for a host that has to
 * name both itself.
 *
 * The CLI leaves the end of the order to pi (agent-runner.ts: "pi's per-model/default/medium chain"). Pi Roam takes a
 * whole choice or none, and names a provider by an id of its own (`providerOf`), so the chain is spelled out here.
 */
import type { AgentConfig } from "../shared/index.js";

/** A model choice as the host's own tools take it. */
export type ModelChoice = { provider: string; model: string; thinking?: string };

/** The keys of pi's settings.json that decide a new session's model and level. */
export type ModelSettings = {
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly defaultThinkingLevel?: string;
  readonly modelThinkingLevels?: Readonly<Record<string, string>>;
};

/** How this host names a provider and what the person's settings say. Left out: an agent file's words are used as is. */
export type HostModels = {
  /** The host's own id of the provider a person calls `name`; undefined when there is none here. */
  providerOf(name: string): string | undefined;
  /** The person's settings, as they are now. */
  settings(): ModelSettings;
};

const LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** `provider/model`, with pi's optional `:level` at the end. */
function pinned(spec: string): ModelChoice {
  const colon = spec.lastIndexOf(":");
  const level = colon === -1 ? undefined : spec.slice(colon + 1);
  const name = level !== undefined && LEVELS.has(level) ? spec.slice(0, colon) : spec;
  const slash = name.indexOf("/");
  return {
    provider: slash === -1 ? name : name.slice(0, slash),
    model: name.slice(slash + 1),
    ...(name === spec ? {} : { thinking: level }),
  };
}

/**
 * What `config` starts on: `undefined` leaves the helper on its chat's model (a fork without a model, or a person
 * without a default). `missing` is a model the agent file names and this host has no provider for, in the file's words.
 */
export function modelChoice(
  config: AgentConfig,
  host: HostModels | undefined,
): { choice: ModelChoice; named: ModelChoice } | { missing: ModelChoice } | undefined {
  const settings = host?.settings() ?? {};
  const pin = config.model ? pinned(config.model) : undefined;
  const { defaultProvider, defaultModel } = settings;
  // A fork is its chat's own request over again: only its own file moves it.
  const saved =
    config.name !== "fork" && defaultProvider !== undefined && defaultModel !== undefined
      ? { provider: defaultProvider, model: defaultModel }
      : undefined;
  const named: ModelChoice | undefined = pin ?? saved;
  if (named === undefined) return undefined;
  const provider = host === undefined ? named.provider : host.providerOf(named.provider);
  if (provider === undefined) return pin === undefined ? undefined : { missing: named };
  const thinking =
    config.thinking ??
    named.thinking ??
    settings.modelThinkingLevels?.[`${named.provider}/${named.model}`] ??
    settings.defaultThinkingLevel ??
    // Pi Roam takes no choice without a level; "medium" is pi's own last word.
    (host === undefined ? undefined : "medium");
  return { choice: { provider, model: named.model, ...(thinking === undefined ? {} : { thinking }) }, named };
}
