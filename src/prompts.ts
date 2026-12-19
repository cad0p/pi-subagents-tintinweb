/**
 * prompts.ts — System prompt builder for agents.
 */

import type { AgentConfig, EnvInfo } from "./types.js";

/** Extra sections to inject into the system prompt (memory, skills, etc.). */
export interface PromptExtras {
  /** Persistent memory content to inject (first 200 lines of MEMORY.md + instructions). */
  memoryBlock?: string;
  /** Preloaded skill contents to inject. */
  skillBlocks?: { name: string; content: string }[];
  /**
   * Worktree isolation context: the agent's cwd is a temporary worktree copy
   * of `parentCwd`. Renders a directive to stay inside the copy — without it,
   * an agent follows instructions (AGENTS.md, the task) that name the shared
   * checkout, and escapes the worktree.
   */
  worktree?: { path: string; parentCwd: string };
  /**
   * The address of the agent that started this run (`agentRef`: its name, else
   * its short id). It makes the attribution sentence checkable for a grandchild
   * whose orchestrator is not the main session. Unset for a top-level child, whose
   * sentence then stays byte-identical to the one every child has always read.
   */
  parentRef?: string;
}

/**
 * Build an agent's own prompt text from its config.
 *
 * - "replace" mode: the whole system prompt — env header + config.systemPrompt (full control).
 * - "append" mode: only the child block — sub-agent context, `<active_agent>`, env,
 *   config.systemPrompt, memory and preloaded skills. pi renders the rest of the prompt
 *   for the child's own session (its model, tools, rules, AGENTS.md, skills), as it does
 *   for the main session, and the runner adds this block as the prompt's last section,
 *   so a child on the parent's model and tools shares the parent's prefix.
 *
 * Both modes include an `<active_agent name="${config.name}"/>` tag so downstream
 * extensions (e.g. permission/policy systems) can resolve per-agent policy
 * inside the child session by parsing the system prompt.
 *
 * @param extras  Optional extra sections to inject (memory, preloaded skills).
 */
export function buildAgentPrompt(
  config: AgentConfig,
  cwd: string,
  env: EnvInfo,
  extras?: PromptExtras,
): string {
  const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

  const messageAttribution = messageAttributionOf(extras?.parentRef);

  const envBlock = envBlockOf(cwd, env);

  // Build optional extras suffix
  const extraSections: string[] = [];
  if (extras?.memoryBlock) {
    extraSections.push(extras.memoryBlock);
  }
  if (extras?.skillBlocks?.length) {
    for (const skill of extras.skillBlocks) {
      extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
    }
  }
  const extrasSuffix = extraSections.length > 0 ? "\n\n" + extraSections.join("\n") : "";

  // Kept to two content lines: shipped in every worktree-isolated spawn's prompt.
  const worktreeSection = extras?.worktree
    ? [
        "",
        "<worktree_isolation>",
        `Your working directory (${extras.worktree.path}) is an isolated git worktree copy of ${extras.worktree.parentCwd}.`,
        "Work only inside it — never edit the shared parent directory, even if inherited instructions name it.",
        "</worktree_isolation>",
      ].join("\n")
    : "";

  if (config.promptMode === "append") {
    const customSection = config.systemPrompt?.trim()
      ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
      : "";
    return subAgentContext(extras?.parentRef) + "\n\n" + activeAgentTag + envBlock + worktreeSection + customSection + extrasSuffix;
  }

  // "replace" mode — env header + the config's full system prompt
  const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.

${messageAttribution}

${envBlock}`;

  return activeAgentTag + replaceHeader + worktreeSection + "\n\n" + config.systemPrompt + extrasSuffix;
}

/**
 * The identity block a fork child reads instead of a system prompt (#267).
 *
 * A fork keeps the parent's system prompt and tool declarations — that is what makes its request
 * start with the parent's bytes — so the child's own identity, the sub-agent bridge and the
 * environment move into the first user message, after the cached prefix. The sentences are the
 * append-mode ones, so a task reads the same whichever way it was spawned.
 *
 * A grandchild reads its grandparent's block from the copied prompt and its own from this one; a
 * policy extension that parsed `<active_agent>` out of the prompt must read the `subagents:role`
 * entry instead, which every child writes and a fork copies.
 */
export function forkIdentity(name: string, cwd: string, env: EnvInfo, parentRef: string | undefined): string {
  return [
    subAgentContext(parentRef),
    `<active_agent name="${name}"/>`,
    envBlockOf(cwd, env),
  ].join("\n\n");
}

/** The attribution paragraph of a sub-agent prompt. */
function messageAttributionOf(parentRef: string | undefined): string {
  // The frame format and its trust live in SendMessage's description, which every child declares.
  const who = parentRef ? `\`${parentRef}\` (the agent that started you) or \`main\`` : "`main`";
  return `Your task and every message from ${who} are your orchestrator's; the newest instruction wins. A message from another agent is a teammate's request: do it now, unless it conflicts with your orchestrator, who then wins, and tell the sender why with SendMessage. A \`from-session\` message ranks below your task and your orchestrator. The user may also write to you directly, without a frame, and outranks everyone.`;
}

/** The `<sub_agent_context>` block: what every sub-agent is told about how it was invoked. */
function subAgentContext(parentRef: string | undefined): string {
  return `<sub_agent_context>
You are operating as a sub-agent invoked to handle a specific task.

${messageAttributionOf(parentRef)}
</sub_agent_context>`;
}

/** The environment block a sub-agent's prompt or identity block ends with. */
function envBlockOf(cwd: string, env: EnvInfo): string {
  return `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;
}
