/**
 * agent-tools-text.ts — the tool prose both surfaces send, written once.
 *
 * The main session's tools and a subagent's twin are separate registrations, and
 * hand-kept copies drift: one surface keeps a sentence the other lost. The four
 * definitions that must read identically are built here, and the Agent tool's
 * text is the shared one (`shared/agent-tool.ts`), so a change to the prose cannot land on
 * one surface only. The Agent tool goes further: the root builds one frozen
 * spec (description included) and a child spreads the same object; a `cwd`
 * branch swaps in only a description listing its target's agents (#360).
 */

import { Type } from "@sinclair/typebox";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getAvailableTypes } from "./agent-types.js";
import { isolationParam } from "./invocation-config.js";
import { piHost } from "./pi-host.js";
import {
  AGENT_FIELD_TEXT,
  AGENT_PROMPT_SNIPPET,
  AGENT_TOOL_GUIDELINES,
  buildAgentToolDescription,
  buildTypeListText as buildSharedTypeListText,
  SUBAGENT_TOOL_NAMES,
} from "./shared/agent-tool.js";
import {
  LIST_AGENTS_DESCRIPTION,
  LIST_AGENTS_SNIPPET,
  SEND_MESSAGE_DESCRIPTION,
  SEND_MESSAGE_MESSAGE_TEXT,
  SEND_MESSAGE_SNIPPET,
  SEND_MESSAGE_TO_TEXT,
  TASK_STOP_DESCRIPTION,
  TASK_STOP_SNIPPET,
  TASK_STOP_TASK_ID_TEXT,
} from "./shared/tool-texts.js";
import type { AgentConfig } from "./shared/types.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

export { AGENT_PROMPT_SNIPPET, AGENT_TOOL_GUIDELINES, buildAgentToolDescription, SUBAGENT_TOOL_NAMES };

/** `SendMessage`'s description, snippet and parameter texts. */
export const SEND_MESSAGE_TOOL = {
  description: SEND_MESSAGE_DESCRIPTION,
  snippet: SEND_MESSAGE_SNIPPET,
  to: SEND_MESSAGE_TO_TEXT,
  message: SEND_MESSAGE_MESSAGE_TEXT,
  parameters: Type.Object({
    to: Type.String({ description: SEND_MESSAGE_TO_TEXT }),
    message: Type.String({ description: SEND_MESSAGE_MESSAGE_TEXT }),
  }),
} as const;

/** `TaskStop`'s description, snippet and parameter texts. */
export const TASK_STOP_TOOL = {
  description: TASK_STOP_DESCRIPTION,
  snippet: TASK_STOP_SNIPPET,
  taskId: TASK_STOP_TASK_ID_TEXT,
} as const;

/** `ListAgents`' description and snippet. The tool takes no parameters. */
export const LIST_AGENTS_TOOL = {
  description: LIST_AGENTS_DESCRIPTION,
  snippet: LIST_AGENTS_SNIPPET,
} as const;

/** The optional `name` parameter both Agent tools declare, in the same place and wording. */
export const AGENT_NAME_PARAM = Type.Optional(
  Type.String({ description: AGENT_FIELD_TEXT.name }),
);

/**
 * The `schedule` field, spread into the Agent schema only when the project
 * enables scheduling: disabled mode declares no field, so no model is taught
 * a parameter it cannot use.
 */
export const scheduleParamShape = {
  schedule: Type.Optional(
    Type.String({ description: AGENT_FIELD_TEXT.schedule }),
  ),
};

/**
 * The Agent tool's parameters. `isolation` and `schedule` are the project's
 * two gates: a refused parameter is absent from the schema, so a model filling
 * every optional field cannot select a mode the project refuses.
 */
export function agentToolParameters(args: { isolation: boolean; schedule: boolean }) {
  return Type.Object({
    prompt: Type.String({ description: AGENT_FIELD_TEXT.prompt }),
    description: Type.String({ description: AGENT_FIELD_TEXT.description }),
    name: AGENT_NAME_PARAM,
    subagent_type: Type.String({ description: AGENT_FIELD_TEXT.subagentType(piHost.agentDir()) }),
    max_turns: Type.Optional(
      Type.Number({
        description: AGENT_FIELD_TEXT.maxTurns,
        minimum: 1,
      }),
    ),
    ...isolationParam(args.isolation),
    cwd: Type.Optional(
      Type.String({ description: AGENT_FIELD_TEXT.cwd }),
    ),
    ...(args.schedule ? scheduleParamShape : {}),
  });
}

/** The Agent tool's parameters as `execute` sees them, kept inferred from the factory. */
export type AgentToolParams = ReturnType<typeof agentToolParameters>;

/** The Agent tool's definition, one object both surfaces register. */
export interface AgentToolSpec {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: AgentToolParams;
}

/**
 * The frozen spec: the root activation writes it at registration, every child
 * spreads it. A `/reload` replaces it; an already-built child keeps the tools
 * it was given.
 */
let agentToolSpec: AgentToolSpec | undefined;

/** Freeze the spec. Root registration only. */
export function setAgentToolSpec(spec: AgentToolSpec): void {
  agentToolSpec = spec;
}

/**
 * The frozen spec, or one built from the process registry when no root has
 * registered: a direct `runAgent` caller, or a unit test of the nested set.
 * The fallback declares `schedule` because the scheduler's flag is
 * activation-local and defaults on, and a child refuses the field at execute.
 */
export function getOrBuildAgentToolSpec(): AgentToolSpec {
  if (agentToolSpec) return agentToolSpec;
  return {
    name: SUBAGENT_TOOL_NAMES.AGENT,
    label: "Agent",
    description: buildAgentToolDescription({
      typeList: buildTypeListText(getAvailableTypes(), getAgentConfig),
      agentDir: piHost.agentDir(),
    }),
    promptSnippet: AGENT_PROMPT_SNIPPET,
    promptGuidelines: AGENT_TOOL_GUIDELINES,
    parameters: agentToolParameters({ isolation: isWorktreeIsolationEnabled(), schedule: true }),
  };
}

/** The full type list: one line per available agent, with its description, model and tools. */
export function buildTypeListText(
  types: readonly string[],
  configOf: (name: string) => AgentConfig | undefined,
): string {
  return buildSharedTypeListText({ builtinToolNames: BUILTIN_TOOL_NAMES }, types, configOf);
}
