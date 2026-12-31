/**
 * fork.ts — the fork projection and its tools (#267, #304, #366).
 *
 * A `fork` child is a real fork of its parent's session: pi's
 * `createBranchedSession` copies the parent's branch up to the spawn call into a fresh session
 * file, so the child's request starts with the parent's own bytes and the provider cache hits.
 * That only holds when the child rebuilds the parent's prompt and declares the parent's tools; a
 * spawn that would differ is refused (`shared/fork-rule.ts`, and the tools here), before any record
 * exists, so the main Agent tool, the nested one and the RPC all answer the same text.
 */

import { existsSync } from "node:fs";
import { type SessionEntry, SessionManager, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_TOOL_NAMES } from "./agent-tools-text.js";
import { closedCall, forkRefusal, NOTHING_TO_FORK, replyStays } from "./shared/fork-rule.js";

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

/**
 * Whether an assistant message carries the tool call `toolCallId`, directly or as the call a nested
 * one was made under. `ctx.executeTool()` is documented to give the calls it makes the id
 * `<calling id>/<n>` (pi-coding-agent's `extensions/types.d.ts`) and to keep only a bounded record
 * of them on the calling tool's result, so no assistant message ever carries such an id: the caller
 * is what is on the branch. Without this, a fork spawned by a codemode script (#409) matched no
 * message, fell back to the leaf, and copied the script that spawned it.
 */
function carriesToolCall(message: SessionMessageEntry["message"], toolCallId: string): boolean {
  if (message.role !== "assistant") return false;
  return message.content.some((block) => {
    if (block.type !== "toolCall") return false;
    if (block.id === toolCallId) return true;
    return toolCallId.startsWith(block.id + "/") && /^(\/[1-9]\d*)+$/.test(toolCallId.slice(block.id.length));
  });
}

/**
 * The entry a fork ends at: the anchor assistant's parent, so the copy holds everything the parent
 * had said and done before the spawn and neither the spawn call nor a sibling tool result produced
 * after it. When that assistant must stay (`replyStays`), the fork ends at it, and `forkProjection`
 * closes its calls. A leaf that carries no such call is a settled turn, and the fork ends there.
 */
export function forkPointOf(manager: SessionManager, anchor: ForkAnchor): string {
  const anchorId = anchorEntryId(manager, anchor);
  if (anchorId === undefined) return anchor.leafId;
  const parentId = manager.getEntry(anchorId)?.parentId;
  if (!parentId) {
    throw new Error(NOTHING_TO_FORK);
  }
  const stays = replyStays();
  for (const entry of manager.getBranch(parentId).reverse()) {
    const role = roleOf(entry);
    const answer = role === undefined ? undefined : stays(role);
    if (answer !== undefined) return answer ? anchorId : parentId;
  }
  return parentId;
}

/** The role an entry has in a request; undefined for one that isn't in it. */
function roleOf(entry: SessionEntry): string | undefined {
  // pi sends these three as the user's words.
  if (entry.type === "custom_message" || entry.type === "branch_summary" || entry.type === "compaction") return "user";
  if (entry.type !== "message") return undefined;
  const { message } = entry;
  // A request cut off half-way is left out of every later one.
  return message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error") ? undefined : message.role;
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
    const last = manager.getEntry(forkPointId);
    manager.createBranchedSession(forkPointId);
    if (last?.type === "message" && last.message.role === "assistant")
      for (const part of last.message.content)
        if (part.type === "toolCall") manager.appendMessage(closedCall(part, last.message.timestamp));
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
 * The tool difference that makes a fork's first request miss the parent's prefix, or undefined when the child
 * declares the same tools in the same order. Order counts: it is part of the prefix, and the last tool definition is
 * the one a provider like Anthropic marks as a cache breakpoint.
 *
 * The system prompt is not compared (#372). The pre-flight runs before the child's `before_agent_start` handlers, and
 * pi diffs the sections only after them, so an extension that edits the prompt there made a difference appear that
 * was gone by the time pi sent the request. A real difference costs a cache miss, which the miss notice reports.
 */
export function forkToolMismatch(tools: readonly string[], expectedTools: readonly string[]): string | undefined {
  const missing = expectedTools.filter((name) => !tools.includes(name));
  if (missing.length > 0) return `the child would not carry your tools (${missing.join(", ")}), so its tool block would differ from yours`;
  const extra = tools.filter((name) => !expectedTools.includes(name));
  if (extra.length > 0) return `the child would carry tools you do not have (${extra.join(", ")}), so its tool block would differ from yours`;
  if (tools.some((name, index) => name !== expectedTools[index])) {
    return `the child would declare your tools in a different order (${tools.join(", ")}), so its tool block would differ from yours`;
  }
  return undefined;
}
