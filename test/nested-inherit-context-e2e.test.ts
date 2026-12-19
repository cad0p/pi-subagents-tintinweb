/**
 * nested-inherit-context-e2e.test.ts — a fork, two generations deep (#267 §8, #366).
 *
 * A fork child's session starts with the main session's prompt, so a grandchild forked from it
 * copies two generations of history and its first request still begins with the child's own last
 * request, byte for byte. The second row forks a normal append-mode child: its system prompt is a
 * subagent prompt, which a grandchild's loader cannot rebuild, so the fork's head differs and the
 * first request pays a cache miss — but it starts, with the child's messages copied (#372: the
 * prompt is not compared before the run). A fork's nested Agent call refuses `subagent_type: "fork"` before any of this
 * (nested-tools.test.ts), since a fork of a fork is what the type would ask for.
 *
 * Real `createAgentSession` parents, the real `runAgent`, and the faux provider capturing every
 * request payload.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemMessage,
  type Message,
  type SystemMessage,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ParentHandles, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { FORK_ENTRY_TYPE } from "../src/session-role.js";
import type { AgentConfig } from "../src/types.js";
import { createFauxModelRuntime } from "./helpers/faux-runtime.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

vi.setConfig({ testTimeout: 60_000 });

const BASH_CALL_ID = "parent-bash-1";
const CHILD_SPAWN_CALL_ID = "child-spawn-1";
const PARENT_VALUE = "PARENT-VALUE";

interface Captured {
  messages: Message[];
  model: string;
}

const dirs: string[] = [];
const fauxes: Array<{ unregister(): void }> = [];

afterEach(() => {
  for (const faux of fauxes.splice(0)) faux.unregister();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function json(messages: readonly Message[]): string[] {
  return messages.map((message) => JSON.stringify(message));
}

/** The handles a spawn in this session would capture: the file, its sections, its tools and the registry. */
function handlesOf(
  session: AgentSession,
  forkAnchor: { leafId: string; toolCallId: string },
  modelRegistry: ParentHandles["modelRegistry"],
): ParentHandles {
  const file = session.sessionManager.getSessionFile();
  if (file === undefined) throw new Error("the session has no file to nest under");
  return {
    cwd: session.sessionManager.getCwd(),
    systemPrompt: session.systemPrompt,
    projectTrusted: true,
    modelRegistry,
    sections: getCurrentSystemMessage(session.messages)?.sections,
    forkAnchor,
    activeTools: session.getActiveToolNames(),
    session: { file, dir: session.sessionManager.getSessionDir() },
  };
}

/**
 * A real parent session that reads `value.txt` through `bash`, then answers — the main session
 * every fork in these rows starts from.
 */
async function buildParent(
  faux: ReturnType<typeof registerFauxProvider>,
  cwd: string,
  modelRuntime: Awaited<ReturnType<typeof createFauxModelRuntime>>,
) {
  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: faux.getModel("faux-1"),
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(cwd, "sessions")),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    tools: ["read", "bash"],
  });
  await session.prompt("read value.txt");
  return session;
}

/** The spawn call's own assistant message, persisted as pi persists it (a stop reason that runs no tool). */
function spawnCallAssistant(callId: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id: callId, name: "Agent", arguments: { description: "a child", prompt: "go", subagent_type: "fork" } }],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "aborted" as const,
    timestamp: Date.now(),
  };
}

/** An ordinary append-mode child: its own system prompt, no fork. */
const APPEND_CONFIG: AgentConfig = {
  name: "append-probe",
  description: "an ordinary child",
  systemPrompt: "You are an ordinary subagent.",
  promptMode: "replace",
  extensions: true,
  skills: false,
};

describe("a fork of a fork (#267)", () => {
  async function setup() {
    const cwd = mkdtempSync(join(tmpdir(), "nested-fork-e2e-"));
    dirs.push(cwd);
    writeFileSync(join(cwd, "value.txt"), `${PARENT_VALUE}\n`);
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000, reasoning: true }] });
    fauxes.push(faux);
    const captured: Captured[] = [];
    const record = (answer: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: readonly Message[] }, _options: unknown, _state: unknown, model: { id: string }) => {
      captured.push({ messages: JSON.parse(JSON.stringify(context.messages)) as Message[], model: model.id });
      return answer;
    };
    faux.setResponses([
      record(fauxAssistantMessage([fauxToolCall("bash", { command: "cat value.txt" }, { id: BASH_CALL_ID })])),
      record(fauxAssistantMessage([fauxText("PARENT-ANSWER")])),
      record(fauxAssistantMessage([fauxText("CHILD-ANSWER")])),
      record(fauxAssistantMessage([fauxToolCall("Agent", { description: "a grandchild", prompt: "go", subagent_type: "fork" }, { id: CHILD_SPAWN_CALL_ID })], { stopReason: "aborted" })),
      record(fauxAssistantMessage([fauxText("GRANDCHILD-ANSWER")])),
    ]);
    const runtime = await createFauxModelRuntime(faux, join(cwd, "auth.json"));
    const registry = {
      find: (provider: string, modelId: string) => (provider === "faux" ? faux.getModel(modelId) : undefined),
      getAll: () => [...faux.models],
      getAvailable: () => [...faux.models],
      hasConfiguredAuth: () => true,
      isUsingOAuth: () => false,
      getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
      runtime,
    };
    const parent = await buildParent(faux, cwd, runtime);
    // The fork is a reserved type the registry always carries (#366), so only the plain child is registered.
    registerAgents(new Map([["append-probe", APPEND_CONFIG]]));
    const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }), getActiveTools: () => parent.getActiveToolNames() } as never;
    return { captured, parent, pi, registry };
  }

  it("a fork grandchild starts with the fork child's own request bytes", async () => {
    const { captured, parent, pi, registry } = await setup();
    // The parent's spawn call: the child's fork ends before it.
    parent.sessionManager.appendMessage(spawnCallAssistant(CHILD_SPAWN_CALL_ID));
    const parentLeaf = parent.sessionManager.getLeafId();
    if (parentLeaf === null) throw new Error("the parent has no leaf");
    const child = await runAgent(undefined, "fork", "research it", { pi, parent: handlesOf(parent, { leafId: parentLeaf, toolCallId: CHILD_SPAWN_CALL_ID }, registry as unknown as ParentHandles["modelRegistry"]), inheritContext: true });
    try {
      expect(child.session.model?.id).toBe("faux-1");

      // The child's next turn asks for a grandchild; that request is the grandchild's prefix.
      await child.session.prompt("spawn a grandchild").catch(() => undefined);
      const childLastRequest = captured.at(-1);
      if (!childLastRequest) throw new Error("the child's last request was not captured");
      const childLeaf = child.session.sessionManager.getLeafId();
      if (childLeaf === null) throw new Error("the child has no leaf to fork at");

      const grandchild = await runAgent(undefined, "fork", "go deeper", { pi, parent: handlesOf(child.session, { leafId: childLeaf, toolCallId: CHILD_SPAWN_CALL_ID }, registry as unknown as ParentHandles["modelRegistry"]), inheritContext: true });
      try {
        const grandchildFirst = captured.at(-1);
        if (!grandchildFirst) throw new Error("the grandchild's first request was not captured");
        // Two generations: the grandchild's bytes begin with everything the child had sent.
        expect(json(grandchildFirst.messages).slice(0, childLastRequest.messages.length)).toEqual(json(childLastRequest.messages));
        expect(grandchildFirst.messages.length).toBe(childLastRequest.messages.length + 1);
        // The grandparent's bash call and result are still in the copied prefix (AC2 at depth 2).
        expect(JSON.stringify(grandchildFirst.messages)).toContain(BASH_CALL_ID);
        expect(JSON.stringify(grandchildFirst.messages)).toContain(PARENT_VALUE);
        // The child's own prompt is copied too, and its header names the child's file.
        expect(JSON.stringify(grandchildFirst.messages)).toContain("research it");
        expect(grandchild.session.sessionManager.getHeader()?.parentSession).toBe(child.session.sessionManager.getSessionFile());
        expect(grandchild.session.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === FORK_ENTRY_TYPE)).toBe(true);
        // The child's spawn call is not in its own last request: the fork ends before it.
        expect(JSON.stringify(childLastRequest.messages)).not.toContain(CHILD_SPAWN_CALL_ID);
      } finally {
        grandchild.session.dispose();
      }
    } finally {
      child.session.dispose();
    }
  });

  it("forks a normal append-mode child, copying its messages although its prompt is not rebuilt", async () => {
    const { captured, parent, pi, registry } = await setup();
    const appendChild = await runAgent(undefined, "append-probe", "do the thing", { pi, parent: handlesOf(parent, { leafId: parent.sessionManager.getLeafId() ?? "none", toolCallId: "none" }, registry as unknown as ParentHandles["modelRegistry"]) });
    try {
      // Its own system prompt is the append-mode subagent prompt, not pi's.
      expect((appendChild.session.messages[0] as SystemMessage).role).toBe("system");
      expect(JSON.stringify(appendChild.session.messages[0])).toContain("You are an ordinary subagent.");
      appendChild.session.sessionManager.appendMessage(spawnCallAssistant("append-spawn-1"));
      const leaf = appendChild.session.sessionManager.getLeafId();
      if (leaf === null) throw new Error("the append child has no leaf");
      const before = captured.length;

      const grandchild = await runAgent(undefined, "fork", "go deeper", { pi, parent: handlesOf(appendChild.session, { leafId: leaf, toolCallId: "append-spawn-1" }, registry as unknown as ParentHandles["modelRegistry"]), inheritContext: true });
      try {
        expect(captured.length).toBeGreaterThan(before);
        const first = captured[before];
        // The append child's task is in the copy, and the fork's own task follows it.
        expect(JSON.stringify(first.messages)).toContain("do the thing");
        expect(JSON.stringify(first.messages)).toContain("go deeper");
        expect(grandchild.session.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === FORK_ENTRY_TYPE)).toBe(true);
      } finally {
        grandchild.session.dispose();
      }
    } finally {
      appendChild.session.dispose();
    }
  });
});
