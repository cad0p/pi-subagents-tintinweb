/**
 * agent-profiles.ts — what `/agent` can put a chat on, for a host that has no pi session: each enabled agent type
 * with the model and level its file names, and `default`, the person's settings. As the CLI's `/agent`
 * (src/profile.ts), without its scope of models.
 */
import { getAvailableTypesIn } from "./agent-types.js";
import { FORK_TYPE } from "./default-agents.js";
import { type HostModels, isLevel, type ModelChoice, modelChoice } from "./model-choice.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentConfig } from "./types.js";

/** The profile that is pi's own settings, not an agent file. */
const DEFAULT_PROFILE = "default";

/** One of them, its words fit for one line. What it changes is `choice`, only `thinking`, or nothing. */
export type AgentProfile = {
  readonly name: string;
  readonly description: string;
  /** The model in the person's words. Left out: the chat keeps its own. */
  readonly model?: string;
  readonly choice?: ModelChoice;
  /** The level of a file that names no model. */
  readonly thinking?: string;
  /** Why it can't be applied. */
  readonly refusal?: string;
};

function pinned(name: string, description: string, config: AgentConfig, host: HostModels): AgentProfile {
  const row = { name: toSingleLine(name), description: toSingleLine(description), model: toSingleLine(config.model ?? "") };
  const made = modelChoice(config, host);
  // Never undefined: the config names a model.
  if (made === undefined || "missing" in made) return { ...row, refusal: `no provider here for ${row.model}` };
  const { thinking } = made.choice;
  return thinking === undefined || isLevel(thinking) ? { ...row, choice: made.choice } : { ...row, refusal: noLevel(thinking) };
}

const noLevel = (thinking: string) => `no thinking level "${toSingleLine(thinking)}"`;

/** A file that names no model: the chat keeps its own. */
function unpinned(name: string, description: string, { thinking }: AgentConfig): AgentProfile {
  const row = { name: toSingleLine(name), description: toSingleLine(description) };
  if (!thinking) return row;
  return isLevel(thinking) ? { ...row, thinking } : { ...row, refusal: noLevel(thinking) };
}

/** `default` first, as the CLI lists them; a subagent has none (`withDefault` false). */
export function agentProfiles(registry: Map<string, AgentConfig>, host: HostModels, withDefault: boolean): AgentProfile[] {
  const profiles: AgentProfile[] = [];
  if (withDefault) {
    const { defaultProvider, defaultModel } = host.settings();
    const description = "The model of your pi settings";
    profiles.push(
      defaultProvider && defaultModel
        ? pinned(DEFAULT_PROFILE, description, { name: DEFAULT_PROFILE, model: `${defaultProvider}/${defaultModel}` } as AgentConfig, host)
        : { name: DEFAULT_PROFILE, description, refusal: "settings name no defaultProvider/defaultModel" },
    );
  }
  for (const name of getAvailableTypesIn(registry)) {
    const config = registry.get(name);
    // The fork is a chat's own request over again: it has no file to run as.
    if (config === undefined || name === FORK_TYPE) continue;
    const description = config.description || name;
    profiles.push(config.model ? pinned(name, description, config, host) : unpinned(name, description, config));
  }
  return profiles;
}
