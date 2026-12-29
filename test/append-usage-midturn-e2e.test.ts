/**
 * append-usage-midturn-e2e.test.ts — pi 1.8.0's `pi.appendUsage()` called at every awkward moment of a
 * real turn: while a request is being served, mid-stream, inside a tool's `execute`, and during a
 * compaction.
 *
 * The #272 accounting books subagent spend through exactly this call, so the properties this pins are
 * the ones the feature depends on, measured on a real `AgentSession` (faux backend, file-backed
 * session) rather than on a mock: every append persists as a `usage` entry on the session's one chain,
 * a usage entry never enters the model's context (a tool call and its result stay adjacent), a
 * compaction's `firstKeptEntryId` still resolves with entries appended before it, the session totals
 * count the spend, and a reopen reads the same chain.
 *
 * Ported from a scratch script that was run against the 1.8.0 release before the feature was written;
 * it is an e2e row so a later pi release that moves the leaf mid-turn fails here instead of in a
 * user's totals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFauxModelRuntime } from "./helpers/faux-runtime.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

/** The spend every append books: one priced request on an invented account. */
const usage = (cost: number): Usage => ({
  input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
  cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
});

/** The roles the model saw, with an assistant message's content types: tool calls must stay beside their results. */
const roles = (context: { messages: readonly { role: string; content: unknown }[] }): string[] =>
  context.messages
    .filter((message) => message.role !== "system")
    .map((message) => message.role + (message.role === "assistant" && Array.isArray(message.content)
      ? `[${(message.content as { type: string }[]).map((part) => part.type).join(",")}]`
      : ""));

const textOfLast = (context: { messages: readonly { content: unknown }[] }): string => {
  const last = context.messages.at(-1);
  if (!last) return "";
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
};

describe("appendUsage mid-turn", () => {
  let tmp: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "appendusage-midturn-"));
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = tmp;
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("appends at every point of a real turn, outside the context, and survives a reopen", async () => {
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    const appended: string[] = [];
    /** Set once the extension factory runs: the only handle that can append. */
    let append: (note: string) => void = () => {
      throw new Error("the extension did not load");
    };
    const contexts: Record<string, string[]> = {};
    let compacted: { summary?: string; firstKeptEntryId?: string } | undefined;

    faux.setResponses([
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        append("in-request-1");
        contexts.req1 = roles(context);
        return fauxAssistantMessage([fauxToolCall("work", {})]);
      },
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        append("in-request-2");
        contexts.req2 = roles(context);
        return fauxAssistantMessage([fauxText(`done ${"x ".repeat(300)}`)]);
      },
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        contexts.req3 = roles(context);
        return fauxAssistantMessage([fauxText(`second ${"y ".repeat(300)}`)]);
      },
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        // The compaction's summarization request: pi asks the model for a summary here.
        expect(textOfLast(context)).toMatch(/summar/i);
        append("in-compaction");
        return fauxAssistantMessage([fauxText("SUMMARY")]);
      },
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        contexts.req5 = roles(context);
        contexts.req5text = JSON.stringify(context.messages);
        return fauxAssistantMessage([fauxText("after compaction")]);
      },
    ]);

    // The tiny extension under test: one append per awkward moment, and a tool whose execute appends.
    let streamedOnce = false;
    const loader = new DefaultResourceLoader({
      cwd: tmp,
      agentDir: getAgentDir(),
      extensionFactories: [{
        name: "append-usage-probe",
        factory: (pi) => {
          append = (note) => {
            pi.appendUsage({ kind: "subagent", provider: "subprov", model: "submodel", usage: usage(0.01), note });
            appended.push(note);
          };
          pi.on("turn_start", () => { streamedOnce = false; });
          pi.on("message_update", () => {
            if (streamedOnce) return;
            streamedOnce = true;
            append("in-stream");
          });
          pi.registerTool({
            name: "work", label: "work", description: "work", parameters: Type.Object({}),
            async execute() {
              append("in-tool");
              return { content: [{ type: "text" as const, text: "worked" }], details: {} };
            },
          });
        },
      }],
      systemPromptOverride: () => "test",
      appendSystemPromptOverride: () => [],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();

    const sessionDir = join(tmp, "sessions");
    const { session } = await createAgentSession({
      cwd: tmp,
      agentDir: getAgentDir(),
      model: faux.getModel(),
      modelRuntime: await createFauxModelRuntime(faux, join(tmp, "auth.json")),
      resourceLoader: loader,
      sessionManager: SessionManager.create(tmp, sessionDir),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 200 }, retry: { enabled: false } }),
    });

    await session.prompt("go");
    await session.prompt("again");
    compacted = await session.compact();
    await session.prompt("third");

    const sm = session.sessionManager;
    const entries = sm.getEntries();
    const usageEntries = entries.filter((entry) => entry.type === "usage");

    // (1) Every append landed, once, with the fields the caller gave and pi's own usage shape.
    expect(usageEntries.map((entry) => (entry.type === "usage" ? entry.note : undefined))).toEqual(appended);
    expect(usageEntries.every((entry) => entry.type === "usage" && entry.kind === "subagent" && entry.provider === "subprov" && entry.model === "submodel")).toBe(true);
    expect(usageEntries.every((entry) => entry.type === "usage" && entry.usage.cost.total === 0.01)).toBe(true);

    // (2) One linear chain: every entry hangs off its predecessor, and the leaf is the last one.
    for (let i = 1; i < entries.length; i++) {
      expect({ i, parent: entries[i].parentId }).toEqual({ i, parent: entries[i - 1].id });
    }
    expect(sm.getLeafId()).toBe(entries.at(-1)?.id);

    // (3) What the model saw. A usage entry is not a message, so it never reaches the context, and a
    // tool call stays adjacent to its result in the same turn.
    expect(contexts.req1).toEqual(["user"]);
    expect(contexts.req2).toEqual(["user", "assistant[toolCall]", "toolResult"]);
    expect(contexts.req3).toEqual(["user", "assistant[toolCall]", "toolResult", "assistant[text]", "user"]);
    expect(compacted?.summary).toContain("SUMMARY");
    expect(contexts.req5text).toContain("SUMMARY");
    expect(contexts.req5?.at(-1)).toBe("user");
    const now = buildSessionContext(entries, sm.getLeafId());
    expect(now.messages.every((message) => message.role !== ("usage" as unknown as typeof message.role))).toBe(true);

    // (4) The compaction's boundary still names a real entry: entries appended before it did not move the leaf.
    const compaction = entries.find((entry) => entry.type === "compaction");
    expect(compaction?.type).toBe("compaction");
    if (compaction?.type !== "compaction") throw new Error("no compaction entry");
    expect(entries.some((entry) => entry.id === compaction.firstKeptEntryId)).toBe(true);

    // (5) The session's own totals count the appended spend, and the entries carry the key /session groups
    // them by: one row, `subprov/submodel`, with the sum of every append.
    const stats = session.getSessionStats();
    expect(stats.cost).toBeGreaterThanOrEqual(0.01 * appended.length - 1e-9);
    expect(stats.tokens.input).toBeGreaterThanOrEqual(100 * appended.length);
    const accounts = new Set(usageEntries.flatMap((entry) => (entry.type === "usage" ? [`${entry.provider}/${entry.model}`] : [])));
    expect([...accounts]).toEqual(["subprov/submodel"]);

    // (6) Persisted and reopened: the same chain, and the same context the live session would build.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const sessionFile = sm.getSessionFile();
    if (!sessionFile) throw new Error("the session had no file");
    const reopened = SessionManager.open(sessionFile, sessionDir, tmp);
    const reopenedEntries = reopened.getEntries();
    expect(reopenedEntries.map((entry: SessionEntry) => entry.id)).toEqual(entries.map((entry) => entry.id));
    expect(buildSessionContext(reopenedEntries, reopened.getLeafId()).messages.map((message) => message.role))
      .toEqual(now.messages.map((message) => message.role));

    await session.dispose();
  }, 60_000);
});
