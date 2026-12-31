/**
 * agent-profiles.ts — what `/agent` can put a chat on, for a host that has no pi session: each enabled agent type
 * with the model and level its file names, and `default`, the person's settings. As the CLI's `/agent`
 * (src/profile.ts), without its scope of models.
 */
import { type AgentPlace, agentPlace } from "./agent-file-edit.js";
import { getAvailableTypesIn } from "./agent-types.js";
import { FORK_TYPE } from "./default-agents.js";
import { type HostModels, isLevel, levelOf, type ModelChoice, modelChoice } from "./model-choice.js";
import { DEFAULT_PROFILE, type ProfilePins } from "./profile-state.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentConfig } from "./types.js";

/** One of them, its words fit for one line. What it changes is `choice`, only `thinking`, or nothing. */
export type AgentProfile = {
  readonly name: string;
  /** The model in the person's words. Left out: the chat keeps its own. */
  readonly model?: string;
  readonly choice?: ModelChoice;
  /** Nobody names a level for `choice`: a chat keeps its own, as pi does when it switches models. */
  readonly keepsLevel?: true;
  /** The level of a file that names no model. */
  readonly thinking?: string;
  /** Why it can't be applied. */
  readonly refusal?: string;
  /** Where its file is, for whoever changes it; none for one that has no file of its own to change. */
  readonly from?: AgentPlace | "built-in";
};

function pinned(name: string, config: AgentConfig, host: HostModels): AgentProfile {
  const row = { name: toSingleLine(name), model: toSingleLine(config.model ?? "") };
  const made = modelChoice(config, host);
  // Never undefined: the config names a model.
  if (made === undefined || "missing" in made)
    return { ...row, refusal: made?.unsure === true ? `which account here is the one of ${row.model} can't be told` : `no provider here for ${row.model}` };
  const { thinking } = made.choice;
  if (thinking !== undefined && !isLevel(thinking)) return { ...row, refusal: noLevel(thinking) };
  return { ...row, choice: made.choice, ...(levelOf(config, made.named, host.settings()) === undefined ? { keepsLevel: true } : {}) };
}

const noLevel = (thinking: string) => `no thinking level "${toSingleLine(thinking)}"`;

/** A file that names no model: the chat keeps its own. */
function unpinned(name: string, { thinking }: AgentConfig): AgentProfile {
  const row = { name: toSingleLine(name) };
  if (!thinking) return row;
  return isLevel(thinking) ? { ...row, thinking } : { ...row, refusal: noLevel(thinking) };
}

/** `default` first, as the CLI lists them; a subagent has none (`withDefault` false). */
export function agentProfiles(registry: Map<string, AgentConfig>, host: HostModels, withDefault: boolean): AgentProfile[] {
  const profiles: AgentProfile[] = [];
  if (withDefault) {
    const { defaultProvider, defaultModel } = host.settings();
    profiles.push(
      defaultProvider && defaultModel
        ? pinned(DEFAULT_PROFILE, { name: DEFAULT_PROFILE, model: `${defaultProvider}/${defaultModel}` } as AgentConfig, host)
        : { name: DEFAULT_PROFILE, model: "(not set)", refusal: "settings name no defaultProvider/defaultModel" },
    );
  }
  for (const name of getAvailableTypesIn(registry)) {
    const config = registry.get(name);
    // The fork is a chat's own request over again: it has no file to run as.
    if (config === undefined || name === FORK_TYPE) continue;
    // A name that isn't fit for one line couldn't be asked for by it.
    const from = toSingleLine(name) === name && (config.sourcePath !== undefined || config.isDefault === true) ? { from: agentPlace(config) } : {};
    profiles.push({ ...(config.model ? pinned(name, config, host) : unpinned(name, config)), ...from });
  }
  return profiles;
}

/**
 * What the label of a chat run as `name` compares against, its models by the host's own ids. As the CLI's: `default` pins
 * the settings' model at any level, a type only what its file names; a type whose file is gone pins nothing.
 */
export function profilePins(name: string, config: AgentConfig | undefined, host: HostModels): ProfilePins<{ provider: string; id: string }> {
  if (name === DEFAULT_PROFILE) {
    const { defaultProvider, defaultModel } = host.settings();
    if (!defaultProvider || !defaultModel) return { scope: true };
    const provider = host.providerOf(defaultProvider);
    return { model: provider === undefined ? null : { provider, id: defaultModel }, scope: true };
  }
  if (config === undefined) return {};
  const scope = config.scopedModels === false || Array.isArray(config.scopedModels);
  if (!config.model) return { thinking: config.thinking, scope };
  const made = modelChoice(config, host);
  if (made === undefined || "missing" in made) return { model: null, thinking: config.thinking, scope };
  const { provider, model } = made.choice;
  return { model: { provider, id: model }, thinking: config.thinking ?? made.named.thinking, scope };
}
