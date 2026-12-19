/**
 * fork.ts — the fork gate and the fork projection (#267, #304, #366).
 *
 * A `fork` child is a real fork of its parent's session: pi's
 * `createBranchedSession` copies the parent's branch up to the spawn call into a fresh session
 * file, so the child's request starts with the parent's own bytes and the provider cache hits.
 * That only holds when the child rebuilds the parent's prompt and declares the parent's tools; a
 * spawn that would differ is refused here, before any record exists, so the main Agent tool, the
 * nested one and the RPC all answer the same text.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { SessionManager, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_TOOL_NAMES } from "./agent-tools-text.js";
import type { IsolationMode } from "./types.js";

/** Everything the gate reads: values the caller already resolved. */
export interface ForkSpawnRequest {
  /** Nesting depth of the fork being spawned. */
  childDepth: number;
  /** The caller's cap. */
  maxSubagentDepth: number;
  /** Resolved by the Agent tool, passed through by the RPC. */
  isolation: IsolationMode | undefined;
  /** An explicit spawn cwd, already validated. */
  cwd: string | undefined;
  /** The parent's own working directory. */
  parentCwd: string;
}

/**
 * The parent's leaf and the id of the tool call that spawns the child, captured synchronously in
 * the tool's `execute` before it awaits anything.
 *
 * The parent persists its assistant message at `message_end`, before it runs that message's tools,
 * so by the time the fork is projected the parent's leaf may already be the spawn call's own tool
 * result. Capturing the leaf and the call id here is what lets the projection land on the message
 * before the call: everything the parent had already said and done, and nothing of the spawn.
 */
export interface ForkAnchor {
  /** The parent's leaf at the tool call. */
  leafId: string;
  /** The tool call this spawn runs under. */
  toolCallId: string;
}

/** What a fork child's session is built from, beyond the parent's captured values. */
export interface ForkSettings {
  /**
   * The parent's loader flags, derived from the sections its prompt carries, so the child's rebuilt
   * prompt has the same `skills` and `project_context` sections the parent had.
   */
  noSkills: boolean;
  noContextFiles: boolean;
  /**
   * The tools the child declares, in the parent's order: the spawn's allowlist. Undefined on a
   * reopen, where pi restores the loadout from the copied transcript instead.
   */
  tools?: string[];
  /** The `<sub_agent_context>` block that opens the child's first prompt. Spawn only: a reopen re-prompts. */
  identity?: string;
}

/** The sentence every fork refusal ends with: the way out. */
const REFUSAL_TAIL = "Start another agent type instead.";

/** A fork refusal naming what would differ. */
export function forkRefusal(difference: string): string {
  return `Cannot start a fork: ${difference}. ${REFUSAL_TAIL}`;
}

/**
 * Why this fork would not be the caller, or undefined when it would be. A fork always takes the
 * caller's model, tools and prompt (#366), so only the spawn's own shape can make it differ. Every
 * applicable reason is listed, so a call that trips two names both.
 */
export function forkSpawnRefusal(request: ForkSpawnRequest): string | undefined {
  const reasons: string[] = [];
  if (request.childDepth >= request.maxSubagentDepth) {
    reasons.push(
      `the fork would be at the nesting depth cap (depth ${request.childDepth} of ${request.maxSubagentDepth}), so it would not carry Agent or TaskStop`,
    );
  }
  if (request.isolation === "worktree") {
    reasons.push("the fork would run in a worktree, so its working directory and system prompt would differ");
  } else if (request.cwd !== undefined && resolve(request.cwd) !== resolve(request.parentCwd)) {
    reasons.push(`the fork would run at a different working directory ("${request.cwd}"), so its prompt would differ`);
  }
  if (reasons.length === 0) return undefined;
  return forkRefusal(reasons.join("; "));
}

/** A forked session: the manager that now IS the child's session, and the entry the copy ends at. */
export interface ForkProjection {
  manager: SessionManager;
  forkPointId: string;
}

/** The id of the assistant entry carrying `toolCallId`, walking back from `leafId`. */
function anchorEntryId(manager: SessionManager, anchor: ForkAnchor): string | undefined {
  const branch = manager.getBranch(anchor.leafId);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (carriesToolCall(entry.message, anchor.toolCallId)) return entry.id;
  }
  return undefined;
}

/** Whether an assistant message carries the tool call `toolCallId`. */
function carriesToolCall(message: SessionMessageEntry["message"], toolCallId: string): boolean {
  if (message.role !== "assistant") return false;
  return message.content.some((block) => block.type === "toolCall" && block.id === toolCallId);
}

/**
 * The entry a fork ends at: the anchor assistant's parent, so the copy holds everything the parent
 * had said and done before the spawn and neither the spawn call nor a sibling tool result produced
 * after it. A leaf that carries no such call is a settled turn, and the fork ends there.
 */
export function forkPointOf(manager: SessionManager, anchor: ForkAnchor): string {
  const anchorId = anchorEntryId(manager, anchor);
  if (anchorId === undefined) return anchor.leafId;
  const parentId = manager.getEntry(anchorId)?.parentId;
  if (!parentId) {
    throw new Error(forkRefusal("your session has no message to fork from, only the call being made now"));
  }
  return parentId;
}

/**
 * pi's own fork: open the parent's session file on a throwaway manager and branch it at the fork
 * point. `createBranchedSession` writes a fresh header (its own id, `parentSession` naming the
 * parent, the cwd the child runs in) into a new file under `sessionDir`, copies the branch's
 * entries unmodified, and re-chains the labels so the copy is one valid path.
 *
 * A file operation, so an in-memory parent has nothing to fork: the caller refuses that before
 * getting here. The manager returned is the child's session manager.
 */
export function forkProjection(
  parentFile: string,
  sessionDir: string | undefined,
  cwd: string,
  anchor: ForkAnchor,
): ForkProjection {
  // pi opens a missing path as a new session, which would fork nothing and silently start empty.
  if (!existsSync(parentFile)) {
    throw new Error(forkRefusal("your session file cannot be read (it no longer exists)"));
  }
  let manager: SessionManager;
  try {
    manager = SessionManager.open(parentFile, sessionDir, cwd);
  } catch (err) {
    throw new Error(forkRefusal(`your session file cannot be read (${err instanceof Error ? err.message : String(err)})`));
  }
  const forkPointId = forkPointOf(manager, anchor);
  try {
    manager.createBranchedSession(forkPointId);
  } catch (err) {
    throw new Error(forkRefusal(`your session cannot be branched at the spawn point (${err instanceof Error ? err.message : String(err)})`));
  }
  return { manager, forkPointId };
}

/**
 * The loader flags a fork's rebuild has to reproduce, derived from the sections its prompt carries:
 * a parent with skills loaded keeps them, and one without them must not gain them.
 */
export function forkLoaderFlags(sections: Record<string, string | null> | undefined): Pick<ForkSettings, "noSkills" | "noContextFiles"> {
  return {
    noSkills: sections?.skills === undefined,
    noContextFiles: sections?.project_context === undefined,
  };
}

/**
 * Whether a fork child declares the parent's spawn pair as well (#267). Its tool block is the parent's own,
 * so the pair rides along as a **declaration**: the call is refused at execute time, where #304 checks
 * allowed types and depth, never by a different definition.
 *
 * One rule for both paths. At spawn `tools` is the parent's list, which IS the child's allowlist: a parent
 * that never carried the pair must not gift it to a child that would then declare more. On a reopen
 * (`tools` undefined) nothing is passed — pi restores the loadout from the copied transcript — so the
 * definitions are registered and only the names that transcript carries become active.
 */
export function forkCarriesSpawnPair(tools: readonly string[] | undefined): boolean {
  return tools === undefined || tools.includes(SUBAGENT_TOOL_NAMES.AGENT);
}


/**
 * The difference that makes a fork's first request miss the parent's prefix, or undefined when the
 * child rebuilds the prompt the copy carries and declares the same tools in the same order.
 *
 * The system comparison is the pair pi itself diffs before a run (`getCurrentSystemMessage`'s
 * replay against the rebuilt prompt): equal means pi appends no patch and the copied head — the
 * provider's cached prefix — goes out untouched. Not equal means a patch is coming: safe on a model
 * that keeps mid-conversation system messages, a rewritten head otherwise.
 *
 * The tool comparison is ordered, because order is part of the prefix: the last tool definition is
 * the one a provider like Anthropic marks as a cache breakpoint.
 */
export function forkPrefixMismatch(input: {
  /** `getCurrentSystemPrompt(session.messages)`: the merged replay of the copied system messages. */
  replayPrompt: string;
  /** `getCurrentSystemMessage(session.messages)?.sections`: the replay's sections, for naming the difference. */
  replaySections: Record<string, string | null> | undefined;
  /** `session.systemPrompt`: the prompt pi rebuilds for this child from its loader and its tools. */
  rebuiltPrompt: string;
  /** The names the child declares, as pi resolves them. */
  tools: readonly string[];
  /** The names the spawn asked for, in the order it asked. */
  expectedTools: readonly string[];
}): { system?: string; tools?: string } {
  const missing = input.expectedTools.filter((name) => !input.tools.includes(name));
  const extra = input.tools.filter((name) => !input.expectedTools.includes(name));
  const reordered = missing.length === 0 && extra.length === 0 &&
    input.tools.some((name, index) => name !== input.expectedTools[index]);
  const tools = missing.length > 0
    ? `the child would not carry your tools (${missing.join(", ")}), so its tool block would differ from yours`
    : extra.length > 0
      ? `the child would carry tools you do not have (${extra.join(", ")}), so its tool block would differ from yours`
      : reordered
        ? `the child would declare your tools in a different order (${input.tools.join(", ")}), so its tool block would differ from yours`
        : undefined;
  const system = input.replayPrompt === input.rebuiltPrompt
    ? undefined
    : (() => {
        const section = Object.entries(input.replaySections ?? {})
          .find(([, text]) => text !== null && text !== "" && !input.rebuiltPrompt.includes(text))?.[0];
        return section === undefined
          ? "the child's system prompt would differ from yours, so its prompt block would differ from yours"
          : `the child's system prompt would differ from yours (section: ${section}), so its prompt block would differ from yours`;
      })();
  return { ...(system ? { system } : {}), ...(tools ? { tools } : {}) };
}
