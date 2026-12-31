// The server's half of the page of the profile "default" (default-settings-page.tsx). That profile has no agent file: it is what
// pi's own settings.json says a new chat starts on, the person's and a project's. The slice's approvals plugin reads and
// writes both files (its pi-settings.ts), the only writer of them there; where that plugin isn't, the profile has no page.
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { DefaultHere, DefaultsHere } from "./contract.ts";
import { type Reached, type Saved, wordsOf } from "./profile-files.ts";
import { type HostModels, modelList, modelSettingsOf, type ModelSettings, type OfferedRow, projectModels, withProjectSettings } from "./profile-rules.js";

type Values = Readonly<Record<string, unknown>>;
type Place = { readonly place: "personal"; readonly context: unknown } | { readonly place: "project"; readonly folder: string; readonly env: unknown; readonly home: string; readonly context: unknown };
type PiSettings = {
  read(asked: Place): Promise<{ readonly values: Values; readonly waits: boolean } | { readonly refusal: string }>;
  write(asked: Place & { readonly by: string; readonly was: object; readonly set: object }): Promise<{ readonly refusal?: string; readonly changed?: true }>;
};
const piSettings = () => (globalThis as Record<symbol, unknown>)[Symbol.for("pc.approvals.pi-settings")] as PiSettings | undefined;

/** Whether the page can be drawn here. */
export const hasDefaults = (): boolean => piSettings() !== undefined;

const NOTHING = "Nothing was changed.";
const placeOf = (place: "global" | "project", { env, home }: Reached, folder: string, context: unknown): Place =>
  place === "global" ? { place: "personal", context } : { place, folder, env, home, context };

/** `models` for a chat in `folder`: its own settings.json counts there once the person let it. */
export async function modelsIn(models: HostModels, there: Reached | undefined, folder: string, context: unknown): Promise<HostModels> {
  if (folder === "" || there === undefined) return models;
  const read = await piSettings()?.read(placeOf("project", there, folder, context));
  if (read === undefined || "refusal" in read || read.waits) return models;
  const own = modelSettingsOf(read.values);
  return { ...models, settings: () => withProjectSettings(models.settings(), own) };
}

const nameOf = ({ defaultProvider, defaultModel }: ModelSettings) => (defaultProvider === undefined || defaultModel === undefined ? undefined : `${defaultProvider}/${defaultModel}`);

/** What `said` of one file is on the page. `holds`: the settings with those of the other file under them. */
function hereOf(said: ModelSettings, holds: ModelSettings, models: HostModels): DefaultHere {
  const [model, counts] = [nameOf(said), nameOf(holds)];
  const provider = said.defaultProvider === undefined ? undefined : models.providerOf(said.defaultProvider);
  const own = counts === undefined ? undefined : holds.modelThinkingLevels?.[counts];
  return {
    ...(model === undefined ? {} : { model }),
    ...(model === undefined || provider === undefined ? {} : { choice: { provider, model: said.defaultModel, thinking: own ?? holds.defaultThinkingLevel ?? "medium" } as unknown as ModelChoice }),
    ...(said.defaultThinkingLevel === undefined ? {} : { level: said.defaultThinkingLevel }),
    ...(own === undefined ? {} : { ownLevel: own }),
    ...(said.enabledModels === undefined ? {} : { models: [...said.enabledModels] }),
  };
}

/** The models `patterns` stand for have that one. Undefined: they stand for none, which is no list to pi, or which there are didn't come in time. */
async function listed(patterns: readonly string[], { provider, model }: ModelChoice, offered: () => Promise<readonly OfferedRow[]>, dir: string): Promise<boolean | undefined> {
  const rows = await offered().catch(() => undefined);
  const all = rows === undefined ? [] : modelList(patterns, rows, dir).means.flatMap(({ models }) => models);
  return all.length === 0 ? undefined : all.some((one) => one.provider === (provider as string) && one.model === model);
}

export type Asks = { readonly there: Reached | undefined; readonly folder: string; readonly models: HostModels; readonly offered: () => Promise<readonly OfferedRow[]>; readonly dir: string; readonly context: unknown };

export async function defaultsOf({ there, folder, models, offered, dir, context }: Asks): Promise<DefaultsHere> {
  const files = piSettings();
  if (files === undefined || there === undefined) throw new Error("Your pi settings can't be read now. Try again in a moment.");
  const [own, project] = await Promise.all([files.read(placeOf("global", there, folder, context)), folder === "" ? undefined : files.read(placeOf("project", there, folder, context))]);
  if ("refusal" in own) throw new Error(own.refusal);
  const said = modelSettingsOf(own.values);
  const global = hereOf(said, said, models);
  const outside = async ({ models: list, choice }: DefaultHere) => list !== undefined && choice !== undefined && (await listed(list, choice, offered, dir)) === false;
  const base = { global, ...((await outside(global)) ? { unlisted: true } : {}) };
  if (project === undefined) return base;
  if ("refusal" in project) return { ...base, held: project.refusal };
  // What of it doesn't count isn't shown either: a pattern of anybody's would be looked up here, in the server.
  const { settings: theirs, note } = projectModels(modelSettingsOf(project.values));
  const holds = withProjectSettings(said, theirs);
  return {
    ...base,
    project: hereOf(theirs, holds, models),
    ...((await outside(hereOf(holds, holds, models))) ? { projectUnlisted: true } : {}),
    ...(note === undefined ? {} : { unused: note }),
    ...(project.waits ? { waits: true } : {}),
  };
}

export type DefaultAsked = {
  readonly place: "global" | "project";
  readonly key: "model" | "level" | "models";
  /** What the page showed there; a list has `wasModels`. */
  readonly was?: string;
  readonly wasModels?: readonly string[];
  readonly choice?: ModelChoice;
  readonly level?: string;
  readonly models?: readonly string[];
};

const listWords = (list: readonly string[] | undefined) => (list ?? []).join("\n");

/** One row of the page, over the file as it is now; without its value it is taken out. */
export async function setDefault({ there, folder, models, offered, dir, context }: Asks, asked: DefaultAsked, by: string): Promise<Saved> {
  const { place, key, choice } = asked;
  const files = piSettings();
  if (files === undefined || there === undefined) return { refusal: `This piercloud can't change your pi settings now. ${NOTHING}` };
  if (place === "project" && folder === "") return { refusal: `This isn't kept for a project. ${NOTHING}` };
  const at = placeOf(place, there, folder, context);
  const read = await files.read(at);
  if ("refusal" in read) return read;
  const inFile = modelSettingsOf(read.values);
  const now = place === "project" ? projectModels(inFile).settings : inFile;
  const shown = key === "models" ? listWords(now.enabledModels) : key === "level" ? now.defaultThinkingLevel : nameOf(now);
  if ((shown ?? "") !== (key === "models" ? listWords(asked.wasModels) : (asked.was ?? ""))) return { changed: true };
  // Compared with the file under its lock, so in the file's own words, also those pi doesn't take.
  const { defaultProvider = null, defaultModel = null, defaultThinkingLevel = null, enabledModels = null } = read.values;
  const save = (was: object, set: object) => files.write({ ...at, by, was, set });
  if (key === "level") return save({ defaultThinkingLevel }, { defaultThinkingLevel: asked.level ?? null });
  if (key === "models") return save({ enabledModels }, { enabledModels: asked.models === undefined || asked.models.length === 0 ? null : asked.models });
  const was = { defaultProvider, defaultModel };
  if (choice === undefined) return save(was, { defaultProvider: null, defaultModel: null });
  const name = wordsOf(choice, models);
  const slash = name.indexOf("/");
  const set = { defaultProvider: name.slice(0, slash), defaultModel: name.slice(slash + 1) };
  // As pi's /model saves it: a default outside of the list would never be started on.
  // A project without a list goes by the person's, so it gets that one with the model added.
  // One in its file stays, also an empty one or one that isn't used: it counts in the CLI.
  const own = now.enabledModels ?? [];
  const person = place === "global" || enabledModels !== null ? undefined : await files.read(placeOf("global", there, folder, context));
  if (person !== undefined && "refusal" in person) return person;
  const list = person === undefined ? own : (modelSettingsOf(person.values).enabledModels ?? []);
  if (list.length === 0 || list.includes(name) || (await listed(list, choice, offered, dir)) !== false) return save(was, set);
  const longer = [...list, name];
  // The person's list may hold what isn't used of a project's file, and one more entry may be too many. Such a list would count for nothing, so only the default is saved; the page says that it isn't in the list.
  if (place === "project" && projectModels({ ...now, enabledModels: longer }).note !== undefined) return save(was, set);
  return save({ ...was, enabledModels }, { ...set, enabledModels: longer });
}
