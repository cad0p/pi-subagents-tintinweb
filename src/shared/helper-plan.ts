/**
 * helper-plan.ts — what one `Agent` call starts, by the person's agent files and settings, for a host without a pi
 * session: which type it is, what it runs on, which tools and how many turns it may use, or why it is refused.
 *
 * How the helper is then started is the host's: a conversation of Pi Roam's session, a chat of its own in bb.
 */
import { formatToolsSuffix } from "./agent-tool.js";
import { buildAgentRegistry, getAgentConfigIn, IMPLICIT_FALLBACK, resolveSpawnTypeIn } from "./agent-types.js";
import { loadCustomAgents } from "./custom-agents.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import type { Host } from "./host.js";
import { type HostModels, type ModelChoice, modelChoice } from "./model-choice.js";
import { buildAgentPrompt, type PromptExtras } from "./prompts.js";
import { DEFAULT_SETTINGS, loadSettings, type SubagentsSettings } from "./settings.js";
import { modelMissingText, modelUnsureRefusal, notItsModelText, unknownTypeText } from "./tool-texts.js";
import type { AgentConfig, EnvInfo } from "./types.js";

/** The person's settings and agent types, as their files are now. */
export type PersonRules = {
  readonly settings: SubagentsSettings & typeof DEFAULT_SETTINGS;
  readonly registry: Map<string, AgentConfig>;
  readonly host: Host;
};

export function personRules(host: Host, cwd: string, settings = loadSettings(host, cwd)): PersonRules {
  return {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    registry: buildAgentRegistry(loadCustomAgents(host, cwd, false), { disableDefaults: settings.disableDefaultAgents === true }),
    host,
  };
}

/** What a call starts. */
export type HelperPlan = {
  readonly type: string;
  readonly config: AgentConfig;
  /** The lines before the answer: the type it asked for isn't known, or it isn't on its file's model. Empty otherwise. */
  readonly note: string;
  /** What it starts on, in the host's name and in the file's; undefined: its chat's own model. */
  readonly model?: { readonly choice: ModelChoice; readonly named: ModelChoice };
  /**
   * The tools its file names, or null for everything its parent has: a file that names the whole set (or none, which
   * the loader reads as the whole set) inherits, as in the CLI.
   */
  readonly tools: string[] | null;
  readonly maxTurns?: number;
  /** `note` says that it isn't on its file's model; what it is on instead is the host's to say, by `runsOnText`. */
  readonly lacks?: true;
};

/** `lacks`: the account its file names isn't among those of `models`, which may not know every one that is here. */
export type PlanRefusal = { readonly refusal: string; readonly lacks?: true };

export function helperPlan(
  { settings, registry, host }: PersonRules,
  call: { subagent_type?: unknown; max_turns?: unknown },
  models: HostModels | undefined,
  /** Whether this host can give an agent its own instructions in place of the session's. */
  replaces = false,
): HelperPlan | PlanRefusal {
  const resolved = resolveSpawnTypeIn(registry, call.subagent_type, settings.fallbackSubagent);
  if (!resolved.ok) return { refusal: resolved.message };
  const { type } = resolved;
  // The tier an unresolvable type runs as when the person named no fallback and nothing claims the name: the CLI's
  // hardcoded all-tools general-purpose. A person who wants it refused sets `fallbackSubagent: "none"`.
  const config = getAgentConfigIn(registry, type) ?? (type === IMPLICIT_FALLBACK ? DEFAULT_AGENTS.get(IMPLICIT_FALLBACK) : undefined);
  if (config === undefined) return { refusal: unknownTypeText(type) };
  if (config.promptMode === "replace" && !replaces)
    return {
      refusal:
        'Agent type "' + type + '" asks to replace the session\'s instructions (prompt_mode: replace); this host appends ' +
        "an agent's instructions to its own, so it cannot run here. Use a type with prompt_mode: append.",
    };
  const model = modelChoice(config, models);
  const unknown = resolved.fellBackFrom === undefined ? "" : 'Note: Unknown agent type "' + resolved.fellBackFrom + '" — using ' + type + ".\n";
  const tools = formatToolsSuffix(host, config) === "*" ? null : (config.builtinToolNames ?? null);
  const maxTurns = config.maxTurns ?? (typeof call.max_turns === "number" ? call.max_turns : undefined);
  const turns = maxTurns === undefined ? {} : { maxTurns };
  // One the settings name is the host's to refuse: the folder the agent is started for may name another.
  const missing = model !== undefined && "missing" in model;
  if (missing && config.model) {
    // THE CLI'S RULE: a type whose model isn't here is refused, never moved to another model.
    if (config.shipped !== true) return { refusal: model.unsure === true ? modelUnsureRefusal(type, model.missing) : modelMissingText(type, model.missing), lacks: true };
    // But nobody here chose the model of a file the host shipped, so a person without that account still gets the agent.
    const { model: _model, thinking: _thinking, ...rest } = config;
    return { type, config: rest, note: unknown + "Note: " + type + " " + notItsModelText(model.missing.provider, model.unsure) + ".\n", tools, ...turns, lacks: true };
  }
  return {
    type,
    config,
    note: unknown,
    ...(model === undefined || missing ? {} : { model }),
    tools,
    ...turns,
  };
}

/** What the CLI adds to a child's prompt (append mode): that it is a helper and whose, where it works, its file's text. */
export function helperInstructions(
  config: AgentConfig,
  cwd: string,
  env: EnvInfo | undefined,
  parentRef?: string,
  worktree?: { path: string; parentCwd: string },
  extras: Pick<PromptExtras, "skillBlocks"> = {},
): string {
  return buildAgentPrompt(config, cwd, env ?? { isGitRepo: false, branch: "", platform: process.platform }, { ...extras, parentRef, worktree });
}
