/**
 * model-choice.ts — which model and thinking level a helper starts on, by the pi CLI's order, for a host that has to
 * name both itself.
 *
 * The CLI leaves the end of the order to pi (agent-runner.ts: "pi's per-model/default/medium chain"). Pi Roam takes a
 * whole choice or none, and names a provider by an id of its own (`providerOf`), so the chain is spelled out here.
 */
import type { AgentConfig } from "./types.js";

/** A model choice as the host's own tools take it. */
export type ModelChoice = { provider: string; model: string; thinking?: string };

/** The keys of pi's settings.json that decide a new session's model and level. */
export type ModelSettings = {
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly defaultThinkingLevel?: string;
  readonly modelThinkingLevels?: Readonly<Record<string, string>>;
  /** The person's list of models (pi's scope), which an agent file without a list of its own takes over. */
  readonly enabledModels?: readonly string[];
};

/**
 * The person's settings where a project's own count too, as pi reads both files: the project's value replaces the person's,
 * and a model's level by its entry. The project's list of models isn't one a chat goes by on Pi Roam.
 */
export function withProjectSettings(settings: ModelSettings, project: ModelSettings | undefined): ModelSettings {
  if (project === undefined) return settings;
  const { defaultProvider, defaultModel, defaultThinkingLevel, modelThinkingLevels } = project;
  return {
    ...settings,
    // One without the other names no model.
    ...(defaultProvider === undefined || defaultModel === undefined ? {} : { defaultProvider, defaultModel }),
    ...(defaultThinkingLevel === undefined ? {} : { defaultThinkingLevel }),
    ...(modelThinkingLevels === undefined ? {} : { modelThinkingLevels: { ...settings.modelThinkingLevels, ...modelThinkingLevels } }),
  };
}

/** What a settings file says of a new chat's model, without a value pi would not take. */
export function modelSettingsOf(values: Readonly<Record<string, unknown>>): ModelSettings {
  const word = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  const level = (value: unknown) => (typeof value === "string" && isLevel(value) ? value : undefined);
  const { defaultProvider, defaultModel, defaultThinkingLevel, modelThinkingLevels: levels, enabledModels: list } = values;
  const [provider, model, thinking] = [word(defaultProvider), word(defaultModel), level(defaultThinkingLevel)];
  return {
    ...(provider === undefined ? {} : { defaultProvider: provider }),
    ...(model === undefined ? {} : { defaultModel: model }),
    ...(thinking === undefined ? {} : { defaultThinkingLevel: thinking }),
    ...(typeof levels === "object" && levels !== null && !Array.isArray(levels) ? { modelThinkingLevels: Object.fromEntries(Object.entries(levels).filter(([, value]) => level(value) !== undefined)) as Record<string, string> } : {}),
    ...(Array.isArray(list) ? { enabledModels: list.filter((one) => word(one) !== undefined) as string[] } : {}),
  };
}

/** How this host names a provider and what the person's settings say. Left out: an agent file's words are used as is. */
export type HostModels = {
  /** The host's own id of the provider a person calls `name`; undefined when there is none here. */
  providerOf(name: string): string | undefined;
  /** What a person calls the provider of the host's own `id`; undefined when nothing says it. */
  nameOf?(id: string): string | undefined;
  /** What a file names that provider by, which isn't always what a person reads ("mistral-2" is "Mistral 2" to them). */
  accountOf?(id: string): string | undefined;
  /** The person's settings, as they are now. */
  settings(): ModelSettings;
};

const LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function isLevel(word: string): boolean {
  return LEVELS.has(word);
}

/** `provider/model`, with pi's optional `:level` at the end. */
export function modelSpec(spec: string): ModelChoice {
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

/** Whether an entry's pattern ("mistral*") matches a name, whatever the case. */
function matches(pattern: string, name: string): boolean {
  const parts = pattern.toLowerCase().split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("^" + parts.join(".*") + "$").test(name.toLowerCase());
}

/**
 * What a file that names no model starts on: the person's default when the list has it (or there is no list), else the
 * list's first model here (`startingModel` in ../shared/model-scope.ts). This host has no model list to match a "*"
 * with: in a provider it is read as the provider without it, and an entry with one in the model is passed over.
 */
function unpinned(config: AgentConfig, settings: ModelSettings, host: HostModels | undefined): ModelChoice | undefined {
  const { defaultProvider, defaultModel } = settings;
  const saved =
    defaultProvider !== undefined && defaultModel !== undefined ? { provider: defaultProvider, model: defaultModel } : undefined;
  const own = config.scopedModels;
  const list = (Array.isArray(own) ? own : own === false ? [] : (settings.enabledModels ?? [])).map(modelSpec);
  if (saved !== undefined) {
    const entry = list.find((one) => matches(one.provider, saved.provider) && matches(one.model, saved.model));
    if (entry !== undefined) return { ...saved, ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }) };
  }
  const first = list
    .filter((one) => !one.model.includes("*"))
    .map((one) => ({ ...one, provider: one.provider.replaceAll("*", "") }))
    .find((one) => host === undefined || host.providerOf(one.provider) !== undefined);
  return first ?? saved;
}

/** The level `named` runs at: the file's, the entry's own, else the settings'. Undefined: nobody names one. */
export function levelOf(config: AgentConfig, named: ModelChoice, settings: ModelSettings): string | undefined {
  return config.thinking ?? named.thinking ?? settings.modelThinkingLevels?.[`${named.provider}/${named.model}`] ?? settings.defaultThinkingLevel;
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
  const pin = config.model ? modelSpec(config.model) : undefined;
  // A fork is its chat's own request over again: only its own file moves it.
  const named: ModelChoice | undefined = pin ?? (config.name === "fork" ? undefined : unpinned(config, settings, host));
  if (named === undefined) return undefined;
  const provider = host === undefined ? named.provider : host.providerOf(named.provider);
  if (provider === undefined) return pin === undefined ? undefined : { missing: named };
  const thinking =
    levelOf(config, named, settings) ??
    // Pi Roam takes no choice without a level; "medium" is pi's own last word.
    (host === undefined ? undefined : "medium");
  return { choice: { provider, model: named.model, ...(thinking === undefined ? {} : { thinking }) }, named };
}
