/**
 * profile-harness.ts — the mock main session the agent-profile suites (#265) drive: pi's extension
 * API, the InteractiveMode capture probe, and a session context whose model, thinking and scope
 * follow pi's actions. Kept in one place because the capture is module state: a suite that must
 * start before it gets its own module graph (a separate test file) and builds the same ctx here.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import subagentsExtension from "../../src/index.js";
import { makePi } from "./subagents-harness.js";

/** The models every agent-profile suite resolves against. */
export const BASE = { provider: "anthropic", id: "base", api: "anthropic-messages", reasoning: true, name: "base" };
export const FAST = { provider: "anthropic", id: "fast", api: "anthropic-messages", reasoning: true, name: "fast" };
export const OTHER = { provider: "openai", id: "other", api: "openai-responses", reasoning: true, name: "other" };
export const MODELS = [BASE, FAST];

/** The project agents the suites pick: `fast` pins a model and level, `scoped` also pins a scope. */
export function writeProfileAgents(cwd: string): void {
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "agents", "fast.md"), "---\ndescription: fast\nmodel: anthropic/fast\nthinking: high\n---\nbody");
  writeFileSync(join(cwd, ".pi", "agents", "scoped.md"), "---\ndescription: scoped\nmodel: anthropic/fast\nscoped_models: anthropic/fast, anthropic/base\n---\nbody");
}

export interface ProfileSetupOptions {
  mode?: string;
  entries?: unknown[];
  messages?: unknown[];
  settings?: Record<string, unknown>;
  editor?: unknown;
}

/** A root session context whose model and thinking follow pi's actions, as pi's lazy getters do. */
export function setupProfile(cwd: string, options: ProfileSetupOptions = {}) {
  const { pi, lifecycle, commands, shortcuts } = makePi();
  const state = { model: BASE as typeof BASE | undefined, thinking: "medium", scope: [] as { model: typeof BASE }[] };
  const settings = options.settings ?? { defaultProvider: "anthropic", defaultModel: "base", defaultThinkingLevel: "low" };
  pi.getSettings = vi.fn(() => settings);
  pi.getThinkingLevel = vi.fn(() => state.thinking);
  pi.setThinkingLevel = vi.fn((level: string) => { state.thinking = level; });
  // pi's switch rule, reduced to the global default: setModel sets the level itself.
  pi.setModel = vi.fn(async (model: typeof BASE) => { state.model = model; state.thinking = String(settings.defaultThinkingLevel ?? state.thinking); return true; });
  const ui = {
    setStatus: vi.fn(),
    setWidget: vi.fn(),
    notify: vi.fn(),
    onTerminalInput: vi.fn(() => vi.fn()),
    getEditorText: vi.fn(() => ""),
    custom: vi.fn(),
    // pi's slot: the factory last set, read back by getEditorComponent.
    editor: options.editor,
    setEditorComponent: vi.fn((factory: unknown) => { ui.editor = factory; }),
    getEditorComponent: vi.fn(() => ui.editor),
    theme: { fg: (_color: string, text: string) => text },
  };
  const ctx = {
    hasUI: true,
    mode: options.mode ?? "tui",
    ui,
    cwd,
    get model() { return state.model; },
    get scopedModels() { return state.scope; },
    modelRegistry: {
      find: (provider: string, id: string) => MODELS.find((m) => m.provider === provider && m.id === id),
      getAll: () => MODELS,
      getAvailable: () => MODELS,
      hasConfiguredAuth: () => true,
    },
    sessionManager: {
      getSessionId: () => "s1",
      getBranch: () => [],
      getEntries: () => options.entries ?? [],
      getSessionFile: () => undefined,
      getHeader: () => ({ type: "session" }),
      // pi's hasExistingSession: a resumed session file only exists once it holds a conversation.
      buildSessionProjection: () => ({ messages: options.messages ?? [{ role: "user", content: "hi" }] }),
    },
    getSystemPrompt: () => "parent",
  };
  subagentsExtension(pi);
  const start = (reason = "startup") => lifecycle.get("session_start")({ reason }, ctx);
  /** The label the installed editor draws, read off its top rule. */
  const label = () => {
    const factory = ui.editor as (tui: unknown, theme: unknown, kb: unknown) => { render(width: number): string[] };
    const rule = factory({ requestRender: () => {}, terminal: { rows: 40, columns: 60 } }, { borderColor: (s: string) => s, selectList: {} }, { matches: () => false }).render(60)[0];
    return rule.replace(/─+/g, " ").trim();
  };
  /** A session object the capture hands pi: a scope write lands in `state.scope`. */
  const newSession = () => ({ setScopedModels: vi.fn((scope: { model: typeof BASE }[]) => { state.scope = scope; }) });
  /** Fire the capture probe with a fake InteractiveMode, so capture-time writes reach `state.scope`. */
  const capture = (session = newSession()) => {
    const chatContainer = { clear: () => {}, children: [] };
    const im = { renderSessionEntries: () => {}, chatContainer, documentContainer: { children: [chatContainer] }, session };
    try {
      (InteractiveMode.prototype as unknown as { renderSessionEntries: (...args: unknown[]) => void }).renderSessionEntries.call(im, []);
    } catch {
      // pi's own renderSessionEntries runs on the fake after the capture and fails; the capture is what counts.
    }
    return session;
  };
  return { pi, ui, ctx, state, commands, shortcuts, start, label, newSession, capture };
}
