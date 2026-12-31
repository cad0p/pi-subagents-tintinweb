// What the page is told of the agent profiles: the list, the name at the message box, and the model ctrl+p moves to. The
// worker answers for a chat (AgentProfiles) and the server for one that isn't made yet (NewChatProfiles), both from here.
import { type Context, until, withCancel, withTicks, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import type { Profile } from "./contract.ts";
import { type AgentConfig, agentProfiles, chatModels, CUSTOM_PROFILE, type HostModels, type OfferedRow, profilePins, stepModel, withinProfile } from "./profile-rules.js";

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

/** The models a chat's agents may use now, by their provider. */
export async function offered({ host, of }: Offers, asked: unknown): Promise<readonly OfferedRow[]> {
  const { context, cancel } = withCancel(asked as never);
  const timer = setTimeout(cancel, MODELS_MS);
  try {
    return await host.root(async (as): Promise<readonly OfferedRow[]> => {
      const models = withTicks(await as.get(SessionModels, of), "worker") as any;
      if (models === undefined) return [];
      await until(models.complete, (complete) => complete === true, as);
      return models.list({}, as);
    }, context);
  } finally {
    clearTimeout(timer);
    cancel();
  }
}

/** Whether a provider here has a model now; undefined when the models can't be read. */
export async function hasNow(offers: Offers, asked: unknown): Promise<HostModels["has"]> {
  const rows = await offered(offers, asked).catch(() => []);
  return rows.length === 0 ? undefined : (id, model) => rows.some((row) => row.provider === id && row.models.some((one) => one.model === model));
}

export const listOf = (now: RunsAs, models: HostModels): Profile[] => agentProfiles(now.registry, models, now.main) as Profile[];

/** The profile, and what stands at the message box of a chat on `at`. */
export async function labelOf(now: RunsAs, at: ModelChoice | undefined, models: HostModels, offers: Offers, context: unknown): Promise<{ name: string; label: string }> {
  const pins = profilePins(now.name, now.registry.get(now.name), models);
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
