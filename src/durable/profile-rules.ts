/**
 * profile-rules.ts — the agent profiles for Pi Roam's worker AND its server, bundled as profile-rules.js: a server script
 * may not import what the engine does (`/v1/worker`), and a chat that isn't made yet has no worker to ask.
 */
export { readProviderNaming } from "@cad0p/pi-fallback-provider/providers";
export type { AgentConfig, AgentFields, HostModels, ModelList, ModelRow, PersonEnv, PersonFiles } from "../shared/index.js";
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
  DISABLED_AGENT_TEXT,
  disabledAgentText,
  durableHost,
  ejectedAgentText,
  enabledAgentText,
  findAgentFile,
  FORK_TYPE,
  hasBuiltIn,
  isLevel,
  modelSpec,
  newAgentText,
  parseFrontmatter,
  personRules,
  profilePins,
  READ_ONLY_TOOLS,
  readPersonFiles,
  toSingleLine,
  withAgentFields,
  withAgentModels,
  withinProfile,
} from "../shared/index.js";
export { PI_TOOL_NAMES } from "./pi-tool-names.js";
export { accountName, chatModels, modelList, nextPick, type OfferedRow, type ProfilePick, pickedModels, providerName, stepModel } from "./profile-models.js";
