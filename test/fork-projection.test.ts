/**
 * fork-projection.test.ts — pi's own fork, driven by real SessionManager files (#267).
 *
 * The child's prefix is the parent's bytes or the fork is pointless, so every row here reads a real
 * session file: the cut point, the fresh header, and the shape of the copy a label or a compaction
 * can distort. The negative control pins what the pre-change path did, so a regression to a
 * flattened or header-sharing child fails here.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forkPointOf, forkProjection } from "../src/fork.js";

let root: string;
let sessionDir: string;
let childDir: string;
let parentFile: string;
let parent: SessionManager;

function user(text: string): void {
  parent.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): string {
  return parent.appendMessage({
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  } as AssistantMessage);
}

function toolResult(toolCallId: string, text: string): void {
  parent.appendMessage({
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  } as never);
}

/** Every entry of a session file, header excluded. */
function entriesOf(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.type !== "session");
}

function headerOf(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf-8").split("\n")[0]) as Record<string, unknown>;
}

/** A settled parent turn: user, an assistant carrying a bash call and its result, and the answer. */
function readTurn(): { assistantId: string; callId: string } {
  user("read value.txt");
  const callId = "call-read";
  const assistantId = assistant([
    { type: "text", text: "reading it" },
    { type: "toolCall", id: callId, name: "bash", arguments: { command: "cat value.txt" } },
  ], "toolUse");
  toolResult(callId, "the answer");
  assistant([{ type: "text", text: "it says the answer" }]);
  return { assistantId, callId };
}

/** The id of the assistant entry carrying a tool call id, from the parent branch. */
function entryCarrying(callId: string): string | undefined {
  return parent.getBranch().find((entry) =>
    entry.type === "message" && entry.message.role === "assistant" &&
    JSON.stringify(entry.message).includes(callId))?.id;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-subagents-fork-"));
  sessionDir = join(root, "sessions");
  childDir = join(root, "child-sessions");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(childDir, { recursive: true });
  parent = SessionManager.create(root, sessionDir);
  // The first entry is what creates the file.
  user("hello");
  parentFile = parent.getSessionFile()!;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("forkPointOf", () => {
  it("cuts before the assistant message that carries the spawn call", () => {
    readTurn();
    user("spawn it");
    const callId = "call-spawn";
    const spawnEntry = assistant([{ type: "toolCall", id: callId, name: "Agent", arguments: {} }], "toolUse");
    // The call's own result has landed by the time the child is projected: pi persists the assistant
    // message before it runs that message's tools.
    toolResult(callId, "Agent queued");
    const forkPointId = forkPointOf(parent, { leafId: parent.getLeafId()!, toolCallId: callId });
    // The entry before the spawn call: the user turn that asked for it.
    expect(forkPointId).not.toBe(spawnEntry);
    expect(forkPointId).toBe(parent.getEntry(spawnEntry)?.parentId);
    const message = parent.getEntry(forkPointId) as { message: { role: string } };
    expect(message.message.role).toBe("user");
  });

  it.each([["/1"], ["/1/1"]])("cuts before the call a nested tool call was made under (%s)", (nested) => {
    readTurn();
    user("run a script");
    const scriptCall = "call-script";
    const scriptEntry = assistant([
      { type: "toolCall", id: scriptCall, name: "codemode", arguments: { code: 'await tools.Agent({ subagent_type: "fork" })' } },
      { type: "toolCall", id: "call-sibling", name: "bash", arguments: {} },
    ], "toolUse");
    // The script is still running: pi persists the assistant message before it runs the message's
    // tools, so the sibling result is on the branch and the nested Agent call inside the script is not.
    toolResult("call-sibling", "sibling result");
    const anchor = { leafId: parent.getLeafId()!, toolCallId: scriptCall + nested };
    const projection = forkProjection(parentFile, childDir, root, anchor);
    expect(projection.forkPointId).toBe(parent.getEntry(scriptEntry)?.parentId);
    expect(projection.manager.getBranch()).toEqual(parent.getBranch(projection.forkPointId));
  });

  it("takes a reply along that stands right behind a changed system prompt, with its calls closed", () => {
    readTurn();
    user("spawn it");
    parent.appendMessage({ role: "system", content: "", sections: { notes: "new" }, timestamp: Date.now() } as never);
    const spawnEntry = assistant([{ type: "toolCall", id: "call-spawn", name: "Agent", arguments: {} }], "toolUse");
    toolResult("call-spawn", "Agent queued");
    const { manager, forkPointId } = forkProjection(parentFile, childDir, root, { leafId: parent.getLeafId()!, toolCallId: "call-spawn" });
    expect(forkPointId).toBe(spawnEntry);
    const roles = manager.buildSessionContext().messages.slice(-3).map(({ role }) => role);
    expect(roles).toEqual(["system", "assistant", "toolResult"]);
    expect(JSON.stringify(manager.getBranch().at(-1))).toContain("don't make the call again");
  });

  it("forks at the leaf when the leaf is a settled turn", () => {
    readTurn();
    expect(forkPointOf(parent, { leafId: parent.getLeafId()!, toolCallId: "call-not-in-the-branch" })).toBe(parent.getLeafId());
  });
});

describe("forkProjection", () => {
  it("writes a fresh header that names the parent, and copies the branch unmodified", () => {
    const { callId } = readTurn();
    user("now spawn");
    const spawnCall = "call-spawn";
    assistant([{ type: "toolCall", id: spawnCall, name: "Agent", arguments: {} }], "toolUse");
    toolResult(spawnCall, "Agent queued");
    const before = Date.now();
    const projection = forkProjection(parentFile, childDir, root, { leafId: parent.getLeafId()!, toolCallId: spawnCall });
    const childFile = projection.manager.getSessionFile()!;

    // A fresh id, the parent named as parentSession, the cwd the child runs in.
    const header = headerOf(childFile);
    expect(header.id).not.toBe(headerOf(parentFile).id);
    expect(header.parentSession).toBe(parentFile);
    expect(header.cwd).toBe(root);
    expect(Date.parse(header.timestamp as string)).toBeGreaterThanOrEqual(before);

    // The copy ends at the entry before the spawn call, so neither the call nor its result is in it;
    // the earlier bash call and its result are, with the parent's own ids.
    const copied = entriesOf(childFile);
    const parentIds = new Set(parent.getEntries().map((entry) => entry.id));
    for (const entry of copied) expect(parentIds.has(entry.id as string)).toBe(true);
    const copiedIds = new Set(copied.map((entry) => entry.id));
    expect(copiedIds.has(entryCarrying(spawnCall)!)).toBe(false);
    expect(copiedIds.has(projection.forkPointId)).toBe(true);
    const toolResultIds = copied
      .filter((entry) => (entry.message as { role?: string } | undefined)?.role === "toolResult")
      .map((entry) => (entry.message as { toolCallId: string }).toolCallId);
    expect(toolResultIds).toEqual([callId]);
    // Every copied entry keeps a parent chain inside the copy.
    for (const entry of copied) {
      const parentId = entry.parentId as string | null;
      if (parentId !== null) expect(copiedIds.has(parentId)).toBe(true);
    }
  });

  it("keeps a label and a compaction valid in the copy", () => {
    const { callId } = readTurn();
    const firstId = parent.getEntries()[0].id;
    parent.appendCompaction("summarized", firstId, 1234);
    parent.appendLabelChange(firstId, "the start");
    user("after the summary");
    const projection = forkProjection(parentFile, childDir, root, { leafId: parent.getLeafId()!, toolCallId: "call-none" });
    const childFile = projection.manager.getSessionFile()!;

    // The same model context as the parent's branch: the re-linked compaction and the re-created
    // label build the same message list.
    expect(projection.manager.buildSessionContext().messages).toEqual(parent.buildSessionContext().messages);
    const copied = entriesOf(childFile);
    const compaction = copied.find((entry) => entry.type === "compaction") as { id: string; firstKeptEntryId: string };
    expect(compaction.firstKeptEntryId).not.toBe(compaction.id);
    const label = copied.find((entry) => entry.type === "label") as { targetId: string };
    expect(label.targetId).toBe(firstId);
    // The label is the last entry of the copy, so the chain stays one path.
    expect(copied[copied.length - 1].type).toBe("label");
    // The kept range still carries the tool result the parent had.
    expect(copied.some((entry) => (entry.message as { role?: string } | undefined)?.role === "toolResult")).toBe(true);
    expect(callId).toBe("call-read");
  });

  it("refuses a file it cannot read and a branch it cannot cut", () => {
    expect(() => forkProjection(join(root, "missing.jsonl"), childDir, root, { leafId: "x", toolCallId: "y" })).toThrow(
      /^Cannot start a fork: your session file cannot be read/,
    );
    expect(() => forkProjection(parentFile, childDir, root, { leafId: "no-such-entry", toolCallId: "y" })).toThrow(
      /^Cannot start a fork: your session cannot be branched at the spawn point/,
    );
  });
});

describe("the pre-change child", () => {
  it("shares no message and no header with the parent", () => {
    // What the spawn built before #267: a new session that nests under the parent only by header.
    const child = SessionManager.create(root, childDir, { parentSession: parentFile });
    child.appendMessage({ role: "user", content: [{ type: "text", text: "# Parent Conversation Context" }], timestamp: Date.now() });
    const childFile = child.getSessionFile()!;
    expect(headerOf(childFile).id).not.toBe(headerOf(parentFile).id);
    expect(entriesOf(childFile)).toHaveLength(1);
    expect(child.buildSessionContext().messages).not.toEqual(parent.buildSessionContext().messages);
  });
});
