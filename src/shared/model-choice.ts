/**
 * model-choice.ts — which model and thinking level a helper starts on, by the pi CLI's order, for a host that has to
 * name both itself.
 *
 * The CLI leaves the end of the order to pi (agent-runner.ts: "pi's per-model/default/medium chain"). Pi Roam takes a
 * whole choice or none, and names a provider by an id of its own (`providerOf`), so the chain is spelled out here.
 */
import { startingModel } from "./model-scope.js";
import { matchesStars } from "./star-match.js";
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

/** pi looks an entry up again for each ":" in it, for a thinking level at its end. A real one has two at most. */
const COLONS = 8;
const nested = (one: string) => one.split(":").length > COLONS + 1;

/** The longest name of a model, a provider or a list's entry that a project may bring, and the most entries of its list. */
const LONGEST = 200;
const MOST = 200;
/**
 * pi looks an entry up with minimatch, model by model. Braces multiply, and nested "+(…)" multiply too: one such entry of
 * under 200 characters holds everything up for seconds to minutes. So does a list full of "[". Without a "*", "?" or "[" an
 * entry is a plain name, which may have a "(".
 */
const slow = (one: string) => /[*?[]/.test(one) && (/[{(]/.test(one) || one.split("[").length > 5);

/**
 * What of a project's own settings counts here. Its file may come from anybody, and each entry of the list is looked for
 * among all models: a default or a list beyond any real one is left out, and `note` says so.
 */
export function projectModels({ defaultProvider, defaultModel, enabledModels, ...rest }: ModelSettings): { readonly settings: ModelSettings; readonly note?: string } {
  const long = (one: string | undefined) => one !== undefined && one.length > LONGEST;
  const noDefault = long(defaultProvider) || long(defaultModel);
  const why =
    enabledModels === undefined ? undefined : enabledModels.length > MOST ? `it has more than ${MOST} entries` : enabledModels.some(long) ? `an entry has more than ${LONGEST} characters` : enabledModels.some(nested) ? `an entry has more than ${COLONS} ":"` : enabledModels.some(slow) ? 'a pattern in it has a "{", a "(" or more than four "[", which can take minutes to look up' : undefined;
  const note = [
    noDefault ? `This project's default model isn't used: its name has more than ${LONGEST} characters.` : "",
    why === undefined ? "" : `This project's list of models isn't used: ${why}. The person's own list counts.`,
  ]
    .filter((line) => line !== "")
    .join(" ");
  return {
    settings: {
      ...rest,
      ...(noDefault || defaultProvider === undefined ? {} : { defaultProvider }),
      ...(noDefault || defaultModel === undefined ? {} : { defaultModel }),
      ...(why !== undefined || enabledModels === undefined ? {} : { enabledModels }),
    },
    ...(note === "" ? {} : { note }),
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
  /** Whether the provider of the host's own `id` has that model now. Left out: nobody could say, and a name is taken as is. */
  has?(id: string, model: string): boolean;
  /** Whether an account here may be the one a person calls `name` though `providerOf` can't say so. Left out: none is. */
  unsure?(name: string): boolean;
  /** What of the person's or a project's settings was left out here, for whoever starts an agent there. */
  readonly note?: string | undefined;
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
const matches = (pattern: string, name: string): boolean => matchesStars(pattern.toLowerCase(), name.toLowerCase());

/**
 * What a file that names no model starts on: the person's default when the list has it (or there is no list), else the
 * list's first model here (`startingModel` in ../shared/model-scope.ts). This host has no model list to match a "*"
 * with: in a provider it is read as the provider without it, and an entry with one in the model is passed over. An entry
 * whose provider isn't here (no key), or whose model its provider hasn't got, gives way to the next one that is there,
 * last the person's default, as in the CLI, and `gone` names it. With none there the first stays, for the caller to
 * refuse: never an account nobody chose. `by` is who names the first.
 */
function unpinned(config: AgentConfig, settings: ModelSettings, host: HostModels | undefined): { named: ModelChoice; gone?: ModelChoice; goneUnsure?: true; by: NamedBy } | undefined {
  const { defaultProvider, defaultModel } = settings;
  const saved =
    defaultProvider !== undefined && defaultModel !== undefined ? { provider: defaultProvider, model: defaultModel } : undefined;
  const own = config.scopedModels;
  const list = (Array.isArray(own) ? own : own === false ? [] : (settings.enabledModels ?? [])).map(modelSpec);
  const scoped = list.flatMap(({ provider, model, thinking }) => {
    const level = thinking === undefined ? {} : { thinkingLevel: thinking };
    if (saved !== undefined && matches(provider, saved.provider) && matches(model, saved.model)) return [{ model: { provider: saved.provider, id: saved.model }, ...level }];
    const named = provider.replaceAll("*", "");
    // Of a provider that isn't here only a plain name can be told to a person: a pattern or a bare word is passed over.
    const plain = named === provider && provider !== "" && provider !== model && !/[?[\]]/.test(provider + model);
    return model.includes("*") || (host !== undefined && host.providerOf(named) === undefined && !plain) ? [] : [{ model: { provider: named, id: model }, ...level }];
  });
  const has = ({ provider, model }: ModelChoice) => {
    if (host === undefined) return true;
    const id = host.providerOf(provider);
    return id !== undefined && host.has?.(id, model) !== false;
  };
  const first = (entries: typeof scoped): ModelChoice | undefined => {
    const start = startingModel(entries, { provider: defaultProvider, id: defaultModel }) as { model: { provider: string; id: string }; thinkingLevel?: string } | undefined;
    return start && { provider: start.model.provider, model: start.model.id, ...(start.thinkingLevel === undefined ? {} : { thinking: start.thinkingLevel }) };
  };
  const unsure = ({ provider }: ModelChoice) => host?.providerOf(provider) === undefined && host?.unsure?.(provider) === true;
  const firstThat = (holds: (one: ModelChoice) => boolean) =>
    first(scoped.filter(({ model }) => holds({ provider: model.provider, model: model.id }))) ?? (saved !== undefined && holds(saved) ? saved : undefined);
  const listed = first(scoped);
  const wanted = listed ?? saved;
  if (wanted === undefined) return undefined;
  const by = listed !== undefined && Array.isArray(own) ? "agent file" : "settings";
  const named = firstThat(has) ?? firstThat(unsure) ?? wanted;
  return named.provider === wanted.provider && named.model === wanted.model ? { named, by } : { named, gone: wanted, ...(unsure(wanted) ? { goneUnsure: true as const } : {}), by };
}

/** The level `named` runs at: the file's, the entry's own, else the settings'. Undefined: nobody names one. */
export function levelOf(config: AgentConfig, named: ModelChoice, settings: ModelSettings): string | undefined {
  return config.thinking ?? named.thinking ?? settings.modelThinkingLevels?.[`${named.provider}/${named.model}`] ?? settings.defaultThinkingLevel;
}

/** Who names a model: the agent's own file, or the settings. */
export type NamedBy = "agent file" | "settings";

/**
 * What `config` starts on: `undefined` leaves the helper on its chat's model (a fork without a model, or a person
 * without a default). `missing` is a model `by` names and this host has no provider for, in their words;
 * `unsure` when one of the accounts here may be it, so nobody can say that it has no key.
 * `gone` is the one the settings name first, when it isn't here and the next of the list is taken; with `goneUnsure` it may
 * be here, and only can't be told.
 */
export function modelChoice(
  config: AgentConfig,
  host: HostModels | undefined,
): { choice: ModelChoice; named: ModelChoice; gone?: ModelChoice; goneUnsure?: true; by: NamedBy } | { missing: ModelChoice; by: NamedBy; unsure?: true } | undefined {
  const settings = host?.settings() ?? {};
  const pin = config.model ? modelSpec(config.model) : undefined;
  // A fork is its chat's own request over again: only its own file moves it.
  const made = pin !== undefined ? { named: pin, by: "agent file" as const } : config.name === "fork" ? undefined : unpinned(config, settings, host);
  if (made === undefined) return undefined;
  const { named } = made;
  const provider = host === undefined ? named.provider : host.providerOf(named.provider);
  if (provider === undefined) return { missing: named, by: made.by, ...(host?.unsure?.(named.provider) === true ? { unsure: true as const } : {}) };
  const thinking =
    levelOf(config, named, settings) ??
    // Pi Roam takes no choice without a level; "medium" is pi's own last word.
    (host === undefined ? undefined : "medium");
  return { choice: { provider, model: named.model, ...(thinking === undefined ? {} : { thinking }) }, ...made };
}
