// The engine as the npm package's Pi Roam plugin has it: the same one, and the CLI's rule for folders beside it
// (scripts/build-durable.mjs with PC_ENGINE_ENTRY). Here nobody asks about an agent file, so host.ts needs the rule.
export * from "../../src/durable/engine.js";
export { agentFileFolder } from "../../src/durable/spawn-folder.js";
export { agentFileRefusalText, projectOfAgentFile } from "../../src/shared/agent-file-trust.js";
