/**
 * profile-rules.ts — the agent profiles for Pi Roam's worker AND its server, bundled as profile-rules.js: a server script
 * may not import what the engine does (`/v1/worker`), and a chat that isn't made yet has no worker to ask.
 */
export { readProviderNaming } from "@cad0p/pi-fallback-provider/providers";
export type { AgentConfig, AgentFields, HostModels, ModelList, ModelRow, ModelSettings, PersonEnv, PersonFiles, SettingKey } from "../shared/index.js";
export {
  agentFields,
  agentFolders,
  agentModels,
  agentNameProblem,
  agentPlace,
  agentProfiles,
  agentTextProblem,
  CUSTOM_PROFILE,
  DEFAULT_AGENTS,
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  DISABLED_AGENT_TEXT,
  disabledAgentText,
  durableHost,
  ejectedAgentText,
  enabledAgentText,
  FORK_TYPE,
  findAgentFile,
  hasBuiltIn,
  IMPLICIT_FALLBACK,
  implicitFallbackProblem,
  isFallbackResolvableIn,
  isLevel,
  modelSettingsOf,
  modelSpec,
  NO_FALLBACK,
  NUMBER_RANGES,
  newAgentText,
  parseFrontmatter,
  personRules,
  profilePins,
  projectModels,
  READ_ONLY_TOOLS,
  readPersonFiles,
  SETTING_KEYS,
  settingPatch,
  settingsFiles,
  settingsUnreadText,
  settingText,
  startingModel,
  toSingleLine,
  withAgentFields,
  withAgentModels,
  withinProfile,
} from "../shared/index.js";
export { withProjectSettings } from "./pi-settings.js";
export { PI_TOOL_NAMES } from "./pi-tool-names.js";
export { accountName, chatModels, isBuiltInProvider, modelList, nextPick, type OfferedRow, type ProfilePick, pickedModels, providerName, stepModel } from "./profile-models.js";
