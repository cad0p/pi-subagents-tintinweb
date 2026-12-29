/**
 * inherit-context-fork-e2e.test.ts — a `fork` child reaches the provider as the parent's own
 * prefix (#267 AC1/AC2, #366), against a REAL parent session and the faux provider capturing
 * what each request carried.
 *
 * The parent is a real `createAgentSession` with a file-backed session: it reads `value.txt`
 * through a real `bash` call, so the fork has a tool call and a tool result to copy. The spawn
 * call is persisted the way pi persists it — the assistant message at `message_end`, then its
 * tool result — and the anchor is captured between the two, exactly as the Agent tool captures
 * it (D2). The child is spawned by the real `runAgent`.
 *
 * AC1's cache read needs a provider that reports it; the portable proof is here: the child's
 * first request's messages begin with the parent's last request's messages byte for byte, its
 * tool declarations are the parent's in the parent's order, and the spawn call's own result is
 * not in it. AC2 is the bash `toolResult` with the parent's `toolCallId`.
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
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ParentHandles, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.js";
import { FORK_ENTRY_TYPE } from "../src/session-role.js";
import type { ThinkingLevel } from "../src/types.js";
import { createFauxModelRuntime } from "./helpers/faux-runtime.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

vi.setConfig({ testTimeout: 60_000 });

const BASH_CALL_ID = "parent-bash-1";
const SPAWN_CALL_ID = "parent-spawn-1";
const PARENT_VALUE = "PARENT-VALUE";

/** One request the faux provider received, as the provider saw it. */
interface Captured {
  messages: Message[];
  model: string;
  /** The leading system message's declared tools, in declaration order. */
  tools: string[];
}

const dirs: string[] = [];
const fauxes: Array<{ unregister(): void }> = [];
const prevAgentDirs: Array<string | undefined> = [];

afterEach(() => {
  for (const faux of fauxes.splice(0)) faux.unregister();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  while (prevAgentDirs.length > 0) {
    const prev = prevAgentDirs.pop();
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

/** The leading system message's declared tool names: declaration order is part of the prefix. */
function toolsOf(messages: readonly Message[]): string[] {
  const leading = messages[0] as SystemMessage | undefined;
  return (leading?.toolsAdded ?? []).map((tool) => tool.name);
}

function json(messages: readonly Message[]): string[] {
  return messages.map((message) => JSON.stringify(message));
}

/** The entries a session recorded after its fork marker. */
function entriesAfterMarker(entries: readonly { type: string; customType?: string }[]): readonly { type: string }[] {
  const at = entries.findIndex((entry) => entry.type === "custom" && entry.customType === FORK_ENTRY_TYPE);
  return at < 0 ? [] : entries.slice(at + 1);
}

interface SpawnOptions {
  /**
   * The pin the manager hands the run (`SpawnOptions.model`, resolved by the caller). A fork has no
   * agent file to carry one.
   */
  model?: "faux-2";
  /** The pin the manager hands the run (`SpawnOptions.thinkingLevel`). */
  thinking?: ThinkingLevel;
  /** Replace the parent loader's prompt with a custom one, which a forked child cannot rebuild. */
  customParentPrompt?: string;
  /**
   * The model the parent's session runs. `faux-2` differs from the settings default the child would
   * resolve on its own, which is what makes the unpinned row tell a restore from a default (#331 F4).
   */
  parentModel?: "faux-1" | "faux-2";
  /**
   * Give the parent the four orchestration tools a main session carries, so the fork's tool block has a
   * spawn pair to reproduce (#267 F1). Their definitions are the extension's own, built by the same
   * factory a nested child uses.
   */
  orchestrationTools?: boolean;
}

/**
 * A manager the parent's orchestration tools are built against. It never runs anything: the one
 * nested call this file makes answers from these stubs, which is what tells "allowed" from "refused".
 */
function fakeNestedManager(): NestedAgentManager {
  return {
    spawn: () => "child-1",
    deliver: async () => "delivered" as const,
    refusalOf: () => undefined,
    modelFallbackOf: () => undefined,
    getRecord: () => undefined,
    sessionFileOf: async () => undefined,
    resolveRecord: () => undefined,
    isDraining: () => false,
    listAgents: () => [],
    abort: () => false,
    adoptingIdsFor: () => [],
    sendToMain: () => "",
    noteOwnerReport: () => {},
  };
}

/** The ctx a nested tool call runs in: the child's own branch and registry. */
function nestedCallCtx(cwd: string) {
  return {
    cwd,
    model: undefined,
    modelRegistry: { find: () => undefined, getAvailable: () => [], hasConfiguredAuth: () => true, isUsingOAuth: () => false },
    sessionManager: { getSessionId: () => "child-session", getLeafId: () => null },
  } as never;
}

/**
 * Build a real parent session, let it read `value.txt` through `bash`, persist the spawn call
 * the way pi does, and spawn `fork-probe` through `runAgent`.
 */
async function runForkSpawn(options: SpawnOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "inherit-fork-e2e-"));
  dirs.push(cwd);
  prevAgentDirs.push(process.env.PI_CODING_AGENT_DIR);
  // Hermetic agent dir: the file under test is the only agent the loader can see.
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  writeFileSync(join(cwd, "value.txt"), `${PARENT_VALUE}\n`);

  const faux = registerFauxProvider({
    provider: "faux",
    models: [
      { id: "faux-1", contextWindow: 200_000, reasoning: true },
      { id: "faux-2", contextWindow: 200_000, reasoning: true },
    ],
  });
  fauxes.push(faux);

  const captured: Captured[] = [];
  /** A scripted answer that records the request that asked for it. */
  const record = (answer: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: readonly Message[] }, _options: unknown, _state: unknown, model: { id: string }) => {
    captured.push({ messages: JSON.parse(JSON.stringify(context.messages)) as Message[], model: model.id, tools: toolsOf(context.messages) });
    return answer;
  };
  faux.setResponses([
    record(fauxAssistantMessage([fauxToolCall("bash", { command: "cat value.txt" }, { id: BASH_CALL_ID })])),
    record(fauxAssistantMessage([fauxText("PARENT-ANSWER")])),
    // The spawn call is the model's response to the parent's next turn, exactly as the Agent
    // tool receives it. It is marked aborted so pi persists the assistant message and runs no
    // tool: the parent's own file then ends at the call, and the fork's last message is the user
    // turn that asked for it.
    record(fauxAssistantMessage([fauxToolCall("Agent", { description: "a fork", prompt: "do the thing", subagent_type: "fork" }, { id: SPAWN_CALL_ID })], { stopReason: "aborted" })),
    record(fauxAssistantMessage([fauxText("CHILD-ANSWER")])),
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

  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(options.customParentPrompt === undefined
      ? {}
      : { systemPromptOverride: () => options.customParentPrompt as string, appendSystemPromptOverride: () => [] }),
  });
  await loader.reload();

  // A main session declares the four orchestration tools next to its built-ins; the row below needs
  // that shape, and the definitions come from the factory a nested child spreads.
  const nestedManager = fakeNestedManager();
  const orchestrationTools = options.orchestrationTools === true
    ? createNestedSubagentTools({
        manager: nestedManager,
        root: nestedManager,
        pi: {} as never,
        parentAgentId: "parent-000001",
        depth: 1,
        maxSubagentDepth: 2,
        allowedSubagents: "all",
        configCwd: cwd,
      })
    : [];
  const parentManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session: parent } = await createAgentSession({
    cwd,
    agentDir,
    model: faux.getModel(options.parentModel ?? "faux-1"),
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager: parentManager,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    tools: ["read", "bash", ...orchestrationTools.map((tool) => tool.name)],
    ...(orchestrationTools.length > 0 ? { customTools: orchestrationTools } : {}),
  });
  // Turn 1: a real bash call and its result, then the parent's answer.
  await parent.prompt("read value.txt");
  // Turn 2: the spawn call. The parent's request that asked for it is the last request before
  // the fork, and the assistant message carrying the call answers exactly that request.
  await parent.prompt("spawn a child").catch(() => undefined);
  const parentLastRequest = captured.at(-1);
  expect(parentLastRequest?.messages.some((message) => message.role === "toolResult")).toBe(true);

  // The anchor is the pair the Agent tool captures, and the parent's leaf is the assistant message
  // carrying the call: everything the parent had said and done, and the spawn turn's own ask.
  const leafId = parentManager.getLeafId();
  if (leafId === null) throw new Error("the parent has no leaf to anchor at");
  expect(JSON.stringify(parentManager.getBranch(leafId))).toContain(SPAWN_CALL_ID);
  const forkAnchor = { leafId, toolCallId: SPAWN_CALL_ID };
  const parentFile = parentManager.getSessionFile();
  if (parentFile === undefined) throw new Error("the parent wrote no session file");

  const sections = getCurrentSystemMessage(parent.messages)?.sections;
  const parentHandles: ParentHandles = {
    cwd,
    systemPrompt: parent.systemPrompt,
    projectTrusted: true,
    modelRegistry: registry,
    sections,
    forkAnchor,
    activeTools: parent.getActiveToolNames(),
    session: { file: parentFile, dir: parentManager.getSessionDir() },
  };
  expect(sections?.skills).toBeUndefined();
  expect(sections?.project_context).toBeUndefined();

  // #366: the fork is a reserved TYPE, so there is no agent file to write: the registry always
  // carries it, and the pins below are the manager's spawn options.
  registerAgents(new Map());

  let childSession: Awaited<ReturnType<typeof runAgent>>["session"] | undefined;
  let failure: unknown;
  try {
    await runAgent(undefined, "fork", "do the thing", {
      pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }), getActiveTools: () => parent.getActiveToolNames() } as never,
      parent: parentHandles,
      // What the manager sets for `isForkType(type)`: the type is the opt-in, the flag is its plumbing.
      inheritContext: true,
      ...(options.model === undefined ? {} : { model: faux.getModel(options.model) }),
      ...(options.thinking === undefined ? {} : { thinkingLevel: options.thinking }),
      // The manager hands a real spawn this child's own nesting context; a fork refuses without one
      // because it could not build the parent's block.
      ...(options.orchestrationTools === true
        ? { nestedRuntime: { manager: nestedManager, parentAgentId: "child-uuid-00001", depth: 1, maxSubagentDepth: 2 } }
        : {}),
      onSessionCreated: (session) => {
        childSession = session;
      },
    });
  } catch (err) {
    failure = err;
  }
  return { cwd, parent, parentLastRequest, captured, childSession, failure, parentHandles, parentTools: parent.getActiveToolNames() };
}

describe("a fork child is the parent's own prefix (#267, #366)", () => {
  it("(1+2) sends the parent's prefix byte for byte, with the parent's tools and tool result, and not the spawn call", async () => {
    const { parent, parentLastRequest, captured, childSession, failure } = await runForkSpawn();
    expect(failure).toBeUndefined();
    const childFirst = captured.at(-1);
    if (!parentLastRequest || !childFirst) throw new Error("both requests were not captured");

    // AC1: the child's first request starts with the parent's last request, message for message.
    // The child's own turn follows in the same message list.
    expect(json(childFirst.messages).slice(0, parentLastRequest.messages.length)).toEqual(json(parentLastRequest.messages));
    expect(childFirst.messages.length).toBe(parentLastRequest.messages.length + 1);
    // The system block, tool declarations included, is the parent's, in the parent's order.
    expect(JSON.stringify(childFirst.messages[0])).toBe(JSON.stringify(parentLastRequest.messages[0]));
    expect(childFirst.tools).toEqual(parentLastRequest.tools);
    expect(childFirst.tools).toEqual(parent.getActiveToolNames());

    // AC2: the parent's bash call and its result are in the child's request.
    const results = childFirst.messages.flatMap((message) => (message.role === "toolResult" ? [message] : []));
    expect(results.map((message) => message.toolCallId)).toContain(BASH_CALL_ID);
    expect(JSON.stringify(results)).toContain(PARENT_VALUE);

    // The spawn call and its own result are not: the fork ends at the message before the call.
    expect(JSON.stringify(childFirst.messages)).not.toContain(SPAWN_CALL_ID);
    // The child still is a real fork: its file names the parent and records the boundary.
    const entries = childSession?.sessionManager.getEntries() ?? [];
    expect(childSession?.sessionManager.getHeader()?.parentSession).toBe(parent.sessionManager.getSessionFile());
    expect(entries.some((entry) => entry.type === "custom" && entry.customType === FORK_ENTRY_TYPE)).toBe(true);
  });

  it("(F1) forks over a parent carrying the full main tool set, and the fork may spawn", async () => {
    const { cwd, parentLastRequest, captured, childSession, failure, parentTools } = await runForkSpawn({ orchestrationTools: true });
    // On 7cc4845 this spawn is refused: the child drops the parent's Agent and TaskStop and the
    // pre-flight blames the agent file for a difference the extension introduced.
    expect(failure).toBeUndefined();
    const childFirst = captured.at(-1);
    if (!parentLastRequest || !childFirst) throw new Error("both requests were not captured");
    // The parent really declared them, so the row is about the four and not about read/bash.
    expect(parentTools).toEqual(expect.arrayContaining(["Agent", "ListAgents", "SendMessage", "TaskStop"]));
    // The child's tool block is the parent's, definition for definition and in the parent's order:
    // that block is what the provider's cache keys the fork's shared prefix on.
    expect(childFirst.tools).toEqual(parentLastRequest.tools);
    expect(childFirst.tools).toEqual(parentTools);
    // #366: a fork is its caller, so it may start what the caller may — but never another fork,
    // and that refusal is the first thing the nested Agent call checks.
    const agent = childSession?.getToolDefinition("Agent");
    const forkOfFork = await agent?.execute(
      "child-agent-call-fork",
      { subagent_type: "fork", description: "d", prompt: "p" },
      undefined,
      undefined,
      nestedCallCtx(cwd),
    );
    expect((forkOfFork as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect(JSON.stringify(forkOfFork)).toContain("A fork cannot start a fork. Start another agent type, or do the work yourself.");
    // Any other type is admitted: a top-level fork is the main session, which may spawn anything.
    const spawnOther = await agent?.execute(
      "child-agent-call",
      { subagent_type: "general-purpose", description: "d", prompt: "p" },
      undefined,
      undefined,
      nestedCallCtx(cwd),
    );
    expect((spawnOther as { isError?: boolean } | undefined)?.isError).toBe(false);
    expect(JSON.stringify(spawnOther)).toContain("Nested agent started in background.");
  });

  it("(4) an unpinned fork runs the parent's model and thinking, and records no change", async () => {
    // The parent runs faux-2 while the settings default the child would resolve on its own is faux-1:
    // the row tells "restored the parent's live selection" from "resolved a default" (#331 F4).
    const { parent, captured, childSession, failure } = await runForkSpawn({ parentModel: "faux-2" });
    expect(parent.model?.id).toBe("faux-2");
    expect(failure).toBeUndefined();
    expect(captured.at(-1)?.model).toBe(parent.model?.id);
    expect(childSession?.model?.id).toBe(parent.model?.id);
    expect(childSession?.thinkingLevel).toBe(parent.thinkingLevel);
    const changes = entriesAfterMarker(childSession?.sessionManager.getEntries() ?? [])
      .filter((entry) => entry.type === "model_change" || entry.type === "thinking_level_change");
    expect(changes).toEqual([]);
  });

  it("(4) a model pin runs the pin and records one model_change after the fork marker", async () => {
    const { parent, captured, childSession, failure } = await runForkSpawn({ model: "faux-2" });
    expect(failure).toBeUndefined();
    expect(childSession?.model?.id).toBe("faux-2");
    expect(captured.at(-1)?.model).toBe("faux-2");
    // The pin changes the model, not the bytes: the copied prefix is still the parent's.
    const childFirst = captured.at(-1);
    expect(childFirst?.messages.length).toBeGreaterThan(1);
    expect(childFirst?.model).not.toBe(parent.model?.id);
    const after = entriesAfterMarker(childSession?.sessionManager.getEntries() ?? []);
    expect(after.filter((entry) => entry.type === "model_change")).toHaveLength(1);
    expect(after.find((entry) => entry.type === "model_change")).toMatchObject({ provider: "faux", modelId: "faux-2" });
    expect(after.filter((entry) => entry.type === "thinking_level_change")).toEqual([]);
  });

  it("(4) a pinned fork on another model spawns although its rebuilt prompt differs, and records the pin", async () => {
    // The parent's prompt carries an override the child's loader cannot rebuild. On a different
    // model that cannot buy a cache hit, so the pin forks anyway (§5/Q5) and pi patches or
    // collapses the head; the copied messages are still the fork's.
    const { parentLastRequest, captured, childSession, failure } = await runForkSpawn({ model: "faux-2", customParentPrompt: "PARENT-CUSTOM-PROMPT" });
    expect(failure).toBeUndefined();
    const childFirst = captured.at(-1);
    if (!parentLastRequest || !childFirst) throw new Error("both requests were not captured");
    expect(childFirst.model).toBe("faux-2");
    expect(childSession?.model?.id).toBe("faux-2");
    // Everything but the head is byte-identical: the parent's bash call and result are the fork's.
    const withoutSystem = (messages: Message[]) => json(messages.filter((message) => message.role !== "system"));
    expect(withoutSystem(childFirst.messages).slice(0, withoutSystem(parentLastRequest.messages).length)).toEqual(withoutSystem(parentLastRequest.messages));
    expect(JSON.stringify(childFirst.messages)).toContain(BASH_CALL_ID);
    expect(JSON.stringify(childFirst.messages)).not.toContain(SPAWN_CALL_ID);
    // The pin is recorded after the fork marker, so the file, footer and a resume name it.
    const after = entriesAfterMarker(childSession?.sessionManager.getEntries() ?? []);
    expect(after.filter((entry) => entry.type === "model_change")).toHaveLength(1);
    expect(after.find((entry) => entry.type === "model_change")).toMatchObject({ provider: "faux", modelId: "faux-2" });
  });

  it("(4) a thinking: pin changes the level only, and records no model_change", async () => {
    const { parent, captured, childSession, failure } = await runForkSpawn({ thinking: "high" });
    expect(failure).toBeUndefined();
    expect(childSession?.thinkingLevel).toBe("high");
    expect(childSession?.thinkingLevel).not.toBe(parent.thinkingLevel);
    expect(captured.at(-1)?.model).toBe(parent.model?.id);
    const after = entriesAfterMarker(childSession?.sessionManager.getEntries() ?? []);
    expect(after.filter((entry) => entry.type === "thinking_level_change")).toHaveLength(1);
    expect(after.filter((entry) => entry.type === "model_change")).toEqual([]);
  });

  // #372: the system prompt is not compared before the run. The comparison ran before the child's
  // before_agent_start handlers, so it warned about prompts pi never sent; a real difference costs a
  // cache miss, which the main session reports under pi's notices.cacheMisses.
  it("(5) forks on the parent's model although its rebuilt prompt differs: the copied messages are the fork's", async () => {
    const { parentLastRequest, captured, childSession, failure } = await runForkSpawn({ customParentPrompt: "PARENT-CUSTOM-PROMPT" });
    expect(failure).toBeUndefined();
    // Three parent requests (bash, answer, spawn call), then the child's first.
    expect(captured).toHaveLength(4);
    const childFirst = captured.at(-1);
    if (!parentLastRequest || !childFirst) throw new Error("both requests were not captured");
    expect(childFirst.model).toBe(parentLastRequest.model);
    expect(childSession?.model?.id).toBe(parentLastRequest.model);
    const withoutSystem = (messages: Message[]) => json(messages.filter((message) => message.role !== "system"));
    expect(withoutSystem(childFirst.messages).slice(0, withoutSystem(parentLastRequest.messages).length)).toEqual(withoutSystem(parentLastRequest.messages));
    expect(JSON.stringify(childFirst.messages)).toContain(BASH_CALL_ID);
  });
});
