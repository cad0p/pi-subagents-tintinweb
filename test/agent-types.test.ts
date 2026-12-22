import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_TOOL_NAMES,
  getAgentConfig,
  getAllTypes,
  getAvailableTypes,
  getConfig,
  getDefaultAgentNames,
  getMemoryToolNames,
  getReadOnlyMemoryToolNames,
  getSelectableTypes,
  getToolNamesForType,
  getUserAgentNames,
  isDefaultsDisabled,
  isFallbackResolvable,
  isFallbackResolvableIn,
  isValidType,
  NO_FALLBACK,
  registerAgents,
  resolveEnabledType,
  resolveEnabledTypeIn,
  resolveSpawnType,
  resolveSpawnTypeIn,
  resolveType,
  setDefaultsDisabled,
  setFallbackSubagent,
} from "../src/agent-types.js";
import { DEFAULT_AGENTS } from "../src/shared/default-agents.js";
import type { AgentConfig } from "../src/types.js";

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "test-agent",
    description: "Test agent",
    builtinToolNames: ["read", "grep"],
    extensions: false,
    skills: false,
    systemPrompt: "You are a test agent.",
    promptMode: "replace",
    ...overrides,
  };
}

describe("agent type registry", () => {
  beforeEach(() => {
    registerAgents(new Map());
  });

  describe("default agents", () => {
    it("recognizes all default agent types", () => {
      expect(isValidType("general-purpose")).toBe(true);
      expect(isValidType("Explore")).toBe(true);
      expect(isValidType("Plan")).toBe(true);
    });

    it("does not include removed agents", () => {
      expect(isValidType("statusline-setup")).toBe(false);
      expect(isValidType("claude-code-guide")).toBe(false);
    });

    it("rejects unknown types", () => {
      expect(isValidType("nonexistent")).toBe(false);
      expect(isValidType("")).toBe(false);
    });

    it("case-insensitive lookup works for isValidType", () => {
      expect(isValidType("explore")).toBe(true);
      expect(isValidType("EXPLORE")).toBe(true);
      expect(isValidType("General-Purpose")).toBe(true);
      expect(isValidType("plan")).toBe(true);
    });

    it("case-insensitive lookup works for getAgentConfig", () => {
      const config = getAgentConfig("explore");
      expect(config?.name).toBe("Explore");
      expect(config?.model).toBeUndefined();
    });

    it("resolveType returns canonical key or undefined", () => {
      expect(resolveType("Explore")).toBe("Explore");
      expect(resolveType("explore")).toBe("Explore");
      expect(resolveType("GENERAL-PURPOSE")).toBe("general-purpose");
      expect(resolveType("nonexistent")).toBeUndefined();
    });

    it("returns correct config for default types", () => {
      const config = getConfig("general-purpose");
      expect(config.displayName).toBe("Agent");
      expect(config.builtinToolNames).toEqual(BUILTIN_TOOL_NAMES);
      expect(config.extensions).toBe(true);
      expect(config.skills).toBe(true);
    });

    it("Explore has read-only tools", () => {
      const config = getConfig("Explore");
      expect(config.builtinToolNames).toEqual(["read", "bash", "grep", "find", "ls"]);
      expect(config.builtinToolNames).not.toContain("edit");
      expect(config.builtinToolNames).not.toContain("write");
    });

    it("Explore pins no model (settings default)", () => {
      // Q1: an unpinned Explore follows #271's settings-default chain, so it exists for
      // every user, not only one with an Anthropic key. The /agents label carries the
      // user-facing assertion ("settings default").
      const cfg = getAgentConfig("Explore");
      expect(cfg?.model).toBeUndefined();
    });

    it("default agents are marked isDefault", () => {
      const cfg = getAgentConfig("general-purpose");
      expect(cfg?.isDefault).toBe(true);
    });

    // Regression guard for #37 — default agents must not bake in callsite-strategy fields.
    // An explicit `false` here would silently win over the caller's `true` via `??` in
    // resolveAgentInvocationConfig, breaking documented Agent tool params.
    it("default agents do not lock strategy fields (model, thinking, isolation)", () => {
      for (const name of ["general-purpose", "Explore", "Plan"]) {
        const cfg = getAgentConfig(name);
        expect(cfg?.model, `${name}.model`).toBeUndefined();
        expect(cfg?.thinking, `${name}.thinking`).toBeUndefined();
        expect(cfg?.isolation, `${name}.isolation`).toBeUndefined();
      }
    });

    it("getDefaultAgentNames returns default agent names", () => {
      const names = getDefaultAgentNames();
      expect(names).toContain("general-purpose");
      expect(names).toContain("Explore");
      expect(names).toContain("Plan");
    });

    // #366: the fork is a reserved type, not a file, and it is registered last so no
    // user agent and no disableDefaults can shadow it.
    it("registers the reserved fork type, last", () => {
      const cfg = getAgentConfig("fork");
      expect(cfg?.displayName).toBe("Fork");
      expect(cfg?.isDefault).toBe(true);
      expect(getAvailableTypes().at(-1)).toBe("fork");
      // Present with the defaults on, and resolvable case-insensitively like any type.
      expect(isValidType("Fork")).toBe(true);
      expect(resolveType("FORK")).toBe("fork");
    });

    it("BUILTIN_TOOL_NAMES includes all built-in tools", () => {
      expect(BUILTIN_TOOL_NAMES).toContain("read");
      expect(BUILTIN_TOOL_NAMES).toContain("bash");
      expect(BUILTIN_TOOL_NAMES).toContain("edit");
      expect(BUILTIN_TOOL_NAMES).toContain("write");
      expect(BUILTIN_TOOL_NAMES).toContain("grep");
      expect(BUILTIN_TOOL_NAMES).toContain("find");
      expect(BUILTIN_TOOL_NAMES).toContain("ls");
      expect(BUILTIN_TOOL_NAMES.length).toBeGreaterThanOrEqual(7);
    });
  });

  describe("disable defaults", () => {
    // Module-level flag — always reset so later describes see the default roster.
    afterEach(() => {
      setDefaultsDisabled(false);
      registerAgents(new Map());
    });

    it("defaults to enabled", () => {
      expect(isDefaultsDisabled()).toBe(false);
    });

    it("registerAgents skips DEFAULT_AGENTS when disabled", () => {
      setDefaultsDisabled(true);
      registerAgents(new Map());

      // "fork" stays: it is reserved for a fork of the caller, not a default agent (#366).
      expect(getAvailableTypes()).toEqual(["fork"]);
      expect(isValidType("general-purpose")).toBe(false);
      expect(isValidType("Explore")).toBe(false);
      expect(isValidType("Plan")).toBe(false);
      expect(isValidType("fork")).toBe(true);
    });

    it("user agents are unaffected when defaults are disabled", () => {
      setDefaultsDisabled(true);
      registerAgents(new Map([["auditor", makeAgentConfig({ name: "auditor" })]]));

      expect(getAvailableTypes()).toEqual(["auditor", "fork"]);
      expect(isValidType("auditor")).toBe(true);
      expect(getDefaultAgentNames()).toEqual(["fork"]);
    });

    it("re-enabling restores defaults on next registerAgents", () => {
      setDefaultsDisabled(true);
      registerAgents(new Map());
      expect(isValidType("general-purpose")).toBe(false);

      setDefaultsDisabled(false);
      registerAgents(new Map());
      expect(isValidType("general-purpose")).toBe(true);
      expect(isValidType("Explore")).toBe(true);
      expect(isValidType("Plan")).toBe(true);
    });

    // #366: the fork is a spawn type, not a profile or a fallback — the /agents list has no file
    // to manage for it, and the main-session profile menu cannot run the main session as one.
    it("the reserved fork is neither listable nor selectable, but it is enabled", () => {
      expect(getAllTypes()).not.toContain("fork");
      expect(getSelectableTypes()).not.toContain("fork");
      expect(getAvailableTypes()).toContain("fork");
      // Every other type is offered in both.
      for (const name of ["general-purpose", "Explore", "Plan"]) {
        expect(getAllTypes()).toContain(name);
        expect(getSelectableTypes()).toContain(name);
      }
      // Present while disabled defaults are off, and still not a profile.
      setDefaultsDisabled(true);
      try {
        registerAgents(new Map());
        expect(getSelectableTypes()).toEqual([]);
        expect(getAllTypes()).toEqual([]);
        expect(getAvailableTypes()).toEqual(["fork"]);
      } finally {
        setDefaultsDisabled(false);
        registerAgents(new Map());
      }
    });

    it("resolveEnabledType refuses the fork: it is not a /agent <type> profile", () => {
      expect(resolveEnabledType("fork")).toBeUndefined();
      expect(resolveEnabledType("Fork")).toBeUndefined();
      // The registry itself still resolves the key: dispatch spawns it.
      expect(resolveType("fork")).toBe("fork");
      expect(resolveEnabledType("Explore")).toBe("Explore");
    });

    it("getConfig falls back to the hardcoded config when defaults are disabled and no user agents exist", () => {
      setDefaultsDisabled(true);
      registerAgents(new Map());

      const config = getConfig("general-purpose");
      expect(config.displayName).toBe("Agent");
      expect(config.builtinToolNames).toEqual(BUILTIN_TOOL_NAMES);
      expect(config.promptMode).toBe("append");
    });
  });

  describe("user agents", () => {
    it("registers and retrieves user agents", () => {
      const agents = new Map([["auditor", makeAgentConfig({ name: "auditor", description: "Auditor" })]]);
      registerAgents(agents);

      expect(isValidType("auditor")).toBe(true);
      expect(getAgentConfig("auditor")?.description).toBe("Auditor");
    });

    it("includes user agents in available types", () => {
      const agents = new Map([["auditor", makeAgentConfig({ name: "auditor" })]]);
      registerAgents(agents);

      const types = getAvailableTypes();
      expect(types).toContain("general-purpose");
      expect(types).toContain("Explore");
      expect(types).toContain("auditor");
    });

    it("lists user agent names separately", () => {
      const agents = new Map([
        ["auditor", makeAgentConfig({ name: "auditor" })],
        ["reviewer", makeAgentConfig({ name: "reviewer" })],
      ]);
      registerAgents(agents);

      const names = getUserAgentNames();
      expect(names).toEqual(["auditor", "reviewer"]);
      expect(names).not.toContain("general-purpose");
    });

    it("getConfig returns config for user agents", () => {
      const agents = new Map([["auditor", makeAgentConfig({
        name: "auditor",
        description: "Security auditor",
        builtinToolNames: ["read", "grep"],
        extensions: false,
        skills: true,
      })]]);
      registerAgents(agents);

      const config = getConfig("auditor");
      expect(config.displayName).toBe("auditor");
      expect(config.description).toBe("Security auditor");
      expect(config.builtinToolNames).toEqual(["read", "grep"]);
      expect(config.extensions).toBe(false);
      expect(config.skills).toBe(true);
    });

    it("getConfig returns extension allowlist for user agents", () => {
      const agents = new Map([["partial", makeAgentConfig({
        name: "partial",
        extensions: ["web-search"],
        skills: ["planning"],
      })]]);
      registerAgents(agents);

      const config = getConfig("partial");
      expect(config.extensions).toEqual(["web-search"]);
      expect(config.skills).toEqual(["planning"]);
    });

    it("getToolNamesForType works for user agents", () => {
      const agents = new Map([["auditor", makeAgentConfig({
        name: "auditor",
        builtinToolNames: ["read", "grep", "find"],
      })]]);
      registerAgents(agents);

      const names = getToolNamesForType("auditor");
      expect(names).toEqual(["read", "grep", "find"]);
    });

    it("getToolNamesForType honors an explicit empty builtinToolNames as zero built-ins", () => {
      // `tools: none` and `tools:` with only `ext:` entries both produce `[]`.
      const agents = new Map([["ext-only", makeAgentConfig({
        name: "ext-only",
        builtinToolNames: [],
      })]]);
      registerAgents(agents);

      expect(getToolNamesForType("ext-only")).toEqual([]);
    });

    it("getConfig falls back to general-purpose for unknown types", () => {
      const config = getConfig("nonexistent");
      expect(config.displayName).toBe("Agent");
      expect(config.description).toBe(DEFAULT_AGENTS.get("general-purpose")?.description);
    });

    it("clearing user agents works (defaults remain)", () => {
      const agents = new Map([["auditor", makeAgentConfig({ name: "auditor" })]]);
      registerAgents(agents);
      expect(isValidType("auditor")).toBe(true);

      registerAgents(new Map());
      expect(isValidType("auditor")).toBe(false);
      expect(isValidType("general-purpose")).toBe(true);
    });

    it("user agent overrides default with same name", () => {
      const agents = new Map([["Explore", makeAgentConfig({
        name: "Explore",
        description: "Custom Explore",
        builtinToolNames: BUILTIN_TOOL_NAMES,
      })]]);
      registerAgents(agents);

      const config = getConfig("Explore");
      expect(config.description).toBe("Custom Explore");
      expect(config.builtinToolNames).toEqual(BUILTIN_TOOL_NAMES);
    });

    it("disabled agent is excluded from available types", () => {
      const agents = new Map([["Plan", makeAgentConfig({
        name: "Plan",
        enabled: false,
      })]]);
      registerAgents(agents);

      expect(isValidType("Plan")).toBe(false);
      expect(getAvailableTypes()).not.toContain("Plan");
    });

    it("general-purpose can be disabled but fallback still works", () => {
      const agents = new Map([["general-purpose", makeAgentConfig({
        name: "general-purpose",
        enabled: false,
      })]]);
      registerAgents(agents);

      expect(isValidType("general-purpose")).toBe(false);
      // getConfig fallback should still return something reasonable
      const config = getConfig("general-purpose");
      expect(config.displayName).toBe("Agent");
    });
  });

  describe("getMemoryToolNames", () => {
    it("returns read, write, edit when none exist", () => {
      const names = getMemoryToolNames(new Set());
      expect(names).toContain("read");
      expect(names).toContain("write");
      expect(names).toContain("edit");
      expect(names).toHaveLength(3);
    });

    it("skips tools that already exist", () => {
      const names = getMemoryToolNames(new Set(["read", "edit"]));
      expect(names).toEqual(["write"]);
    });

    it("returns empty when all memory tools already exist", () => {
      const names = getMemoryToolNames(new Set(["read", "write", "edit"]));
      expect(names).toHaveLength(0);
    });
  });

  describe("getReadOnlyMemoryToolNames", () => {
    it("returns only read when missing", () => {
      const names = getReadOnlyMemoryToolNames(new Set());
      expect(names).toEqual(["read"]);
    });

    it("returns empty when read already exists", () => {
      const names = getReadOnlyMemoryToolNames(new Set(["read"]));
      expect(names).toHaveLength(0);
    });
  });

  describe("BUILTIN_TOOL_NAMES", () => {
    // BUILTIN_TOOL_NAMES is derived dynamically from pi's tool factories
    // (createCodingTools + createReadOnlyTools). This guards against pi-mono
    // dropping/renaming a built-in: the set must still contain at least these
    // 7. It's a superset check ("at least") — pi adding a new built-in is fine
    // and won't fail this test.
    const EXPECTED = ["read", "bash", "edit", "write", "grep", "find", "ls"];

    it("contains at least the 7 known built-ins", () => {
      for (const name of EXPECTED) {
        expect(BUILTIN_TOOL_NAMES).toContain(name);
      }
    });

    it("has no duplicate entries", () => {
      expect(new Set(BUILTIN_TOOL_NAMES).size).toBe(BUILTIN_TOOL_NAMES.length);
    });
  });
});

describe("resolveSpawnType — fail-closed dispatch (#183)", () => {
  afterEach(() => {
    setFallbackSubagent(undefined);
    setDefaultsDisabled(false);
    registerAgents(new Map());
  });

  const roster = () => new Map([
    ["scout", makeAgentConfig({ name: "scout" })],
    ["retired", makeAgentConfig({ name: "retired", enabled: false })],
    ["router", makeAgentConfig({ name: "router" })],
  ]);

  describe("a disabled general-purpose is never the implicit fallback (#142)", () => {
    const registry = () => new Map([
      ["general-purpose", makeAgentConfig({ name: "general-purpose", enabled: false })],
      ["scout", makeAgentConfig({ name: "scout" })],
      ["retired", makeAgentConfig({ name: "retired", enabled: false })],
    ]);

    it.each([
      ["an unknown type", "typoo"],
      ["a disabled type", "retired"],
      ["an omitted type", undefined],
      ["an explicit general-purpose", "general-purpose"],
      ["an explicit GENERAL-PURPOSE", "GENERAL-PURPOSE"],
    ])("refuses %s, naming general-purpose and the enabled types", (_label, requested) => {
      const result = resolveSpawnTypeIn(registry(), requested);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain("general-purpose is disabled");
      expect(result.message).toContain("Enabled agent types you can use instead: scout.");
    });

    it("still resolves an enabled type, and an unregistered general-purpose still falls back", () => {
      expect(resolveSpawnTypeIn(registry(), "scout")).toEqual({ ok: true, type: "scout" });
      const noGp = new Map([["scout", makeAgentConfig({ name: "scout" })]]);
      expect(resolveSpawnTypeIn(noGp, "typoo")).toEqual({ ok: true, type: "general-purpose", fellBackFrom: "typoo" });
    });

    it("refuses a case-ambiguous general-purpose, as a configured fallback naming it is refused", () => {
      // Two files differ only by case (disableDefaultAgents plus General-Purpose.md
      // and GENERAL-PURPOSE.md): resolveUnambiguousKeyIn returns undefined for both
      // "absent" and "ambiguous", and only the absent case may fall back to the
      // built-in tier. The configured path already refuses this registry.
      const ambiguous = new Map([
        ["General-Purpose", makeAgentConfig({ name: "General-Purpose", enabled: false })],
        ["GENERAL-PURPOSE", makeAgentConfig({ name: "GENERAL-PURPOSE", enabled: false })],
        ["scout", makeAgentConfig({ name: "scout" })],
      ]);
      const result = resolveSpawnTypeIn(ambiguous, "typoo");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain("general-purpose is ambiguous");
      expect(result.message).toContain("Enabled agent types you can use instead: scout.");
      expect(resolveSpawnTypeIn(ambiguous, "general-purpose").ok).toBe(false);
      // Ambiguous is not the same as unusable: one enabled variant beside a
      // disabled one picks no key either, so dispatch must not guess that one.
      const oneEnabled = new Map([
        ["General-Purpose", makeAgentConfig({ name: "General-Purpose" })],
        ["GENERAL-PURPOSE", makeAgentConfig({ name: "GENERAL-PURPOSE", enabled: false })],
      ]);
      expect(resolveSpawnTypeIn(oneEnabled, "typoo").ok).toBe(false);
    });

    it("lets a configured enabled fallback take over", () => {
      setFallbackSubagent("scout");
      expect(resolveSpawnTypeIn(registry(), "typoo")).toEqual({ ok: true, type: "scout", fellBackFrom: "typoo" });
    });
  });

  it("resolves an enabled type case-insensitively", () => {
    registerAgents(roster());
    expect(resolveSpawnType("SCOUT")).toEqual({ ok: true, type: "scout" });
  });

  it("falls back to general-purpose when unset, reporting what was asked for", () => {
    registerAgents(roster());
    expect(resolveSpawnType("typoo")).toEqual({
      ok: true, type: "general-purpose", fellBackFrom: "typoo",
    });
  });

  it("rejects unknown types under `none` and names what is available", () => {
    registerAgents(roster());
    setFallbackSubagent(NO_FALLBACK);
    const r = resolveSpawnType("typoo");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected rejection");
    expect(r.message).toContain('Unknown or disabled agent type: "typoo"');
    expect(r.message).toContain("scout");
    expect(r.message).not.toContain("retired"); // disabled agents aren't offered
  });

  it("treats a disabled type as unresolvable, not as a valid name", () => {
    // Regression: the old path used resolveType(), which ignores `enabled`, so a
    // disabled agent dispatched with its own prompt and general-purpose's tools.
    registerAgents(roster());
    expect(resolveSpawnType("retired")).toEqual({
      ok: true, type: "general-purpose", fellBackFrom: "retired",
    });
    setFallbackSubagent(NO_FALLBACK);
    expect(resolveSpawnType("retired").ok).toBe(false);
  });

  it("refuses to guess between two types differing only by case", () => {
    registerAgents(new Map([
      ["Scout", makeAgentConfig({ name: "Scout" })],
      ["scout", makeAgentConfig({ name: "scout" })],
    ]));
    // An exact match is still unambiguous...
    expect(resolveSpawnType("scout")).toEqual({ ok: true, type: "scout" });
    // ...but a differently-cased spelling matches both, so it must not pick one.
    expect(resolveSpawnType("SCOUT")).toEqual({
      ok: true, type: "general-purpose", fellBackFrom: "SCOUT",
    });
  });

  it("routes unresolvable types to a named fallback agent", () => {
    registerAgents(roster());
    setFallbackSubagent("router");
    expect(resolveSpawnType("typoo")).toEqual({
      ok: true, type: "router", fellBackFrom: "typoo",
    });
  });

  it("fails loudly when the configured fallback is itself unusable", () => {
    // Explicit configuration that cannot work is a misconfiguration, not a
    // second chance to guess — never a silent drop to general-purpose.
    registerAgents(roster());
    setFallbackSubagent("retired");
    const r = resolveSpawnType("typoo");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected rejection");
    expect(r.message).toContain("fallbackSubagent");
  });

  // #366: the fork is the caller itself. Falling back to it would start a copy of the caller
  // instead of the agent it asked for, so it is never a stand-in for another type.
  it("refuses a configured fallbackSubagent of fork, so an unknown type is refused, not forked", () => {
    registerAgents(roster());
    setFallbackSubagent("fork");
    expect(isFallbackResolvable("fork")).toBe(false);

    const r = resolveSpawnType("typoo");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected rejection");
    expect(r.message).toContain('Unknown or disabled agent type: "typoo"');

    // A caller that asks for the fork still gets it: the refusal is about the fallback, not the type.
    expect(resolveSpawnType("fork")).toEqual({ ok: true, type: "fork" });
    // The pure resolver answers the same way for a registry that carries it.
    expect(isFallbackResolvableIn(new Map([...roster(), ["fork", { ...makeAgentConfig({ name: "fork" }), isDefault: true }]]), "fork")).toBe(false);
  });

  it("treats an unregistered explicit general-purpose like the unset default", () => {
    // The settings row shows "general-purpose" for an unset fallback and cycles
    // back to it, which materializes the value. With the default agents disabled
    // that name is unregistered, and it must behave exactly like unset — otherwise
    // the row's own default would brick every unresolvable dispatch.
    setDefaultsDisabled(true);
    try {
      registerAgents(roster());
      setFallbackSubagent("general-purpose");
      expect(resolveSpawnType("typoo")).toEqual({
        ok: true, type: "general-purpose", fellBackFrom: "typoo",
      });
    } finally {
      setDefaultsDisabled(false);
      registerAgents(new Map());
    }
  });

  it("keeps a registered-but-disabled general-purpose an error", () => {
    // Someone wrote that on purpose. Quietly running the all-tools tier is exactly
    // what fallbackSubagent exists to prevent.
    registerAgents(
      new Map([["general-purpose", makeAgentConfig({ name: "general-purpose", enabled: false })]]),
    );
    setFallbackSubagent("general-purpose");
    expect(resolveSpawnType("typoo").ok).toBe(false);
  });

  it("isFallbackResolvable agrees with what dispatch does with the configured value", () => {
    // The settings row's verdict must be the resolver's, not a re-derivation: a
    // disabled agent still claims its name, which an enabled-only list cannot see.
    const registry = roster();
    for (const value of ["scout", "SCOUT", "  scout  ", "retired", "typoo", "", "general-purpose"]) {
      setFallbackSubagent(value);
      expect(isFallbackResolvableIn(registry, value)).toBe(resolveSpawnTypeIn(registry, "typoo").ok);
    }
    setFallbackSubagent(undefined);
  });

  it("counts a disabled case-variant as claiming the name", () => {
    // resolveUnambiguousKeyIn considers ALL keys, so an enabled "Explore" beside a
    // disabled "explore" makes "EXPLORE" ambiguous — not a unique match.
    const registry = new Map([
      ["Explore", makeAgentConfig({ name: "Explore" })],
      ["explore", makeAgentConfig({ name: "explore", enabled: false })],
    ]);
    expect(resolveEnabledTypeIn(registry, "EXPLORE")).toBeUndefined();
    expect(isFallbackResolvableIn(registry, "EXPLORE")).toBe(false);
    // An exact key still wins, as it does for dispatch.
    expect(isFallbackResolvableIn(registry, "Explore")).toBe(true);
  });

  it("treats a missing type like any other unresolvable one", () => {
    // Before this setting existed an empty type fell back like a typo; only
    // opting in should change that, so the default must stay permissive.
    registerAgents(roster());
    for (const empty of ["", "   ", undefined]) {
      expect(resolveSpawnType(empty)).toMatchObject({ ok: true, type: "general-purpose" });
    }

    setFallbackSubagent(NO_FALLBACK);
    for (const empty of ["", "   ", undefined]) {
      const r = resolveSpawnType(empty);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("expected rejection");
      expect(r.message).toContain("No agent type given");
    }
  });

  it("resolves strictly regardless of the setting", () => {
    // The strict seam never applies the fallback policy, so a caller that must
    // not substitute (allowlist-scoped delegation, future callers) has one.
    const registry = roster();
    setFallbackSubagent("router");
    expect(resolveEnabledTypeIn(registry, "typoo")).toBeUndefined();
    expect(resolveEnabledTypeIn(registry, "retired")).toBeUndefined();
    expect(resolveEnabledTypeIn(registry, " SCOUT ")).toBe("scout");
    // ...while the policy layer still honors it.
    expect(resolveSpawnTypeIn(registry, "typoo")).toEqual({
      ok: true, type: "router", fellBackFrom: "typoo",
    });
  });
});
