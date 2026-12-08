/**
 * fork.ts — the `inherit_context` gate.
 *
 * An inherit_context call can only share its parent's request prefix when the
 * child gets the parent's tools and the parent's prompt. #267's fork projects the
 * parent's prompt and messages onto the child, and it does not override an
 * agent's declared tool set or its own prompt, so a leaf, a declared tool list or
 * an own-prompt agent cannot come out byte-identical. Those configs are refused
 * here, before any record exists, so the main Agent tool, the nested one and the
 * RPC all answer the same text.
 */

import { resolve } from "node:path";
import type { AgentConfig, IsolationMode } from "./types.js";

/** Everything the gate reads: values the caller already resolved, never a second read of the agent file. */
export interface InheritContextRequest {
  /** The type as the caller asked for it, for the refusal text. */
  type: string;
  agentConfig: AgentConfig | undefined;
  /** Nesting depth of the CHILD being spawned. */
  childDepth: number;
  /** The inherited cap, tightened by the agent's own below. */
  maxSubagentDepth: number;
  /** Resolved by the Agent tool (agent config first), passed through by the RPC. */
  isolation: IsolationMode | undefined;
  /** An explicit spawn cwd, already validated. */
  cwd: string | undefined;
  /** The parent's own working directory. */
  parentCwd: string;
}

/** The knobs a config sets to demand its own tools. */
function ownToolKnobs(agent: AgentConfig): string[] {
  const knobs: string[] = [];
  if (agent.builtinToolNames !== undefined) knobs.push("tools:");
  if (agent.extSelectors?.length) knobs.push("tools: ext:");
  if (agent.disallowedTools?.length) knobs.push("disallowed_tools:");
  if (agent.extensions !== true) knobs.push("extensions:");
  if (agent.excludeExtensions?.length) knobs.push("exclude_extensions:");
  return knobs;
}

/** The knobs a config sets to demand its own system prompt. */
function ownPromptKnobs(agent: AgentConfig): string[] {
  const knobs: string[] = [];
  if (agent.promptMode === "replace") knobs.push("prompt_mode: replace");
  if (agent.systemPrompt.trim()) knobs.push("systemPrompt");
  if (agent.memory) knobs.push("memory");
  if (Array.isArray(agent.skills) && agent.skills.length > 0) knobs.push("skills:");
  return knobs;
}

/**
 * Why this fork would miss the parent's prefix, or undefined when it would not.
 * Every applicable reason is listed, in this order, so a call that trips two
 * names both.
 */
export function inheritContextRefusal(request: InheritContextRequest): string | undefined {
  const reasons: string[] = [];
  const agent = request.agentConfig;
  const cap = agent?.maxSubagentDepth === undefined
    ? request.maxSubagentDepth
    : Math.min(request.maxSubagentDepth, agent.maxSubagentDepth);

  if (request.childDepth >= cap) {
    reasons.push(
      `the child would be at the nesting depth cap (depth ${request.childDepth} of ${cap}), so it would not carry Agent or TaskStop`,
    );
  }
  const tools = agent ? ownToolKnobs(agent) : [];
  if (tools.length > 0) {
    reasons.push(`agent "${request.type}" declares its own tool set (${tools.join(", ")}), so its tools would differ from yours`);
  }
  const prompt = agent ? ownPromptKnobs(agent) : [];
  if (prompt.length > 0) {
    reasons.push(`agent "${request.type}" has its own system prompt (${prompt.join(", ")}), so its prompt would differ from yours`);
  }
  if (request.isolation === "worktree") {
    reasons.push("the child would run in a worktree, so its working directory and system prompt would differ");
  } else if (request.cwd !== undefined && resolve(request.cwd) !== resolve(request.parentCwd)) {
    reasons.push(`the child would run at a different working directory ("${request.cwd}"), so its prompt would differ`);
  }

  if (reasons.length === 0) return undefined;
  return `Cannot use inherit_context: ${reasons.join("; ")}. Start it without inherit_context, or spawn a child with your tools and prompt.`;
}
