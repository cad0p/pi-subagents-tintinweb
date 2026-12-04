import type { Model } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

// The apply path must call pi's exported resolver with the raw pin, never match on its own.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, resolveCliModel: vi.fn(actual.resolveCliModel) };
});

import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import {
  ApplyQueue,
  CUSTOM_PROFILE,
  configPins,
  DEFAULT_PROFILE,
  type DefaultSettings,
  latestProfileEntry,
  MainProfile,
  type MainProfileHost,
  nextProfile,
  PROFILE_ENTRY_TYPE,
  resolveProfileSpec,
  withinProfile,
} from "../src/profile.js";
import type { AgentConfig, EffectiveThinkingLevel } from "../src/types.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";

function model(provider: string, id: string, reasoning = true): Model<any> {
  return { provider, id, api: "anthropic-messages", reasoning, thinkingLevelMap: { xhigh: "xhigh" } } as unknown as Model<any>;
}

const A = model("p", "a");
const B = model("p", "b");
const C = model("q", "c");
const PLAIN = model("p", "plain", false);
const ALL = [A, B, C, PLAIN];

const registry = fakeModelRegistry(ALL, { authed: ["p", "q"] });

function config(fields: Partial<AgentConfig>): AgentConfig {
  return { name: "x", description: "x", extensions: true, skills: true, ...fields };
}

const entry = (data: unknown, customType = PROFILE_ENTRY_TYPE) => ({ type: "custom", customType, data });

describe("latestProfileEntry", () => {
  it("returns the last well-formed entry, null for the default tombstone, undefined when none", () => {
    expect(latestProfileEntry([])).toBeUndefined();
    expect(latestProfileEntry([entry({ type: "Explore" }), entry({ type: "Plan" })])).toBe("Plan");
    expect(latestProfileEntry([entry({ type: "Explore" }), entry({ type: null })])).toBeNull();
    expect(latestProfileEntry([entry({ type: "Explore" }), entry({ type: 3 }), entry("junk"), entry({ type: "x" }, "other"), { type: "message" }])).toBe("Explore");
  });
});

describe("nextProfile", () => {
  it("cycles from default through the agents and wraps; an unknown name restarts", () => {
    const order = ["default", "Explore", "Plan"];
    expect(nextProfile(order, "default")).toBe("Explore");
    expect(nextProfile(order, "Plan")).toBe("default");
    expect(nextProfile(order, "gone")).toBe("default");
    expect(nextProfile([], "default")).toBeUndefined();
  });
});

describe("resolveProfileSpec", () => {
  it("writes only what the agent pins: false clears, a list resolves, true or omitted is no write", async () => {
    const warn = vi.fn();
    expect(await resolveProfileSpec(config({}), registry, warn)).toEqual({ spec: {} });
    expect(await resolveProfileSpec(config({ scopedModels: true }), registry, warn)).toEqual({ spec: {} });
    expect(await resolveProfileSpec(config({ scopedModels: false }), registry, warn)).toEqual({ spec: { scope: [] } });
    const listed = await resolveProfileSpec(config({ model: "p/a", thinking: "high", scopedModels: ["p/a", "p/b:low"] }), registry, warn);
    expect("spec" in listed && listed.spec.model?.model).toBe(A);
    expect("spec" in listed && listed.spec.thinking).toBe("high");
    expect("spec" in listed && listed.spec.scope?.map((s) => [s.model.id, s.thinkingLevel])).toEqual([["a", undefined], ["b", "low"]]);
  });

  it("applies an unknown id under a known provider as pi's custom id, with pi's warning", async () => {
    const warn = vi.fn();
    const resolved = await resolveProfileSpec(config({ model: "p/nope" }), registry, warn);
    if (!("spec" in resolved)) throw new Error(resolved.refusal);
    expect(resolved.spec.model?.model.id).toBe("nope");
    expect(resolved.spec.model?.pin).toBe("p/nope");
    expect(warn).toHaveBeenCalledWith('Model "nope" not found for provider "p". Using custom model id.');
  });

  it("refuses an unknown provider with pi's not-found text", async () => {
    expect(await resolveProfileSpec(config({ model: "nope/x" }), registry, () => {})).toEqual({
      refusal: 'Model "nope/x" not found. Use --list-models to see available models.',
    });
  });

  it("applies a fuzzy pin and sets configPins to the model pi resolved", async () => {
    // #277's acceptance: the same resolver on the apply and on the label.
    const resolved = await resolveProfileSpec(config({ model: "pla" }), registry, () => {});
    if (!("spec" in resolved)) throw new Error(resolved.refusal);
    expect(resolved.spec.model?.model).toBe(PLAIN);
    expect(configPins(config({ model: "pla" }), registry).model).toBe(PLAIN);
  });

  it("takes a suffix pin's level on both the apply and the label", async () => {
    const resolved = await resolveProfileSpec(config({ model: "p/a:high" }), registry, () => {});
    if (!("spec" in resolved)) throw new Error(resolved.refusal);
    expect(resolved.spec.thinking).toBe("high");
    expect(configPins(config({ model: "p/a:high" }), registry).thinking).toBe("high");
  });

  it("asks pi's resolver once with the raw pin on the apply path", async () => {
    const spy = vi.mocked(resolveCliModel);
    spy.mockClear();
    await resolveProfileSpec(config({ model: "p/a", thinking: "high" }), registry, () => {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ cliModel: "p/a", cliThinking: "high", modelRuntime: registry.runtime });
  });
});

describe("withinProfile", () => {
  const scope: ScopedModel[] = [{ model: A }, { model: B, thinkingLevel: "low" }];

  it("keeps the pinned model at the pinned level, clamped as pi clamps", () => {
    expect(withinProfile({ model: A, thinking: "high" }, { model: A, thinking: "high", scope: [] })).toBe(true);
    expect(withinProfile({ model: PLAIN, thinking: "high" }, { model: PLAIN, thinking: "off", scope: [] })).toBe(true);
    expect(withinProfile({ model: A, thinking: "high" }, { model: A, thinking: "low", scope: [] })).toBe(false);
    expect(withinProfile({ model: A }, { model: C, thinking: "high", scope: [] })).toBe(false);
  });

  it("keeps any scope entry, at its suffix level when it has one, when the profile owns the scope", () => {
    expect(withinProfile({ model: C, scope: true }, { model: A, thinking: "minimal", scope })).toBe(true);
    expect(withinProfile({ model: C, scope: true }, { model: B, thinking: "low", scope })).toBe(true);
    expect(withinProfile({ model: C, scope: true }, { model: B, thinking: "high", scope })).toBe(false);
  });

  it("ignores a live scope the profile does not own: ctrl+p onto it leaves the profile", () => {
    // default (scope A, B) -> /agent escalation (pins C, no scope) -> ctrl+p onto A.
    const escalation = configPins(config({ model: "q/c", thinking: "high" }), registry);
    expect(escalation.scope).toBe(false);
    expect(withinProfile(escalation, { model: C, thinking: "high", scope })).toBe(true);
    expect(withinProfile(escalation, { model: A, thinking: "high", scope })).toBe(false);
    expect(configPins(config({ scopedModels: false }), registry).scope).toBe(true);
    expect(configPins(config({ scopedModels: ["p/a"] }), registry).scope).toBe(true);
    expect(configPins(config({ scopedModels: true }), registry).scope).toBe(false);
  });

  it("does not constrain what the profile does not pin; a pinned model that no longer resolves matches nothing", () => {
    expect(withinProfile({}, { model: C, thinking: "high", scope: [] })).toBe(true);
    expect(withinProfile({ model: null }, { model: C, thinking: "high", scope: [] })).toBe(false);
  });
});

/** A main session double: writes are logged in order, getters read live state. */
function host(overrides: Partial<MainProfileHost> = {}) {
  const writes: string[] = [];
  const state = { model: C as Model<any> | undefined, thinking: "medium" as EffectiveThinkingLevel, scope: [] as ScopedModel[], mode: "tui", settings: { defaultProvider: "q", defaultModel: "c" } as DefaultSettings };
  const session = { setScopedModels: (scope: ScopedModel[]) => { writes.push(`scope:${scope.map((s) => s.model.id).join(",")}`); state.scope = scope; } };
  let currentSession: typeof session | undefined = session;
  const configs: Record<string, AgentConfig> = {
    Explore: config({ model: "p/a", thinking: "high", scopedModels: ["p/a", "p/b"] }),
    Plain: config({ thinking: "low" }),
    Suffix: config({ model: "p/a:high" }),
    Fuzzy: config({ model: "pla" }),
    Ghost: config({ model: "nope/x" }),
  };
  const h: MainProfileHost = {
    mode: () => state.mode,
    registry: () => registry,
    model: () => state.model,
    thinking: () => state.thinking,
    scope: () => state.scope,
    session: () => currentSession,
    config: (type) => configs[type],
    setModel: vi.fn(async (m: Model<any>) => { writes.push(`model:${m.id}`); state.model = m; return true; }),
    setThinkingLevel: (level) => { writes.push(`thinking:${level}`); state.thinking = level; },
    appendEntry: (customType, data) => { writes.push(`entry:${customType}:${JSON.stringify(data)}`); },
    settings: () => state.settings,
    ...overrides,
  };
  return { h, writes, state, session, setSession: (s: typeof session | undefined) => { currentSession = s; } };
}

describe("ApplyQueue", () => {
  it("a step that rejects does not hold the queue: the next step still runs, after it settles", async () => {
    const queue = new ApplyQueue();
    const events: string[] = [];
    // The delay is the point: without the swallowed rejection advancing the tail, the second step
    // either runs before the first settles (no catch line at all) or never runs (tail kept rejecting).
    const first = queue.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push("first");
      throw new Error("boom");
    });
    const second = queue.run(async () => {
      events.push("second");
    });
    await expect(first).rejects.toThrow("boom");
    await second;
    expect(events).toEqual(["first", "second"]);
  });
});

describe("MainProfile", () => {
  it("applies model, thinking, scope, then the entry, and labels the profile", async () => {
    const { h, writes } = host();
    const profile = new MainProfile(h);
    expect(profile.label()).toBe(DEFAULT_PROFILE);
    expect(await profile.apply("Explore")).toEqual({ ok: true, warnings: [] });
    expect(writes).toEqual(["model:a", "thinking:high", "scope:a,b", `entry:${PROFILE_ENTRY_TYPE}:{"type":"Explore"}`]);
    expect(profile.label()).toBe("Explore");
  });

  it("degrades to (custom) outside what the profile allows and recovers inside it", async () => {
    const { h, state } = host();
    const profile = new MainProfile(h);
    await profile.apply("Explore");
    state.model = B; // ctrl+p inside the scope
    expect(profile.label()).toBe("Explore");
    state.model = C; // /model outside the scope
    expect(profile.label()).toBe(CUSTOM_PROFILE);
    state.model = A;
    state.thinking = "low"; // off the pinned level, but A's scope entry has no suffix: any level
    expect(profile.label()).toBe("Explore");
    state.scope = [];
    expect(profile.label()).toBe(CUSTOM_PROFILE);
  });

  it("default applies pi's settings as they are now: no level pinned, enabledModels as the scope, the null tombstone", async () => {
    const { h, writes, state } = host();
    const profile = new MainProfile(h);
    await profile.apply("Explore");
    writes.length = 0;
    await profile.apply(DEFAULT_PROFILE);
    // No enabledModels: the scope clears. No thinking write: pi's setModel picks the level.
    expect(writes).toEqual(["model:c", "scope:", `entry:${PROFILE_ENTRY_TYPE}:{"type":null}`]);
    expect(state.model).toBe(C);
    expect(profile.label()).toBe(DEFAULT_PROFILE);
    // An in-session settings change is read at the next apply, not a snapshot of the start.
    state.settings = { defaultProvider: "p", defaultModel: "b", enabledModels: ["p/a", "p/b"] };
    expect(profile.label()).toBe(CUSTOM_PROFILE);
    writes.length = 0;
    await profile.apply(DEFAULT_PROFILE);
    expect(writes).toEqual(["model:b", "scope:a,b", `entry:${PROFILE_ENTRY_TYPE}:{"type":null}`]);
    expect(profile.label()).toBe(DEFAULT_PROFILE);
  });

  it("default refuses whole when settings name no default model, or it does not resolve", async () => {
    const { h, writes, state } = host();
    const profile = new MainProfile(h);
    await profile.apply("Plain");
    writes.length = 0;
    state.settings = {};
    expect(await profile.apply(DEFAULT_PROFILE)).toMatchObject({ ok: false, reason: "settings name no defaultProvider/defaultModel; nothing applied" });
    state.settings = { defaultProvider: "p", defaultModel: "nope", enabledModels: ["p/a"] };
    expect(await profile.apply(DEFAULT_PROFILE)).toMatchObject({ ok: false, reason: "default model p/nope is not in the model registry; nothing applied" });
    expect(writes).toEqual([]);
    expect(profile.name).toBe("Plain");
  });

  it("refuses the whole apply when setModel reports no auth: pi's text, the raw pin, nothing written", async () => {
    const { h, writes } = host({ setModel: vi.fn(async () => false) });
    const profile = new MainProfile(h);
    const outcome = await profile.apply("Explore");
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'No API key found for p (model "p/a"). Use /login to log into a provider via OAuth or API key. Nothing applied.',
    });
    expect(writes).toEqual([]);
    expect(profile.name).toBe(DEFAULT_PROFILE);
  });

  it("names the raw fuzzy pin in a no-auth refusal, not the model pi resolved", async () => {
    const { h, writes } = host({ registry: () => fakeModelRegistry(ALL, { authed: [] }) });
    const profile = new MainProfile(h);
    expect(await profile.apply("Fuzzy")).toMatchObject({
      ok: false,
      reason: 'No API key found for p (model "pla"). Use /login to log into a provider via OAuth or API key. Nothing applied.',
    });
    expect(writes).toEqual([]);
  });

  it("refuses before any write when the registry reports no configured auth", async () => {
    const { h, writes } = host({ registry: () => ({ ...registry, hasConfiguredAuth: () => false }) });
    const profile = new MainProfile(h);
    expect(await profile.apply("Explore")).toMatchObject({ ok: false });
    expect(h.setModel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("refuses a scope-pinning profile outside the TUI, and applies one that pins no scope", async () => {
    const { h, writes, state } = host();
    state.mode = "rpc";
    const profile = new MainProfile(h);
    expect(await profile.apply("Explore")).toMatchObject({ ok: false, reason: "scoped_models needs the TUI; nothing applied" });
    expect(writes).toEqual([]);
    expect(await profile.apply("Plain")).toMatchObject({ ok: true });
    expect(writes).toEqual(["thinking:low", `entry:${PROFILE_ENTRY_TYPE}:{"type":"Plain"}`]);
  });

  it("refuses when the session cannot take a scope write, and an unresolvable model", async () => {
    const { h, writes, setSession } = host();
    const profile = new MainProfile(h);
    setSession(undefined);
    expect(await profile.apply("Explore")).toMatchObject({ ok: false, reason: "scoped_models cannot be written in this pi version; nothing applied" });
    expect(await profile.apply("Ghost")).toMatchObject({
      ok: false,
      reason: 'Model "nope/x" not found. Use --list-models to see available models. Nothing applied.',
    });
    expect(writes).toEqual([]);
  });

  it("stops when the session is replaced while the model switches", async () => {
    const t = host();
    const replacement = { setScopedModels: vi.fn() };
    t.h.setModel = vi.fn(async () => { t.setSession(replacement); return true; });
    const profile = new MainProfile(t.h);
    expect(await profile.apply("Explore")).toMatchObject({ ok: false });
    expect(replacement.setScopedModels).not.toHaveBeenCalled();
    expect(t.writes).toEqual([]);
  });

  it("a restore writes no entry and parks the scope until the capture fires", async () => {
    const t = host();
    t.setSession(undefined);
    // pi already restored the pinned model and level from the session file: the restore writes neither.
    t.state.model = A;
    t.state.thinking = "high";
    const profile = new MainProfile(t.h);
    expect(await profile.apply("Explore", { restore: true })).toMatchObject({ ok: true });
    expect(t.writes).toEqual([]);
    t.setSession(t.session);
    expect(profile.flushPendingScope()).toBe(true);
    expect(t.writes).toEqual(["scope:a,b"]);
    expect(profile.label()).toBe("Explore");
  });

  it("a restore never writes the model or level, however far the state drifted from the pins", async () => {
    // The session is on C at medium: the user's own ctrl+p or /model after the apply, a CLI --model,
    // or pi's fallback — all of them outrank the pin, so the scope is the restore's only write.
    const t = host();
    const profile = new MainProfile(t.h);
    expect(await profile.apply("Explore", { restore: true })).toMatchObject({ ok: true });
    expect(t.writes).toEqual(["scope:a,b"]);
    expect(t.h.setModel).not.toHaveBeenCalled();
    expect(profile.label()).toBe(CUSTOM_PROFILE);
  });

  it("reads pi's settings for the label only while default is active", async () => {
    const settings = vi.fn(() => ({ defaultProvider: "q", defaultModel: "c" }));
    const { h } = host({ settings });
    const profile = new MainProfile(h);
    profile.label();
    expect(settings).toHaveBeenCalledTimes(1);
    await profile.apply("Plain");
    settings.mockClear();
    profile.label();
    expect(settings).not.toHaveBeenCalled();
  });

  it("reset returns a fresh session to default", async () => {
    const { h } = host();
    const profile = new MainProfile(h);
    await profile.apply("Plain");
    profile.reset();
    expect(profile.name).toBe(DEFAULT_PROFILE);
  });
});
