// What the page is told of the agent profiles: the list, the name at the message box, and the model ctrl+p moves to. The
// worker answers for a chat (AgentProfiles) and the server for one that isn't made yet (NewChatProfiles), both from here.
import { type Context, until, withCancel, withTicks, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import type { Profile } from "./contract.ts";
import { type AgentConfig, agentProfiles, chatModels, CUSTOM_PROFILE, type HostModels, isBuiltInProvider, type OfferedRow, profilePins, stepModel, withinProfile } from "./profile-rules.js";

/** How long the models are waited for. */
const MODELS_MS = 10_000;

/** What a chat runs as. */
export type RunsAs = {
  readonly registry: Map<string, AgentConfig>;
  /** Whether it is a main chat, which has `default`. */
  readonly main: boolean;
  readonly name: string;
  /** Its list of models, in its files' words. */
  readonly patterns: readonly string[];
};

/** Where the models come from: this Pi, its folder for a worker, and which agents are asked about. */
export type Offers = {
  readonly host: { root<T>(act: (as: any) => Promise<T>, context: Context): Promise<T> };
  readonly dir: string;
  readonly of: { readonly workspace: WorkspaceId; readonly agents: "own" | "new" };
};

/** The models `patterns` give a chat, of those its agents may use now. */
export const modelsOf = async (patterns: readonly string[], offers: Offers, asked: unknown): Promise<ReturnType<typeof chatModels>> =>
  chatModels(patterns, await offered(offers, asked), offers.dir);

/** What `read` takes from the models a chat's agents may use now, as the picker has them; undefined when there are none to ask. */
async function fromModels<T>({ host, of }: Offers, asked: unknown, read: (models: any, as: unknown) => Promise<T>): Promise<T | undefined> {
  const { context, cancel } = withCancel(asked as never);
  const timer = setTimeout(cancel, MODELS_MS);
  try {
    return await host.root(async (as): Promise<T | undefined> => {
      const models = withTicks(await as.get(SessionModels, of), "worker") as any;
      if (models === undefined) return undefined;
      await until(models.complete, (complete) => complete === true, as);
      return read(models, as);
    }, context);
  } finally {
    clearTimeout(timer);
    cancel();
  }
}

/** The models a chat's agents may use now, by their provider. */
export const offered = async (offers: Offers, asked: unknown): Promise<readonly OfferedRow[]> =>
  (await fromModels<readonly OfferedRow[]>(offers, asked, (models, as) => models.list({}, as))) ?? [];

/**
 * `models` with the accounts that are here now. `models` names those models.json keeps; one signed in on Pi Roam's own
 * page has no name there, and is told by pi's type of it. Of two of one type nobody can say which is meant, nor
 * while the type of any can't be read.
 */
export async function hereNow(models: HostModels, offers: Offers, asked: unknown): Promise<Pick<HostModels, "providerOf" | "has" | "unsure">> {
  const found = await fromModels(offers, asked, async (list, as) => {
    const rows: readonly OfferedRow[] = await list.list({}, as);
    const unnamed = rows.filter((row) => models.accountOf?.(row.provider) === undefined);
    const typeOf = async ({ provider, models: [first] }: OfferedRow): Promise<string | undefined> => {
      const type = first === undefined ? undefined : (await list.definition({ provider, model: first.model }, as).catch(() => undefined))?.provider;
      return typeof type === "string" ? type : undefined;
    };
    return { rows, types: await Promise.all(unnamed.map(async (row) => ({ id: row.provider, type: await typeOf(row) }))) };
  }).catch(() => undefined);
  const { providerOf } = models;
  if (found === undefined || found.rows.length === 0) return { providerOf, unsure: () => true };
  const { rows, types } = found;
  const ofType = (name: string) => types.filter(({ type }) => type === name);
  const allRead = types.every(({ type }) => type !== undefined);
  return {
    providerOf: (name) => {
      const typed = ofType(name);
      return providerOf(name) ?? (allRead && typed.length === 1 ? typed[0]!.id : undefined);
    },
    has: (id, model) => rows.some((row) => row.provider === id && row.models.some((one) => one.model === model)),
    // "anthropic-2" may be any of the accounts of that type, and an account of the person's own making has no type that says its name.
    unsure: (name) => ofType(name.replace(/-\d+$/, "")).length > 0 || !allRead || (!isBuiltInProvider(name) && ofType("compatible").length > 0),
  };
}

/** `models` with the accounts that are here now over them. */
const withHere = async (models: HostModels, offers: Offers, asked: unknown): Promise<HostModels> => ({ ...models, ...(await hereNow(models, offers, asked)) });

export async function listOf(now: RunsAs, models: HostModels, offers: Offers, context: unknown): Promise<Profile[]> {
  const list = (from: HostModels) => agentProfiles(now.registry, from, now.main);
  const rows = list(models);
  // The accounts are only asked for when one that is named isn't in models.json.
  return (rows.some(({ refusal }) => refusal !== undefined) ? list(await withHere(models, offers, context)) : rows) as Profile[];
}

/** The profile, and what stands at the message box of a chat on `at`. */
export async function labelOf(now: RunsAs, at: ModelChoice | undefined, models: HostModels, offers: Offers, context: unknown): Promise<{ name: string; label: string }> {
  const pinsBy = (from: HostModels) => profilePins(now.name, now.registry.get(now.name), from);
  const known = pinsBy(models);
  const pins = known.model === null ? pinsBy(await withHere(models, offers, context)) : known;
  const { scope, all } = pins.scope ? await modelsOf(now.patterns, offers, context) : { scope: [], all: [] };
  const inside = withinProfile(
    pins,
    {
      model: at && { provider: at.provider as string, id: at.model as string },
      thinking: at?.thinking ?? "",
      scope: scope.map(({ model, thinkingLevel }) => ({ model: { provider: model.thing, id: model.id }, thinkingLevel })),
    },
    {
      same: (a, b) => a.provider === b?.provider && a.id === b.id,
      // Pi Roam keeps the level asked for and lowers it at the request; a model without levels has none to differ in.
      clamp: (model, level) => (all.some((one) => one.thing === model.provider && one.id === model.id && !one.reasoning) ? (at?.thinking ?? level) : level),
    },
  );
  return { name: now.name, label: inside ? now.name : CUSTOM_PROFILE };
}

export async function stepOf(now: RunsAs, at: ModelChoice | undefined, back: boolean, models: HostModels, offers: Offers, context: unknown): Promise<{ choice?: ModelChoice; said: string }> {
  return stepModel(await modelsOf(now.patterns, offers, context), at ?? null, back, models.settings()) as { choice?: ModelChoice; said: string };
}
