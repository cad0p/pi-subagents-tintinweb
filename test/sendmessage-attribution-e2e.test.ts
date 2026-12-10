/**
 * sendmessage-attribution-e2e.test.ts — issue #301 over REAL child sessions: an agent-to-agent message is
 * persisted as a framed custom message, owner text stays a plain user turn, and a resume opens on the frame.
 *
 * Only the model is scripted (faux provider). Every child runs through the real runAgent/resumeAgent path
 * and writes its own session file, so the assertions read pi's entries, not a fake session's method calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCall, type FauxResponder, type ManagerHandle, type PrintModeRun, runPrintMode, sendMessageCall } from "./helpers/print-mode-runner.js";
import { MANAGER_KEY } from "./helpers/subagents-harness.js";

vi.setConfig({ testTimeout: 90_000 });

const FRAME_OPEN = '<cross-session-message from="main">';

/** The run's manager, published by the extension on a global. */
function manager(): (ManagerHandle & { steer(id: string, message: string): Promise<unknown> }) | undefined {
  return Reflect.get(globalThis, MANAGER_KEY) as (ManagerHandle & { steer(id: string, message: string): Promise<unknown> }) | undefined;
}

/** The root activation's real manager, for the surfaces the published handle leaves out (steer). */
function rootManager(): { steer(id: string, message: string): Promise<unknown> } | undefined {
  const impl = Reflect.get(globalThis, Symbol.for("pi-subagents:impl")) as
    | { root(): { manager: { steer(id: string, message: string): Promise<unknown> } } }
    | undefined;
  return impl?.root().manager;
}

/** The live manager record with this description. */
function liveRecord(description: string): Record<string, unknown> | undefined {
  return manager()?.listAgents().find((record) => record.description === description);
}

/** The text a model call sees: its system prompt and every message block's text, unescaped. */
function sawText(context: Context): string {
  const parts: string[] = [(context as { systemPrompt?: string }).systemPrompt ?? ""];
  for (const message of context.messages) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && "text" in block) parts.push(String(block.text));
      }
    }
  }
  return parts.join("\n");
}

/** Whether the call's prompt or transcript names text. An agent's body is its system prompt, not a message. */
function mentions(context: Context, text: string): boolean {
  return sawText(context).includes(text);
}

const bashCall = (command: string) => fauxToolCall("bash", { command });

type Entry = {
  type: string;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  message?: { role?: string; content?: unknown };
};

const entriesOf = (file: string): Entry[] => SessionManager.open(file).getEntries() as unknown as Entry[];

/** The text a persisted entry carries, whichever shape it has. */
function entryText(entry: Entry): string {
  const body = entry.type === "custom_message" ? entry.content : entry.message?.content;
  if (typeof body === "string") return body;
  if (Array.isArray(body)) {
    return body
      .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
      .join("");
  }
  return JSON.stringify(body);
}

const isUserOrCustom = (entry: Entry): boolean =>
  entry.type === "custom_message" || (entry.type === "message" && entry.message?.role === "user");

/** Writes one frontmatter agent under the run's cwd. */
function writeAgent(cwd: string, name: string, frontmatter: string, body: string): void {
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), `---
${frontmatter}---
${body}
`);
}

describe("SendMessage attribution — real child sessions (faux provider)", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "sendmessage-attribution-e2e-"));
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("persists a running child's message as a framed custom message and sends no copy to the owner", async () => {
    const message = "Say ACK and end your turn.";
    let parentCalls = 0;
    let childSawFrame = false;

    const respond: FauxResponder = async (context) => {
      const isParent = (context.tools ?? []).some((tool) => tool.name === "Agent");
      if (!isParent) {
        if (!mentions(context, "Say ACK")) return bashCall("sleep 3");
        childSawFrame = mentions(context, FRAME_OPEN);
        return "ACK";
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({
          description: "worker",
          subagent_type: "general-purpose",
          prompt: "Run bash sleep 3, then follow the message you receive.",
        });
      }
      if (parentCalls === 2) {
        await vi.waitFor(() => expect(liveRecord("worker")?.session).toBeTruthy(), { timeout: 10_000 });
        // Let the child's bash start, so the send takes the running arm.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return sendMessageCall({ to: String(liveRecord("worker")?.id), message });
      }
      return "done";
    };

    run = await runPrintMode({ prompt: "Delegate to the worker.", cwd, persistSession: true, respond, maxModelCalls: 30 });

    const worker = run.subagents.find((record) => record.description === "worker");
    expect(worker?.status).toBe("completed");
    const file = String(worker?.sessionFile);
    expect(file).not.toBe("undefined");

    const entries = entriesOf(file);
    const custom = entries.find((entry) => entry.type === "custom_message");
    expect(custom).toMatchObject({
      customType: "pi-subagents-message",
      display: true,
      details: { from: "main" },
    });
    expect(String(custom?.content).startsWith(FRAME_OPEN)).toBe(true);
    expect(String(custom?.content)).toContain(message);
    // Never a user turn carrying the steered text.
    expect(entries.filter((entry) => isUserOrCustom(entry) && entryText(entry).includes(message))).toEqual([custom]);
    // The frame is what reached the model, through convertToLlm.
    expect(childSawFrame).toBe(true);

    // AC7: the owner's session gained no user or custom entry carrying the message, only its own tool call.
    const parentCopies = (run.parentSession.sessionManager.getEntries() as unknown as Entry[])
      .filter((entry) => isUserOrCustom(entry) && entryText(entry).includes(message));
    expect(parentCopies).toEqual([]);
    const sendResult = run.parentSession.messages.find(
      (entry) => (entry as { toolName?: string }).toolName === "SendMessage",
    );
    expect(JSON.stringify(sendResult)).toContain("Message sent to agent");
  });

  it("persists a message queued before the session exists as the same framed custom message", async () => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ maxConcurrent: 1 }));
    let parentCalls = 0;
    const message = "Say ACK and end your turn.";

    const respond: FauxResponder = async (context) => {
      const isParent = (context.tools ?? []).some((tool) => tool.name === "Agent");
      if (!isParent) {
        if (mentions(context, "blocker")) return bashCall("sleep 2");
        if (!mentions(context, "Say ACK")) return "WAITING";
        return "ACK";
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({ description: "blocker", subagent_type: "general-purpose", prompt: "Run bash sleep 2, then reply DONE." });
      }
      if (parentCalls === 2) {
        return agentCall({ description: "later", subagent_type: "general-purpose", prompt: "Wait for a message, then say ACK." });
      }
      if (parentCalls === 3) {
        await vi.waitFor(() => expect(liveRecord("later")?.status).toBe("queued"), { timeout: 10_000 });
        return sendMessageCall({ to: String(liveRecord("later")?.id), message });
      }
      return "done";
    };

    run = await runPrintMode({ prompt: "Delegate twice.", cwd, persistSession: true, respond, maxModelCalls: 40 });

    const later = run.subagents.find((record) => record.description === "later");
    expect(later?.status).toBe("completed");
    const file = String(later?.sessionFile);
    const custom = entriesOf(file).find((entry) => entry.type === "custom_message");
    expect(custom).toMatchObject({ customType: "pi-subagents-message", display: true, details: { from: "main" } });
    expect(String(custom?.content).startsWith(FRAME_OPEN)).toBe(true);

    const queuedResult = run.parentSession.messages.find(
      (entry) => (entry as { toolName?: string }).toolName === "SendMessage",
    );
    expect(JSON.stringify(queuedResult)).toContain("Message queued for agent");
  });

  it("keeps text the owner steers into a running child a plain user turn with no frame", async () => {
    const message = "Who is asking? Answer with one word: user or another agent.";
    let parentCalls = 0;
    let childAnswer = "";

    const respond: FauxResponder = async (context) => {
      const isParent = (context.tools ?? []).some((tool) => tool.name === "Agent");
      if (!isParent) {
        if (mentions(context, message)) {
          childAnswer = "user";
          return "user";
        }
        return bashCall("sleep 3");
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({
          description: "steered",
          subagent_type: "general-purpose",
          prompt: "Run bash sleep 3, then answer whatever asks who is speaking.",
        });
      }
      if (parentCalls === 2) {
        await vi.waitFor(() => expect(liveRecord("steered")?.session).toBeTruthy(), { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(await rootManager()?.steer(String(liveRecord("steered")?.id), message)).toBe("delivered");
        return "done";
      }
      return "done";
    };

    // The hold patch blocks the parent's next turn while a child runs; this test drives the owner's steer as
    // the parent's second turn, then waits for the child on its own.
    run = await runPrintMode({ prompt: "Steer the child yourself.", cwd, persistSession: true, respond, maxModelCalls: 20, hold: false });
    await manager()?.waitForAll();

    const child = run.subagents.find((record) => record.description === "steered");
    expect(child?.status).toBe("completed");
    expect(childAnswer).toBe("user");
    const entries = entriesOf(String(child?.sessionFile));
    const userTurn = entries.find((entry) => entry.type === "message" && entry.message?.role === "user" && entryText(entry).includes(message));
    expect(userTurn).toBeDefined();
    expect(entryText(userTurn as Entry)).not.toContain("cross-session-message");
    expect(entries.find((entry) => entry.type === "custom_message")).toBeUndefined();
  });

  it("frames a nested parent's message with the parent's short id, never main", async () => {
    writeAgent(cwd, "lead", "description: Leads a nested run.\nallowed_subagents: all\ntools: read, bash\n", "You are the lead.");
    writeAgent(cwd, "leaf", "description: Looks at one thing.\ntools: read, bash\n", "You are the leaf.");
    let parentCalls = 0;
    let leadCalls = 0;
    let leafSawFrame = false;

    const respond: FauxResponder = async (context) => {
      if (mentions(context, "You are the leaf.")) {
        if (!mentions(context, "Say ACK")) return bashCall("sleep 3");
        leafSawFrame = mentions(context, '<cross-session-message from-id="');
        return "ACK";
      }
      if (mentions(context, "You are the lead.")) {
        leadCalls++;
        if (leadCalls === 1) {
          return agentCall({ description: "leaf", subagent_type: "leaf", prompt: "Run bash sleep 3, then follow the message you receive." });
        }
        if (leadCalls === 2) {
          await vi.waitFor(() => expect(liveRecord("leaf")?.session).toBeTruthy(), { timeout: 10_000 });
          await new Promise((resolve) => setTimeout(resolve, 200));
          return sendMessageCall({ to: String(liveRecord("leaf")?.id), message: "Say ACK and end your turn." });
        }
        return "lead done";
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({ description: "lead", subagent_type: "lead", prompt: "Spawn one leaf, message it, then report." });
      }
      return "done";
    };

    run = await runPrintMode({ prompt: "Delegate to the lead.", cwd, persistSession: true, respond, maxModelCalls: 40 });

    const lead = run.subagents.find((record) => record.description === "lead");
    const leaf = run.subagents.find((record) => record.description === "leaf");
    expect(leaf?.status).toBe("completed");
    expect(leafSawFrame).toBe(true);
    const leadShort = String(lead?.id).slice(0, 8);
    expect(leadShort.length).toBe(8);
    const custom = entriesOf(String(leaf?.sessionFile)).find((entry) => entry.type === "custom_message");
    expect(custom?.details).toMatchObject({ from: leadShort });
    expect(((custom?.details ?? {}) as { from?: string }).from).not.toBe("main");
    expect(String(custom?.content).startsWith(`<cross-session-message from-id="${leadShort}">`)).toBe(true);
  });

  it("opens a resumed child's run with the frame", async () => {
    let parentCalls = 0;
    let resumedSawFrame = false;

    const respond: FauxResponder = async (context) => {
      const isParent = (context.tools ?? []).some((tool) => tool.name === "Agent");
      if (!isParent) {
        if (mentions(context, FRAME_OPEN)) {
          resumedSawFrame = true;
          return "ACK";
        }
        return "DONE";
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({ description: "finished", subagent_type: "general-purpose", prompt: "Reply with the single word DONE." });
      }
      if (parentCalls === 2) {
        await vi.waitFor(() => expect(liveRecord("finished")?.settled).toBe(true), { timeout: 10_000 });
        return sendMessageCall({ to: String(liveRecord("finished")?.id), message: "Say ACK and end your turn." });
      }
      return "done";
    };

    run = await runPrintMode({ prompt: "Resume the finished child.", cwd, persistSession: true, respond, maxModelCalls: 30 });

    const child = run.subagents.find((record) => record.description === "finished");
    expect(child?.status).toBe("completed");
    expect(resumedSawFrame).toBe(true);
    const entries = entriesOf(String(child?.sessionFile));
    // The resuming agent's message is a user-role turn that opens on the frame.
    const resumed = entries.find(
      (entry) => entry.type === "message" && entry.message?.role === "user" && entryText(entry).includes("Say ACK"),
    );
    expect(entryText(resumed as Entry).startsWith(FRAME_OPEN)).toBe(true);
    expect(entries.some((entry) => entry.type === "custom_message" && entryText(entry).includes("Say ACK"))).toBe(false);
    const resumedResult = run.parentSession.messages.find(
      (entry) => (entry as { toolName?: string }).toolName === "SendMessage",
    );
    expect(JSON.stringify(resumedResult)).toContain("had finished; resumed it");
  });
});
