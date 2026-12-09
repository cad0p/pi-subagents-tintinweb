/**
 * agent-tools-text.ts — the tool prose both surfaces send, written once.
 *
 * The main session's tools and a subagent's twin are separate registrations, and
 * hand-kept copies drift: one surface keeps a sentence the other lost. The four
 * definitions that must read identically are built here, and the Agent tool's
 * description is rendered by one builder, so a change to the prose cannot land on
 * one surface only. The Agent tool goes further: the root builds one frozen
 * spec (description included) and a child spreads the same object.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getAvailableTypes } from "./agent-types.js";
import { isolationParam } from "./invocation-config.js";
import type { ToolDescriptionMode } from "./settings.js";
import type { AgentConfig } from "./types.js";
import { shortModelLabel } from "./ui/agent-display.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

/**
 * Tool names registered by this extension: one source for the registrations (the main session's and a nested
 * agent's twin), the child exclusion list and the `ListAgents` factory. Our own tools, not pi built-ins, so they
 * cannot be derived from pi — but they only need naming once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  LIST_AGENTS: "ListAgents",
  SEND_MESSAGE: "SendMessage",
  TASK_STOP: "TaskStop",
} as const;

/** `SendMessage`'s description, snippet and parameter texts. */
export const SEND_MESSAGE_TOOL = {
  description:
    "Send a message to an agent. A running agent takes it as a steer after its current tool execution; " +
    "a queued agent gets it when its session starts. A finished agent is resumed with it and keeps its full " +
    "context, if you own it. The message is attributed to you, the sending agent, not to the user. " +
    "A session address (\"session:<name or id>\") is delivered to another pi session's main session. " +
    "A message whose frame carries from-session comes from another pi session on this machine, never from the " +
    "owner and never from an agent in this orchestration.",
  snippet: "Send a message to an agent by name or id (resumes a finished one you own)",
  to: 'The agent or pi session to message: a name, an id, a unique id prefix of at least 4 characters, "@parent" for the agent that spawned you, "main" for the main session, a wildcard such as "*" or "voice-*" (running and queued agents only), or "session:<name or id>" for another pi session on this machine. A bare name is resolved in this process first, so "session:" is what forces the other session.',
  message: "The message to send. The agent receives it framed as a message from you, not as the user's.",
  parameters: Type.Object({
    to: Type.String({
      description: 'The agent or pi session to message: a name, an id, a unique id prefix of at least 4 characters, "@parent" for the agent that spawned you, "main" for the main session, a wildcard such as "*" or "voice-*" (running and queued agents only), or "session:<name or id>" for another pi session on this machine. A bare name is resolved in this process first, so "session:" is what forces the other session.',
    }),
    message: Type.String({ description: "The message to send. The agent receives it framed as a message from you, not as the user's." }),
  }),
} as const;

/** `TaskStop`'s description, snippet and parameter texts. */
export const TASK_STOP_TOOL = {
  description:
    "Stop a running or queued agent in your own subtree: an agent you spawned, or any agent below it. " +
    "Its run unwinds now, and the children it spawned are stopped with it. The main session may stop any agent. " +
    "A nested child that its parent's end paused is stopped too: that clears the pause, so its parent is no longer " +
    "told to continue it. " +
    "An agent outside your subtree is refused, and the refusal names its owner. For a run, the agent's owner " +
    "receives the stopped notification.",
  snippet: "Stop an agent you own by name or id",
  taskId:
    "The agent to stop: a name, an exact id, or a unique id prefix of at least 4 characters. ListAgents shows the agents in this process.",
} as const;

/** `ListAgents`' description and snippet. The tool takes no parameters. */
export const LIST_AGENTS_TOOL = {
  description:
    "List every agent in this process with its name, id, owner, type, status, elapsed time, current tool and " +
    "last report line. The type is the id `subagent_type` takes. The result also lists the other pi sessions on " +
    "this machine with their names and session ids, which SendMessage reaches as \"session:<name or id>\". " +
    "Takes no parameters.",
  snippet: "List the agents in this process with their names, ids and status",
} as const;

/** The optional `name` parameter both Agent tools declare, in the same place and wording. */
export const AGENT_NAME_PARAM = Type.Optional(
  Type.String({
    description:
      "Optional readable name, 1-64 letters, digits, '_' or '-'; not 'main', 'user', 'system' or 'team-lead' and not id-shaped. Names address the agent in SendMessage and list in ListAgents.",
  }),
);

/**
 * The Agent tool's guidelines, one list for both surfaces. Each line is true of a
 * spawn from the main session and of one from a nested parent.
 */
export const AGENT_TOOL_GUIDELINES: string[] = [
  "Use Agent with specialized agents when the task matches an agent type's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
  "For broad codebase exploration or research, spawn Agent with an appropriate subagent_type (e.g. Explore). Otherwise use direct tools (read, grep, find) when the target is already known.",
  "Subagents run in the background. End your turn after launching them: you are woken when each one settles. Use ListAgents to see what is still running, and do not poll or sleep waiting for it.",
  "Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
  "Never delegate understanding — hand over the exact task, files, and what you already know.",
];

/** The Agent tool's snippet, the same line in both sessions' `<tools>` block. */
export const AGENT_PROMPT_SNIPPET = "Launch autonomous sub-agents for complex multi-step tasks";

/**
 * The `schedule` field, spread into the Agent schema only when the project
 * enables scheduling: disabled mode declares no field, so no model is taught
 * a parameter it cannot use.
 */
export const scheduleParamShape = {
  schedule: Type.Optional(
    Type.String({
      description:
        'Opt-in only — fire later instead of now. Omit to run immediately (the default, almost always correct). ' +
        'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
        'Interval delays are capped by the JS timer ceiling (~24.8 days); one-shot dates further out stay scheduled and arm at a later session start once closer. ' +
        'Incompatible with inherit_context. Returns job ID.',
    }),
  ),
};

/**
 * The Agent tool's parameters. `isolation` and `schedule` are the project's
 * two gates: a refused parameter is absent from the schema, so a model filling
 * every optional field cannot select a mode the project refuses.
 */
export function agentToolParameters(args: { isolation: boolean; schedule: boolean }) {
  return Type.Object({
    prompt: Type.String({ description: "The task for the agent to perform." }),
    description: Type.String({ description: "A short (3-5 word) description of the task (shown in UI)." }),
    name: AGENT_NAME_PARAM,
    subagent_type: Type.String({
      description: `The type of specialized agent to use. Custom agents from .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global) are also available.`,
    }),
    max_turns: Type.Optional(
      Type.Number({
        description: "Maximum number of agentic turns before stopping. Omit for the agent's own limit.",
        minimum: 1,
      }),
    ),
    inherit_context: Type.Optional(
      Type.Boolean({
        description:
          "If true, fork this conversation into the agent: the child's session is pi's own fork of this one at the spawn call, so its first request repeats this session's system prompt and messages (tool calls and results included) and the provider cache hits. Default: false (fresh context). Unpinned, the child runs this session's live model and thinking level; an agent's model: or thinking: pin runs the pin — a model: pin resolves its own thinking level too, as a non-fork spawn does — and a different model pays the cache miss. Refused when the child would get different tools or a different system prompt.",
      }),
    ),
    ...isolationParam(args.isolation),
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
      mode: getToolDescriptionMode(),
      typeList: buildTypeListText(getAvailableTypes(), getAgentConfig),
      compactTypeList: buildCompactTypeListText(getAvailableTypes(), getAgentConfig),
      agentDir: getAgentDir(),
      isolationGuideline: isolationGuidelineText(isWorktreeIsolationEnabled()),
      isolationCompactGuideline: isolationCompactGuidelineText(isWorktreeIsolationEnabled()),
      scheduleGuideline: scheduleGuidelineText(true),
    }),
    promptSnippet: AGENT_PROMPT_SNIPPET,
    promptGuidelines: AGENT_TOOL_GUIDELINES,
    parameters: agentToolParameters({ isolation: isWorktreeIsolationEnabled(), schedule: true }),
  };
}

/** The mode the Agent tool's description is built in, shared by both surfaces so neither can drift. */
let toolDescriptionMode: ToolDescriptionMode = "full";

/** The mode the Agent tool's description is built in. */
export function getToolDescriptionMode(): ToolDescriptionMode {
  return toolDescriptionMode;
}

/** Set the mode; it is read at the next registration, as the tool spec is built then. */
export function setToolDescriptionMode(mode: ToolDescriptionMode): void {
  toolDescriptionMode = mode;
}

/** An agent's tool scope as the type list prints it: "*" for all built-ins, else the list. */
export function formatToolsSuffix(cfg: AgentConfig | undefined): string {
  const tools = cfg?.builtinToolNames;
  if (!tools || tools.length === 0) return "*";
  const isFullSet = tools.length === BUILTIN_TOOL_NAMES.length && BUILTIN_TOOL_NAMES.every((tool) => tools.includes(tool));
  return isFullSet ? "*" : tools.join(", ");
}

/** The full type list: one line per available agent, with its description, model and tools. */
export function buildTypeListText(
  types: readonly string[],
  configOf: (name: string) => AgentConfig | undefined,
): string {
  return types
    .map((name) => {
      const cfg = configOf(name);
      const modelSuffix = cfg?.model ? ` (${shortModelLabel(cfg.model)})` : "";
      const toolsSuffix = ` (Tools: ${formatToolsSuffix(cfg)})`;
      return `- ${name}: ${cfg?.description ?? name}${modelSuffix}${toolsSuffix}`;
    })
    .join("\n");
}

/** First sentence of an agent description — for the compact type list. */
function firstSentence(text: string): string {
  const match = text.match(/^.*?[.!?](?=\s|$)/s);
  return (match ? match[0] : text).replace(/\s+/g, " ").trim();
}

/** The compact type list: one line per agent, first description sentence only. */
export function buildCompactTypeListText(
  types: readonly string[],
  configOf: (name: string) => AgentConfig | undefined,
): string {
  return types
    .map((name) => {
      const cfg = configOf(name);
      return `- ${name}: ${firstSentence(cfg?.description ?? name)} (Tools: ${formatToolsSuffix(cfg)})`;
    })
    .join("\n");
}

/** The worktree guideline for the full description, or "" when the project refuses worktrees. */
export function isolationGuidelineText(worktreeIsolation: boolean): string {
  return worktreeIsolation
    ? `\n- Use isolation: "worktree" to give the agent its own git worktree (safe parallel file modifications); leave it unset, or pass "off", for none. The worktree is removed when the agent finishes; if it made changes, they are committed to a branch and the branch is named in the result.`
    : "";
}

/** The shorter worktree guideline for the compact description. */
export function isolationCompactGuidelineText(worktreeIsolation: boolean): string {
  return worktreeIsolation
    ? `\n- isolation: "worktree" gives the agent its own git worktree (removed on completion); changes land on a branch named in the result.`
    : "";
}

/** The scheduling guideline, or "" when scheduling is off. */
export function scheduleGuidelineText(scheduling: boolean): string {
  return scheduling
    ? `\n- Use \`schedule\` only when the user explicitly asked for scheduled / recurring / delayed execution (e.g. "every Monday", "in an hour"). Don't auto-schedule from vague intent like "monitor X" — run once now or ask.`
    : "";
}

/** What the Agent tool's description is built from. */
export interface AgentToolDescriptionArgs {
  mode: ToolDescriptionMode;
  /** The full per-type list: name, description, model and tools. Built by the caller from its own registry. */
  typeList: string;
  /** The compact per-type list: name, first description sentence and tools. */
  compactTypeList: string;
  /** Where pi keeps global agent files. */
  agentDir: string;
  /** Rendered into the full description when worktree isolation is enabled; empty otherwise. */
  isolationGuideline: string;
  /** Rendered into the compact description when worktree isolation is enabled; empty otherwise. */
  isolationCompactGuideline: string;
  /** Rendered when scheduling is enabled; empty otherwise. */
  scheduleGuideline: string;
  /** The user's `.pi/agent-tool-description.md`, read by the caller; used by "custom". */
  customTemplate?: string;
}

/** The custom template's live placeholders, as the parts the caller supplies. */
function renderTemplate(template: string, args: AgentToolDescriptionArgs): string {
  const vars: Record<string, string> = {
    typeList: args.typeList,
    compactTypeList: args.compactTypeList,
    agentDir: args.agentDir,
    isolationGuideline: args.isolationGuideline,
    scheduleGuideline: args.scheduleGuideline,
  };
  // Replacement callback (not a string) — agent descriptions may contain `$&` etc.
  return template.replace(/\{\{(\w+)\}\}/g, (raw, name: string) => {
    if (name in vars) return vars[name];
    console.warn(`[pi-subagents] agent-tool-description.md: unknown placeholder ${raw} left as-is`);
    return raw;
  });
}

/** The compact Agent tool description: the same load-bearing facts at a fraction of the tokens (#91). */
function compactDescription(args: AgentToolDescriptionArgs): string {
  return `Launch an autonomous agent for complex, multi-step tasks. Agent types:
${args.compactTypeList}

Custom agents: .pi/agents/<name>.md (project) or ${args.agentDir}/agents/<name>.md (global).

Notes:
- description: 3-5 words (shown in UI). Prompts must be self-contained — the agent has not seen this conversation.
- You will be notified on subagent completion/failure — never poll or sleep.
- Verify an agent's claimed code changes before reporting work done.
- To continue a previously spawned agent, use SendMessage with the agent's name or ID as the \`to\` field — that resumes it with full context. A new Agent call starts a fresh agent with no memory of prior runs.${args.isolationCompactGuideline}`;
}

/** The full Agent tool description. */
function fullDescription(args: AgentToolDescriptionArgs): string {
  return `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${args.typeList}

Custom agents can be defined in .pi/agents/<name>.md (project) or ${args.agentDir}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — \`read\` for a known path, \`grep\`/\`find\` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When an agent finishes or fails, you will be notified on subagent completion/failure — do NOT poll or sleep waiting for it.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting work as done.
- To continue a previously spawned agent, use SendMessage with the agent's name or ID as the \`to\` field — that resumes it with full context. A new Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use SendMessage to send mid-run messages to a running subagent.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- Use inherit_context when the agent needs this conversation: the child is a fork of this session, so it sees the tool calls and results too and its first request repeats this session's prefix (the provider cache hits). It only works for an agent that keeps this session's tools and prompt, and it runs on this session's model and thinking level unless the agent pins them — a \`model:\` pin resolves its own thinking level too, as a non-fork spawn does.${args.isolationGuideline}${args.scheduleGuideline}

## Writing the prompt

Provide clear, detailed prompts so the agent can work autonomously. Brief it like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.`;
}

/**
 * Build the Agent tool's description for a surface: its mode, its own type list
 * and its own guidelines' gates. A custom template with no body falls back to
 * "full", because a stale fallback beats a blank tool description.
 */
export function buildAgentToolDescription(args: AgentToolDescriptionArgs): string {
  if (args.mode === "compact") return compactDescription(args);
  if (args.mode === "custom") {
    if (args.customTemplate) return renderTemplate(args.customTemplate, args);
    console.warn('[pi-subagents] toolDescriptionMode is "custom" but no agent-tool-description.md found — using "full"');
  }
  return fullDescription(args);
}
