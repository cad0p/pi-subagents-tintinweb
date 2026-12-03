/**
 * The main-session agent profile through the real extension (#265): what the root activation
 * registers, the editor it installs, the session_start restore, and `/agent` / ctrl+space applying
 * through pi's actions. The pipeline's ordering and refusals are unit-tested in profile.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInChildSessionContext } from "../src/child-context.js";
import subagentsExtension from "../src/index.js";
import { PROFILE_ENTRY_TYPE } from "../src/profile.js";
import { ProfileEditor } from "../src/ui/profile-editor.js";
import { BASE, FAST, MODELS, OTHER, type ProfileSetupOptions, setupProfile, writeProfileAgents } from "./helpers/profile-harness.js";
import { makePi } from "./helpers/subagents-harness.js";

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;

beforeEach(() => {
  originalCwd = process.cwd();
  cwd = mkdtempSync(join(tmpdir(), "agent-profile-wiring-"));
  process.chdir(cwd);
  originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  originalHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
  process.env.HOME = cwd;
  writeProfileAgents(cwd);
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
  process.chdir(originalCwd);
  if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalHome == null) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(cwd, { recursive: true, force: true });
});

/** The shared mock session, bound to this suite's temp cwd. */
const setup = (options: ProfileSetupOptions = {}) => setupProfile(cwd, options);

describe("agent profile wiring (#265)", () => {
  it("the root activation registers /agent and ctrl+space and installs the labelled editor in the TUI", async () => {
    const t = setup();
    await t.start();
    expect(t.commands.has("agent")).toBe(true);
    expect(t.shortcuts.has("ctrl+space")).toBe(true);
    expect(t.ui.setEditorComponent).toHaveBeenCalledTimes(1);
    const factory = t.ui.setEditorComponent.mock.calls[0][0];
    const tui = { requestRender: () => {}, terminal: { rows: 40, columns: 60 } };
    const editor = factory(tui, { borderColor: (s: string) => s, selectList: {} }, { matches: () => false });
    expect(editor).toBeInstanceOf(ProfileEditor);
    expect(editor.render(60)[0]).toContain(" default ──");
  });

  it("never replaces an editor another extension installed, and says so once per activation", async () => {
    const foreign = vi.fn();
    const t = setup({ editor: foreign });
    await t.start();
    await t.start();
    expect(t.ui.setEditorComponent).not.toHaveBeenCalled();
    expect(t.ui.editor).toBe(foreign);
    const warnings = t.ui.notify.mock.calls.filter((call: unknown[]) => String(call[0]).startsWith("Another extension owns the prompt editor"));
    expect(warnings).toEqual([["Another extension owns the prompt editor: the agent profile label is hidden. /agent and ctrl+space still work.", "warning"]]);
    // The commands do not depend on the label.
    await t.commands.get("agent").handler("fast", t.ctx);
    expect(t.pi.setModel).toHaveBeenCalledWith(FAST);
  });

  it("reinstalls over its own factory from a previous activation (/reload builds a new one)", async () => {
    const first = setup();
    await first.start();
    const previous = first.ui.editor;
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
    const second = setup({ editor: previous });
    await second.start();
    expect(second.ui.setEditorComponent).toHaveBeenCalledTimes(1);
    expect(second.ui.editor).not.toBe(previous);
    expect(second.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Another extension owns the prompt editor"), "warning");
  });

  it("/reload keeps a scope changed elsewhere and writes nothing: only the name comes back", async () => {
    const entries: unknown[] = [];
    const t = setup({ entries });
    t.pi.appendEntry.mockImplementation((customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); });
    const session = t.capture();
    await t.start();
    await t.commands.get("agent").handler("scoped", t.ctx);
    expect(t.state.scope.map((entry) => entry.model.id)).toEqual(["fast", "base"]);
    expect(t.label()).toBe("scoped");
    // An in-session /scoped-models change after the pick, then /reload: pi keeps the same session,
    // so the scope survives it and the restore must not put the profile's back.
    t.state.scope = [];
    session.setScopedModels.mockClear();
    t.pi.setModel.mockClear();
    t.pi.setThinkingLevel.mockClear();
    await t.start("reload");
    expect(session.setScopedModels).not.toHaveBeenCalled();
    expect(t.state.scope).toEqual([]);
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(t.label()).toBe("scoped");
  });

  it("resume on the pinned model writes only the scope: pi restored the model itself", async () => {
    const entries = [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "scoped" } }];
    const t = setup({ entries });
    t.state.model = FAST; // pi restored the model from the session file
    const session = t.capture();
    await t.start("resume");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(session.setScopedModels).toHaveBeenCalledTimes(1);
    expect(t.state.scope.map((entry) => entry.model.id)).toEqual(["fast", "base"]);
    expect(t.label()).toBe("scoped");
  });

  it("default owns the settings scope: --model inside enabledModels reads default, outside it (custom)", async () => {
    const settings = { defaultProvider: "anthropic", defaultModel: "base", enabledModels: ["anthropic/base", "anthropic/fast"] };
    const inside = setup({ settings });
    inside.state.model = FAST; // --model fast, which enabledModels covers
    inside.state.scope = [{ model: BASE }, { model: FAST }];
    await inside.start();
    expect(inside.label()).toBe("default");

    const outside = setup({ settings: { ...settings, enabledModels: ["anthropic/base"] } });
    outside.state.model = FAST; // --model fast, outside the scope
    outside.state.scope = [{ model: BASE }];
    await outside.start();
    expect(outside.label()).toBe("(custom)");

    // No scope at all: only the settings default model reads default.
    const unscoped = setup({ settings: { defaultProvider: "anthropic", defaultModel: "base" } });
    unscoped.state.model = FAST;
    await unscoped.start();
    expect(unscoped.label()).toBe("(custom)");
  });

  // The ESC/CSI case of profile-editor.test.ts, on the notices and completion labels index.ts builds.
  it("sanitizes a hostile type name in a notice and a completion label; the completion value stays raw", async () => {
    const hostile = "ev\x1b[31mil\nname";
    writeFileSync(join(cwd, ".pi", "agents", `${hostile}.md`), "---\ndescription: hostile\nthinking: low\n---\nbody");
    const t = setup({ entries: [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "gone\x1b[2J\nx" } }] });
    await t.start();
    const notice = t.ui.notify.mock.calls.map((call: unknown[]) => String(call[0])).find((text: string) => text.startsWith("Agent profile gone"));
    expect(notice).toBeDefined();
    expect(notice).not.toMatch(/[\x00-\x1f\x7f]/);
    const items = t.commands.get("agent").getArgumentCompletions("ev") as { value: string; label: string }[];
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(hostile);
    expect(items[0].label).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it("a child activation registers neither", () => {
    const child = makePi();
    runInChildSessionContext(() => subagentsExtension(child.pi));
    expect(child.commands.has("agent")).toBe(false);
    expect(child.shortcuts.has("ctrl+space")).toBe(false);
  });

  it("/agent <type> applies model and thinking through pi and persists the pick; /agent default writes the tombstone", async () => {
    const t = setup();
    await t.start();
    await t.commands.get("agent").handler("FAST", t.ctx);
    expect(t.pi.setModel).toHaveBeenCalledWith(FAST);
    expect(t.pi.setThinkingLevel).toHaveBeenCalledWith("high");
    expect(t.pi.appendEntry).toHaveBeenLastCalledWith(PROFILE_ENTRY_TYPE, { type: "fast" });
    expect(t.ui.notify).toHaveBeenLastCalledWith("Profile: fast (anthropic/fast, high)", "info");

    await t.commands.get("agent").handler("default", t.ctx);
    // pi's settings, not the startup state: the level is what pi's model switch gave.
    expect(t.state).toMatchObject({ model: BASE, thinking: "low" });
    expect(t.pi.appendEntry).toHaveBeenLastCalledWith(PROFILE_ENTRY_TYPE, { type: null });
  });

  it("/agent refuses an unknown type, and outside the TUI refuses a scope-pinning profile whole", async () => {
    const t = setup({ mode: "rpc" });
    await t.start();
    expect(t.ui.setEditorComponent).not.toHaveBeenCalled();
    await t.commands.get("agent").handler("nope", t.ctx);
    expect(t.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Unknown or disabled agent type "nope". Available: default,'), "error");
    await t.commands.get("agent").handler("scoped", t.ctx);
    expect(t.ui.notify).toHaveBeenLastCalledWith("Agent profile scoped: scoped_models needs the TUI; nothing applied", "error");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.appendEntry).not.toHaveBeenCalledWith(PROFILE_ENTRY_TYPE, expect.anything());
  });

  it("ctrl+space cycles from default to the first enabled agent type", async () => {
    const t = setup();
    await t.start();
    await t.shortcuts.get("ctrl+space").handler(t.ctx);
    const first = t.pi.appendEntry.mock.calls.find((call: unknown[]) => call[0] === PROFILE_ENTRY_TYPE);
    expect(first?.[1]).toEqual({ type: expect.any(String) });
  });

  it("two fast ctrl+space presses land on two successive profiles, not the same one twice", async () => {
    // Project agents only, and one more that needs no scope write (the test has no captured TUI).
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ disableDefaultAgents: true }));
    writeFileSync(join(cwd, ".pi", "agents", "low.md"), "---\ndescription: low\nthinking: low\n---\nbody");
    const t = setup();
    await t.start();
    const press = () => t.shortcuts.get("ctrl+space").handler(t.ctx);
    // Not awaited between: the second press arrives while the first apply awaits setModel.
    await Promise.all([press(), press()]);
    const picks = t.pi.appendEntry.mock.calls.filter((call: unknown[]) => call[0] === PROFILE_ENTRY_TYPE).map((call: unknown[]) => call[1]);
    // Two successive steps of the cycle (registry order), never the first one twice.
    expect(picks).toHaveLength(2);
    expect(picks[0]).not.toEqual(picks[1]);
    expect(t.ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error");
  });

  it("a ctrl+space during the session_start restore queues behind it and cycles from the restored profile", async () => {
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ disableDefaultAgents: true }));
    writeFileSync(join(cwd, ".pi", "agents", "low.md"), "---\ndescription: low\nthinking: low\n---\nbody");
    // fast pins a scope, so its restore blocks on the scope resolution — and that read takes a while.
    writeFileSync(join(cwd, ".pi", "agents", "fast.md"), "---\ndescription: fast\nmodel: anthropic/fast\nthinking: high\nscoped_models: anthropic/fast, anthropic/base\n---\nbody");
    const t = setup({ entries: [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "fast" } }] });
    const registry = t.ctx.modelRegistry as { getAvailable: unknown };
    registry.getAvailable = () => new Promise((resolve) => setTimeout(() => resolve(MODELS), 20));
    const starting = t.start();
    await new Promise((resolve) => setImmediate(resolve));
    const pressed = t.shortcuts.get("ctrl+space").handler(t.ctx);
    await Promise.all([starting, pressed]);
    const picks = t.pi.appendEntry.mock.calls.filter((call: unknown[]) => call[0] === PROFILE_ENTRY_TYPE).map((call: unknown[]) => call[1]);
    // Unqueued, the press would read default and land on fast again; queued, it steps past fast.
    expect(picks).toHaveLength(1);
    expect(picks[0]).not.toEqual({ type: "fast" });
  });

  it("ctrl+space steps past a refused default instead of sticking on it", async () => {
    const t = setup({ settings: {} });
    await t.start();
    const press = async () => t.shortcuts.get("ctrl+space").handler(t.ctx);
    const refusal = "Agent profile default: settings name no defaultProvider/defaultModel; nothing applied";
    const lastNotice = () => t.ui.notify.mock.calls.at(-1)?.[0];
    // Around the registry until the wrap reaches default, which settings cannot satisfy.
    for (let i = 0; i < 20 && lastNotice() !== refusal; i++) await press();
    expect(lastNotice()).toBe(refusal);
    await press(); // past the refused default, to the first agent type again
    const picks = t.pi.appendEntry.mock.calls.filter((call: unknown[]) => call[0] === PROFILE_ENTRY_TYPE).map((call: unknown[]) => call[1]);
    expect(picks.length).toBeGreaterThan(1);
    expect(picks.at(-1)).toEqual(picks[0]);
  });

  it("resume on a scoped model inside the scope writes only the scope, and the label reads the profile", async () => {
    // Quit on base after a ctrl+p inside the scope: pi restores base from the session file itself,
    // so the restore must not force the fast pin back over it.
    const entries = [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "scoped" } }];
    const t = setup({ entries });
    t.state.model = BASE; // what pi's own restore left: the ctrl+p target, not the pin
    const session = t.capture();
    await t.start("resume");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(session.setScopedModels).toHaveBeenCalledTimes(1);
    expect(t.state.scope.map((entry) => entry.model.id)).toEqual(["fast", "base"]);
    expect(t.label()).toBe("scoped");
    expect(t.pi.appendEntry).not.toHaveBeenCalledWith(PROFILE_ENTRY_TYPE, expect.anything());
  });

  it("resume on a model outside the scope still writes only the scope, and the label reads (custom)", async () => {
    // /model escaped the profile before the quit; pi restores that model, and the restore leaves it.
    const entries = [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "scoped" } }];
    const t = setup({ entries });
    t.state.model = OTHER;
    const session = t.capture();
    await t.start("resume");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(session.setScopedModels).toHaveBeenCalledTimes(1);
    expect(t.label()).toBe("(custom)");
  });

  it("resume at a thinking level off the pin writes neither, and the label follows the drift", async () => {
    // The level was lowered after the apply; pi restores medium, and the pinned high is not forced back.
    const entries = [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "fast" } }];
    const t = setup({ entries });
    t.state.model = FAST;
    t.state.thinking = "medium";
    await t.start("resume");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(t.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(t.label()).toBe("(custom)");
  });

  it("a fork whose branch holds no message is pi's fresh session: the pick is not restored", async () => {
    // Reachable by forking to before the first message: the entry sits on the branch, but pi writes
    // the file only once a conversation exists and itself starts such a branch on the settings default.
    const entries = [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "scoped" } }];
    const t = setup({ entries, messages: [] });
    const session = t.capture();
    await t.start("fork");
    expect(t.pi.setModel).not.toHaveBeenCalled();
    expect(session.setScopedModels).not.toHaveBeenCalled();
    expect(t.label()).toBe("default");
  });

  it("a persisted return to default is not brought back by an earlier pick", async () => {
    const entry = (type: string | null) => ({ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type } });
    const tombstoned = setup({ entries: [entry("fast"), entry(null)] });
    const session = tombstoned.capture();
    await tombstoned.start("resume");
    expect(session.setScopedModels).not.toHaveBeenCalled();
    expect(tombstoned.pi.setModel).not.toHaveBeenCalled();
    expect(tombstoned.label()).toBe("default");
  });
});
