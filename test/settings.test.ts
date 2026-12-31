import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isFallbackResolvableIn } from "../src/agent-types.js";
import { resolveFleetKeys } from "../src/fleet-keys.js";
import {
  applyAndEmitLoaded,
  applySettings,
  fallbackRow,
  inRange,
  loadSettings,
  persistToastFor,
  rangeWords,
  type SettingsAppliers,
  saveAndEmitChanged,
  saveSettings,
} from "../src/settings.js";
import type { AgentConfig } from "../src/types.js";

/**
 * Tests for persistent settings. Uses two tmp directories:
 * - `globalDir`: redirected via PI_CODING_AGENT_DIR so getAgentDir() returns it.
 *   Simulates `~/.pi/agent/` — the global scope.
 * - `projectDir`: passed explicitly as cwd to load/save.
 *   Simulates the user's project root. Settings live at `<projectDir>/.pi/subagents.json`.
 */
describe("settings persistence", () => {
  let globalDir: string;
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;

  const globalFile = () => join(globalDir, "subagents.json");
  const projectFile = () => join(projectDir, ".pi", "subagents.json");

  beforeEach(() => {
    globalDir = mkdtempSync(join(tmpdir(), "pi-settings-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-settings-project-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
  });

  afterEach(() => {
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  function writeGlobal(obj: unknown) {
    writeFileSync(globalFile(), JSON.stringify(obj));
  }

  function writeProject(obj: unknown) {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), JSON.stringify(obj));
  }

  it("returns {} when both files are missing", () => {
    expect(loadSettings(projectDir)).toEqual({});
  });

  it("returns {} when both files are malformed JSON", () => {
    writeFileSync(globalFile(), "not json {{");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), "also not json");
    expect(loadSettings(projectDir)).toEqual({});
  });

  it("loads from global when no project file", () => {
    writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
    expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 16, graceTurns: 10 });
  });

  it("ignores userMemoryDir with one warning for each file", () => {
    writeGlobal({ userMemoryDir: "~/notes/agent-memory", maxConcurrent: 8 });
    writeProject({ userMemoryDir: 5 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 8 });
      loadSettings(projectDir);
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([expect.stringContaining(globalFile()), expect.stringContaining(projectFile())]);
    } finally {
      warn.mockRestore();
    }
  });

  it("loads from project when no global file", () => {
    writeProject({ maxConcurrent: 8, graceTurns: 3 });
    expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 8, graceTurns: 3 });
  });

  it("merges global + project with project winning on conflicts", () => {
    writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
    writeProject({ maxConcurrent: 4, defaultMaxTurns: 50 });
    expect(loadSettings(projectDir)).toEqual({
      maxConcurrent: 4, // project wins
      graceTurns: 10, // from global
      defaultMaxTurns: 50, // from project only
    });
  });

  it("round-trips values: saveSettings then loadSettings", () => {
    const settings = {
      maxConcurrent: 7,
      defaultMaxTurns: 30,
      graceTurns: 3,
      schedulingEnabled: false,
    };
    saveSettings(settings, projectDir);
    expect(loadSettings(projectDir)).toEqual(settings);
  });

  it("round-trips schedulingEnabled (true and false), and absence stays absent", () => {
    saveSettings({ schedulingEnabled: false }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ schedulingEnabled: false });

    saveSettings({ schedulingEnabled: true }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ schedulingEnabled: true });

    // Unset takes the line out: the setting then follows the global file and the default, and isn't a stored false.
    saveSettings({ schedulingEnabled: undefined }, projectDir);
    expect(loadSettings(projectDir)).toEqual({});
  });

  it("drops the removed fleetView and widgetMode keys silently; other keys still load", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeProject({ fleetView: false, widgetMode: "off", maxConcurrent: 5 });
    expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 5 });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("round-trips worktreeIsolation; drops non-boolean", () => {
    saveSettings({ worktreeIsolation: false }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ worktreeIsolation: false });
    saveSettings({ worktreeIsolation: true }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ worktreeIsolation: true });
    writeProject({ worktreeIsolation: "off" } as any);
    expect(loadSettings(projectDir)).toEqual({}); // non-boolean dropped
  });

  it("round-trips strictAgentFiles; drops non-boolean", () => {
    saveSettings({ strictAgentFiles: true }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ strictAgentFiles: true });
    saveSettings({ strictAgentFiles: false }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ strictAgentFiles: false });
    writeProject({ strictAgentFiles: "yes" } as any);
    expect(loadSettings(projectDir)).toEqual({}); // non-boolean dropped
  });

  it("accepts `none` and `false` as the disabled fallback, nothing else", () => {
    // Only the boolean needs an alias: it would otherwise be dropped, leaving
    // the PERMISSIVE default while the author believed strict was on. Every
    // string stays an agent name, so a mistaken "off" fails loudly at dispatch
    // instead of meaning one thing here and another in the resolver.
    for (const spelling of ["none", "NONE", " none ", false]) {
      writeProject({ fallbackSubagent: spelling });
      expect(loadSettings(projectDir).fallbackSubagent?.toLowerCase()).toBe("none");
    }
    writeProject({ fallbackSubagent: "off" });
    expect(loadSettings(projectDir)).toEqual({ fallbackSubagent: "off" });
  });

  it("drops fallbackSubagent values that aren't a string or `false`, without coercing them", () => {
    // String(["none"]) is "none" — coercing would silently enable strict mode.
    for (const junk of [["none"], null, 42, true, {}]) {
      writeProject({ fallbackSubagent: junk });
      expect(loadSettings(projectDir)).toEqual({});
    }
  });

  it("keeps a named fallback agent and trims it", () => {
    writeProject({ fallbackSubagent: "  my-router  " });
    expect(loadSettings(projectDir)).toEqual({ fallbackSubagent: "my-router" });
    writeProject({ fallbackSubagent: "   " });
    expect(loadSettings(projectDir)).toEqual({});
  });

  it("round-trips fleetKeys, keeping the string-or-list shape the author wrote", () => {
    saveSettings({ fleetKeys: { down: "ctrl+alt+down", up: ["shift+up", "ctrl+alt+up"] } }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ fleetKeys: { down: "ctrl+alt+down", up: ["shift+up", "ctrl+alt+up"] } });
  });

  it("drops invalid fleetKeys entries with one warning each; the surviving directions stay", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeProject({ fleetKeys: { up: "shift+up", down: "q", left: [], right: "ctrl+alt+right" } });
      expect(loadSettings(projectDir)).toEqual({ fleetKeys: { up: "shift+up", right: "ctrl+alt+right" } });
      expect(spy).toHaveBeenCalledTimes(2); // "q" and [] — one warning each
      writeProject({ fleetKeys: { up: "plain" } });
      expect(loadSettings(projectDir)).toEqual({}); // no direction survives: the field is absent
    } finally {
      spy.mockRestore();
    }
  });

  it("a project fleetKeys replaces the global one wholesale; omitted directions take shipped defaults", () => {
    writeGlobal({ fleetKeys: { up: "ctrl+alt+up", left: "ctrl+alt+left" } });
    writeProject({ fleetKeys: { down: "ctrl+alt+down" } });
    const loaded = loadSettings(projectDir);
    // Shallow merge like every other field: the project's object is the whole value — the
    // global's up/left do NOT carry over; resolve fills them with shipped defaults.
    expect(loaded.fleetKeys).toEqual({ down: "ctrl+alt+down" });
    expect(resolveFleetKeys(loaded.fleetKeys)).toEqual({
      up: ["shift+up"], down: ["ctrl+alt+down"], left: ["shift+left"], right: ["shift+right"],
    });
    writeProject({ maxConcurrent: 2 }); // no project fleetKeys: the global one applies
    expect(loadSettings(projectDir).fleetKeys).toEqual({ up: "ctrl+alt+up", left: "ctrl+alt+left" });
  });

  it("sanitize drops non-boolean schedulingEnabled silently", async () => {
    writeProject({ schedulingEnabled: "yes" } as any);
    expect(loadSettings(projectDir)).toEqual({});
    writeProject({ schedulingEnabled: 1 } as any);
    expect(loadSettings(projectDir)).toEqual({});
  });

  it("saveSettings writes only to the project file; global is untouched", () => {
    writeGlobal({ maxConcurrent: 16 });
    saveSettings({ maxConcurrent: 2 }, projectDir);

    // Project file contains the new value
    expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 2 });
    // Global file unchanged
    expect(JSON.parse(readFileSync(globalFile(), "utf-8"))).toEqual({ maxConcurrent: 16 });
  });

  it("saveSettings changes the named setting and leaves the rest of the file, also a key nobody knows", () => {
    writeProject({ maxConcurrent: 4, somebodys: "own", showCost: true });
    expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 2, somebodys: "own", showCost: true });
  });

  it("a setting the project's file doesn't name keeps following the global file", () => {
    writeGlobal({ maxConcurrent: 16 });
    saveSettings({ graceTurns: 7 }, projectDir);
    writeGlobal({ maxConcurrent: 3 });
    expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 3, graceTurns: 7 });
  });

  it.each(["not valid json {{{", "[1]"])("saveSettings leaves a file that says %s as it is", (text) => {
    writeProject({});
    writeFileSync(projectFile(), text);
    expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe(false);
    expect(readFileSync(projectFile(), "utf-8")).toBe(text);
  });

  it("saveSettings replaces the file in one step: its rights stay, a link keeps leading to it, nothing is left beside it", () => {
    writeProject({ maxConcurrent: 4 });
    const kept = join(projectDir, "kept.json");
    renameSync(projectFile(), kept);
    chmodSync(kept, 0o640);
    symlinkSync(kept, projectFile());
    expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe(true);
    expect(lstatSync(projectFile()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(kept, "utf-8"))).toEqual({ maxConcurrent: 2 });
    expect(statSync(kept).mode & 0o777).toBe(0o640);
    expect(readdirSync(projectDir).sort()).toEqual([".pi", "kept.json"]);
    expect(readdirSync(join(projectDir, ".pi"))).toEqual(["subagents.json"]);
  });

  it("the numbers a setting takes, and how they are said", () => {
    expect([inRange("maxConcurrent", 0), inRange("maxConcurrent", 1), inRange("maxConcurrent", 1024), inRange("maxConcurrent", 1025), inRange("defaultMaxTurns", 0), inRange("graceTurns", Number.NaN)]).toEqual([false, true, true, false, true, false]);
    expect(rangeWords("maxConcurrent")).toBe("1 to 1024");
    expect(rangeWords("evictAfterMinutes")).toBe("1 or more");
  });

  it("saveSettings creates <cwd>/.pi/ when missing", () => {
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
    saveSettings({ maxConcurrent: 4 }, projectDir);
    expect(existsSync(projectFile())).toBe(true);
  });

  it("round-trips defaultMaxTurns: 0 (unlimited marker)", () => {
    saveSettings({ defaultMaxTurns: 0 }, projectDir);
    expect(loadSettings(projectDir)).toEqual({ defaultMaxTurns: 0 });
  });

  it("ignores unknown extra fields on load (forward-compat)", () => {
    writeProject({ maxConcurrent: 2, futureField: "ignored" });
    const loaded = loadSettings(projectDir);
    expect(loaded.maxConcurrent).toBe(2);
    // Unknown fields are stripped by the sanitizer — old versions won't persist garbage
    expect((loaded as Record<string, unknown>).futureField).toBeUndefined();
  });

  it("composes partial global + partial project correctly", () => {
    writeGlobal({ graceTurns: 10 });
    writeProject({ maxConcurrent: 2 });
    expect(loadSettings(projectDir)).toEqual({ graceTurns: 10, maxConcurrent: 2 });
  });

  describe("sanitizer", () => {
    it("drops maxConcurrent < 1", () => {
      writeProject({ maxConcurrent: 0, graceTurns: 5 });
      expect(loadSettings(projectDir)).toEqual({ graceTurns: 5 });
    });

    it("drops negative maxConcurrent", () => {
      writeProject({ maxConcurrent: -3 });
      expect(loadSettings(projectDir)).toEqual({});
    });

    it("drops non-integer maxConcurrent (floats, NaN, strings)", () => {
      writeProject({ maxConcurrent: 3.5 });
      expect(loadSettings(projectDir).maxConcurrent).toBeUndefined();
      writeProject({ maxConcurrent: "four" });
      expect(loadSettings(projectDir).maxConcurrent).toBeUndefined();
      writeProject({ maxConcurrent: null });
      expect(loadSettings(projectDir).maxConcurrent).toBeUndefined();
    });

    it("accepts defaultMaxTurns: 0 (explicit unlimited)", () => {
      writeProject({ defaultMaxTurns: 0 });
      expect(loadSettings(projectDir)).toEqual({ defaultMaxTurns: 0 });
    });

    it("drops negative defaultMaxTurns", () => {
      writeProject({ defaultMaxTurns: -1 });
      expect(loadSettings(projectDir)).toEqual({});
    });

    it("drops graceTurns < 1", () => {
      writeProject({ graceTurns: 0 });
      expect(loadSettings(projectDir)).toEqual({});
    });

    it("accepts scopeModels boolean (true and false)", () => {
      writeProject({ scopeModels: true });
      expect(loadSettings(projectDir)).toEqual({ scopeModels: true });
      writeProject({ scopeModels: false });
      expect(loadSettings(projectDir)).toEqual({ scopeModels: false });
    });

    it("drops non-boolean scopeModels", () => {
      writeProject({ scopeModels: "yes" });
      expect(loadSettings(projectDir).scopeModels).toBeUndefined();
      writeProject({ scopeModels: 1 });
      expect(loadSettings(projectDir).scopeModels).toBeUndefined();
      writeProject({ scopeModels: null });
      expect(loadSettings(projectDir).scopeModels).toBeUndefined();
    });

    it("accepts disableDefaultAgents boolean (true and false)", () => {
      writeProject({ disableDefaultAgents: true });
      expect(loadSettings(projectDir)).toEqual({ disableDefaultAgents: true });
      writeProject({ disableDefaultAgents: false });
      expect(loadSettings(projectDir)).toEqual({ disableDefaultAgents: false });
    });

    it("drops non-boolean disableDefaultAgents", () => {
      writeProject({ disableDefaultAgents: "yes" });
      expect(loadSettings(projectDir).disableDefaultAgents).toBeUndefined();
      writeProject({ disableDefaultAgents: 1 });
      expect(loadSettings(projectDir).disableDefaultAgents).toBeUndefined();
      writeProject({ disableDefaultAgents: null });
      expect(loadSettings(projectDir).disableDefaultAgents).toBeUndefined();
    });

    // #365 removed the setting. A file that still carries it must load like any
    // other unknown key: silently, and without the key in the result.
    it("ignores a file that still carries toolDescriptionMode, keeping its valid siblings", () => {
      for (const mode of ["full", "compact", "custom", "tiny", true]) {
        writeProject({ toolDescriptionMode: mode, maxConcurrent: 5 });
        const loaded = loadSettings(projectDir);
        expect(loaded).not.toHaveProperty("toolDescriptionMode");
        expect(loaded.maxConcurrent).toBe(5);
      }
    });

    it("returns {} when the JSON root is not an object (array, string, null)", () => {
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      writeFileSync(projectFile(), '["not", "an", "object"]');
      expect(loadSettings(projectDir)).toEqual({});
      writeFileSync(projectFile(), '"just a string"');
      expect(loadSettings(projectDir)).toEqual({});
      writeFileSync(projectFile(), "null");
      expect(loadSettings(projectDir)).toEqual({});
    });

    it("keeps valid fields while dropping invalid siblings", () => {
      writeProject({
        maxConcurrent: 4, // ok
        defaultMaxTurns: -5, // dropped
        graceTurns: 3, // ok
      });
      expect(loadSettings(projectDir)).toEqual({ maxConcurrent: 4, graceTurns: 3 });
    });

    it("accepts values at the ceiling (maxConcurrent=1024, defaultMaxTurns=10000, graceTurns=1000)", () => {
      writeProject({ maxConcurrent: 1024, defaultMaxTurns: 10_000, graceTurns: 1_000 });
      expect(loadSettings(projectDir)).toEqual({
        maxConcurrent: 1024,
        defaultMaxTurns: 10_000,
        graceTurns: 1_000,
      });
    });

    it("drops values above the ceiling", () => {
      writeProject({ maxConcurrent: 1025 });
      expect(loadSettings(projectDir).maxConcurrent).toBeUndefined();
      writeProject({ defaultMaxTurns: 10_001 });
      expect(loadSettings(projectDir).defaultMaxTurns).toBeUndefined();
      writeProject({ graceTurns: 1_001 });
      expect(loadSettings(projectDir).graceTurns).toBeUndefined();
    });

    it("drops absurdly large values (e.g. 1e6)", () => {
      writeProject({ maxConcurrent: 1_000_000, defaultMaxTurns: 1_000_000, graceTurns: 1_000_000 });
      expect(loadSettings(projectDir)).toEqual({});
    });
  });

  describe("failurePreviewMaxChars sanitizer", () => {
    it("accepts valid integers in range", () => {
      writeProject({ failurePreviewMaxChars: 1 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBe(1);

      writeProject({ failurePreviewMaxChars: 65536 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBe(65536);

      writeProject({ failurePreviewMaxChars: 1048576 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBe(1048576);
    });

    it("drops out-of-range values", () => {
      writeProject({ failurePreviewMaxChars: 0 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();

      writeProject({ failurePreviewMaxChars: -1 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();

      writeProject({ failurePreviewMaxChars: 2000000 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();
    });

    it("drops non-integer values", () => {
      writeProject({ failurePreviewMaxChars: 1.5 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();

      writeProject({ failurePreviewMaxChars: NaN });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();

      writeProject({ failurePreviewMaxChars: "1000" });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBeUndefined();
    });

    it("round-trips failurePreviewMaxChars through save/load", () => {
      expect(saveSettings({ failurePreviewMaxChars: 32768 }, projectDir)).toBe(true);
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBe(32768);
    });

    it("project overrides global for failurePreviewMaxChars", () => {
      writeGlobal({ failurePreviewMaxChars: 1000 });
      writeProject({ failurePreviewMaxChars: 2000 });
      expect(loadSettings(projectDir).failurePreviewMaxChars).toBe(2000);
    });

    it("silently drops removed legacy keys (resultPreviewMode, resultPreviewExpanded, defaultJoinMode)", () => {
      writeProject({
        resultPreviewMode: "plain",
        resultPreviewExpanded: false,
        defaultJoinMode: "smart",
        failurePreviewMaxChars: 4096,
      });
      expect(loadSettings(projectDir)).toEqual({ failurePreviewMaxChars: 4096 });
    });
  });

  describe("save result + corrupt-file warning", () => {
    it("saveSettings returns true on success", () => {
      expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe(true);
      expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 2 });
    });

    it("saveSettings returns false when the target dir cannot be created", () => {
      // Place a regular file where the parent of the settings file would go —
      // mkdirSync + writeFileSync both fail with ENOTDIR / EEXIST.
      const filePosingAsCwd = join(tmpdir(), `pi-settings-notdir-${Date.now()}`);
      writeFileSync(filePosingAsCwd, "");
      try {
        expect(saveSettings({ maxConcurrent: 1 }, filePosingAsCwd)).toBe(false);
      } finally {
        rmSync(filePosingAsCwd, { force: true });
      }
    });

    it("warns to console.warn when an existing file is malformed", () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      writeFileSync(projectFile(), "not valid json {{{");
      try {
        expect(loadSettings(projectDir)).toEqual({});
        expect(spy).toHaveBeenCalledTimes(1);
        expect(String(spy.mock.calls[0][0])).toMatch(/Ignoring malformed settings/);
      } finally {
        spy.mockRestore();
      }
    });

    it("does NOT warn when a file is simply missing", () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(loadSettings(projectDir)).toEqual({});
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("applySettings", () => {
    let appliers: SettingsAppliers;

    beforeEach(() => {
      appliers = {
        setMaxConcurrent: vi.fn(),
        setEvictAfterMinutes: vi.fn(),
        setDefaultMaxTurns: vi.fn(),
        setGraceTurns: vi.fn(),
        setSchedulingEnabled: vi.fn(),
        setScopeModels: vi.fn(),
        setStrictAgentFiles: vi.fn(),
        setFailurePreviewMaxChars: vi.fn(),
        setDisableDefaultAgents: vi.fn(),
        setWorktreeIsolation: vi.fn(),
        setFallbackSubagent: vi.fn(),
        setFleetKeys: vi.fn(),
      };
    });

    it("is a no-op on an empty settings object", () => {
      applySettings({}, appliers);
      expect(appliers.setMaxConcurrent).not.toHaveBeenCalled();
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
      expect(appliers.setGraceTurns).not.toHaveBeenCalled();
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
      expect(appliers.setScopeModels).not.toHaveBeenCalled();
      expect(appliers.setDisableDefaultAgents).not.toHaveBeenCalled();
      expect(appliers.setFailurePreviewMaxChars).not.toHaveBeenCalled();
      expect(appliers.setFleetKeys).not.toHaveBeenCalled();
    });

    it("applies only the fields that are present", () => {
      applySettings({ maxConcurrent: 4, graceTurns: 3 }, appliers);
      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(4);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(3);
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
      expect(appliers.setScopeModels).not.toHaveBeenCalled();
      expect(appliers.setFailurePreviewMaxChars).not.toHaveBeenCalled();
    });

    it("applies all fields when all are present", () => {
      applySettings(
        {
          maxConcurrent: 8,
          defaultMaxTurns: 50,
          graceTurns: 7,
          schedulingEnabled: false,
          scopeModels: true,
          disableDefaultAgents: true,
        },
        appliers,
      );
      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(8);
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(50);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(7);
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(false);
      expect(appliers.setScopeModels).toHaveBeenCalledWith(true);
      expect(appliers.setDisableDefaultAgents).toHaveBeenCalledWith(true);
    });

    it("applies scopeModels: false", () => {
      applySettings({ scopeModels: false }, appliers);
      expect(appliers.setScopeModels).toHaveBeenCalledWith(false);
    });

    it("applies disableDefaultAgents: false", () => {
      applySettings({ disableDefaultAgents: false }, appliers);
      expect(appliers.setDisableDefaultAgents).toHaveBeenCalledWith(false);
    });

    it("applies fleetKeys with the sanitized object, and only when present", () => {
      applySettings({ fleetKeys: { down: "ctrl+alt+down" } }, appliers);
      expect(appliers.setFleetKeys).toHaveBeenCalledWith({ down: "ctrl+alt+down" });
    });

    it("applies worktreeIsolation (both true and false)", () => {
      applySettings({ worktreeIsolation: false }, appliers);
      expect(appliers.setWorktreeIsolation).toHaveBeenCalledWith(false);
      applySettings({ worktreeIsolation: true }, appliers);
      expect(appliers.setWorktreeIsolation).toHaveBeenCalledWith(true);
    });

    it("applies strictAgentFiles (both true and false)", () => {
      applySettings({ strictAgentFiles: true }, appliers);
      expect(appliers.setStrictAgentFiles).toHaveBeenCalledWith(true);
      applySettings({ strictAgentFiles: false }, appliers);
      expect(appliers.setStrictAgentFiles).toHaveBeenCalledWith(false);
    });

    it("applies fallbackSubagent through to the registry", () => {
      // Without this, deleting the applySettings line for this field leaves the
      // whole suite green while `subagents.json` silently stops working.
      applySettings({ fallbackSubagent: "none" }, appliers);
      expect(appliers.setFallbackSubagent).toHaveBeenCalledWith("none");
    });

    it("applies failurePreviewMaxChars; skips it when absent", () => {
      applySettings({ failurePreviewMaxChars: 1000 }, appliers);
      expect(appliers.setFailurePreviewMaxChars).toHaveBeenCalledWith(1000);
      applySettings({}, appliers);
      expect(appliers.setFailurePreviewMaxChars).toHaveBeenCalledTimes(1); // absence is "use default"
    });

    it("applies evictAfterMinutes from the settings file", () => {
      writeProject({ evictAfterMinutes: 5 });
      applySettings(loadSettings(projectDir), appliers);
      expect(appliers.setEvictAfterMinutes).toHaveBeenCalledWith(5);
    });

    it("applies defaultMaxTurns: 0 as the explicit unlimited marker", () => {
      applySettings({ defaultMaxTurns: 0 }, appliers);
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(0);
    });

    // Wiring tests for the master switch — ensures the schedulingEnabled
    // field flows from the parsed settings into the applier callback that
    // sets the in-memory flag in index.ts.
    it("calls setSchedulingEnabled(true) when schedulingEnabled is true", () => {
      applySettings({ schedulingEnabled: true }, appliers);
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(true);
    });

    it("calls setSchedulingEnabled(false) when schedulingEnabled is false", () => {
      applySettings({ schedulingEnabled: false }, appliers);
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(false);
    });

    // Absence preserves the in-memory default — the applier must NOT be
    // called, otherwise loading a settings file without the field would
    // overwrite the runtime default with `undefined`.
    it("does not call setSchedulingEnabled when the field is absent", () => {
      applySettings({ maxConcurrent: 4 }, appliers);
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
    });
  });

  describe("persistToastFor", () => {
    it("returns info-level toast with the plain message on success", () => {
      expect(persistToastFor("Max concurrency set to 7", true)).toEqual({
        message: "Max concurrency set to 7",
        level: "info",
      });
    });

    it("returns warning-level toast with session-only suffix on failure", () => {
      expect(persistToastFor("Max concurrency set to 7", false)).toEqual({
        message: "Max concurrency set to 7 (session only; failed to persist)",
        level: "warning",
      });
    });
  });

  describe("applyAndEmitLoaded", () => {
    let appliers: SettingsAppliers;

    beforeEach(() => {
      appliers = {
        setMaxConcurrent: vi.fn(),
        setEvictAfterMinutes: vi.fn(),
        setDefaultMaxTurns: vi.fn(),
        setGraceTurns: vi.fn(),
        setSchedulingEnabled: vi.fn(),
        setScopeModels: vi.fn(),
        setStrictAgentFiles: vi.fn(),
        setFailurePreviewMaxChars: vi.fn(),
        setDisableDefaultAgents: vi.fn(),
        setWorktreeIsolation: vi.fn(),
        setFallbackSubagent: vi.fn(),
        setFleetKeys: vi.fn(),
      };
    });

    it("loads, applies, and emits subagents:settings_loaded with merged settings", () => {
      writeGlobal({ maxConcurrent: 16 });
      writeProject({ graceTurns: 7 });
      const emit = vi.fn();

      const result = applyAndEmitLoaded(appliers, emit, projectDir);

      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(16);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(7);
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();

      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", {
        settings: { maxConcurrent: 16, graceTurns: 7 },
      });
      expect(result).toEqual({ maxConcurrent: 16, graceTurns: 7 });
    });

    it("still emits the event when both files are missing (payload carries {})", () => {
      const emit = vi.fn();

      const result = applyAndEmitLoaded(appliers, emit, projectDir);

      expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", { settings: {} });
      expect(result).toEqual({});
      // No setters fired — defaults preserved
      expect(appliers.setMaxConcurrent).not.toHaveBeenCalled();
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
      expect(appliers.setGraceTurns).not.toHaveBeenCalled();
    });
  });

  describe("saveAndEmitChanged", () => {
    it("persists, emits with persisted=true, and returns info toast on success", () => {
      const emit = vi.fn();
      const snapshot = { maxConcurrent: 5, graceTurns: 2 };

      const toast = saveAndEmitChanged({ maxConcurrent: 5 }, snapshot, "Max concurrency set to 5", emit, projectDir);

      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
        settings: snapshot,
        persisted: true,
      });
      expect(toast).toEqual({ message: "Max concurrency set to 5", level: "info" });
      // Listeners get every setting, the file only the one that was changed.
      expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 5 });
    });

    it("emits with persisted=false and returns warning toast on save failure", () => {
      const filePosingAsCwd = join(tmpdir(), `pi-settings-notdir-${Date.now()}`);
      writeFileSync(filePosingAsCwd, "");
      const emit = vi.fn();
      try {
        const toast = saveAndEmitChanged(
          { maxConcurrent: 5 },
          { maxConcurrent: 5 },
          "Max concurrency set to 5",
          emit,
          filePosingAsCwd,
        );
        expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
          settings: { maxConcurrent: 5 },
          persisted: false,
        });
        expect(toast).toEqual({
          message: "Max concurrency set to 5 (session only; failed to persist)",
          level: "warning",
        });
      } finally {
        rmSync(filePosingAsCwd, { force: true });
      }
    });
  });
});

/**
 * The `fallbackSubagent` row's value list. pi-tui's cycle handler writes
 * `values[0]` when the current value is not in `values`, so the invariant that
 * matters is "the shown value is always offered" — otherwise one Enter silently
 * replaces a fallback the user never chose.
 */
describe("fallbackRow", () => {
  const NONE = "none";

  const always = () => true;
  const never = () => false;

  it("always offers the value it shows", () => {
    const cases: Array<[string | undefined, string[]]> = [
      [undefined, []],
      [undefined, ["custom"]],
      ["Explore", ["custom"]],
      ["Explore", ["Explore", "custom"]],
      ["general-purpose", []],
      [NONE, ["custom"]],
    ];
    for (const [configured, available] of cases) {
      const row = fallbackRow(configured, available, NONE, always);
      expect(row.values).toContain(row.value);
    }
  });

  it("shows general-purpose for an unset fallback, and does not call it unresolvable", () => {
    // Unset deliberately targets general-purpose even when it is unregistered:
    // the permissive hardcoded tier is the historical behaviour, not a fault.
    const row = fallbackRow(undefined, ["custom"], NONE, (n) => n === "general-purpose");
    expect(row.value).toBe("general-purpose");
    expect(row.unresolvable).toBe(false);
  });

  it("reports an unset fallback unresolvable when the resolver rejects general-purpose", () => {
    // The implicit target is general-purpose: with nothing claiming the name it is
    // the hardcoded permissive tier, but a registered-but-disabled one is refused,
    // so the row must show the state every dispatch runs into.
    const row = fallbackRow(undefined, ["custom"], NONE, (n) => n !== "general-purpose");
    expect(row.value).toBe("general-purpose");
    expect(row.unresolvable).toBe(true);
  });

  it("flags an unset fallback while a registered general-purpose is disabled, and not while it is unregistered", () => {
    // Unset means general-purpose: the row's verdict is the resolver's own, so it
    // must show the refusal instead of a target every Agent call errors on — while
    // a name nothing claims still resolves to the permissive hardcoded tier.
    const disabled = new Map<string, AgentConfig>([
      ["general-purpose", { name: "general-purpose", description: "", systemPrompt: "", builtinToolNames: [], extensions: true, skills: true, promptMode: "replace", enabled: false }],
    ]);
    expect(fallbackRow(undefined, [], NONE, (n) => isFallbackResolvableIn(disabled, n)).unresolvable).toBe(true);
    expect(fallbackRow(undefined, [], NONE, (n) => isFallbackResolvableIn(new Map(), n)).unresolvable).toBe(false);
  });

  it("reports a configured fallback the resolver rejects", () => {
    const row = fallbackRow("Explore", ["custom"], NONE, never);
    expect(row.value).toBe("Explore");
    expect(row.unresolvable).toBe(true);
  });

  it("treats a configured 'none' as resolvable and lists it once", () => {
    const row = fallbackRow(NONE, ["custom"], NONE, never);
    expect(row.unresolvable).toBe(false);
    expect(row.values.filter(v => v === NONE)).toHaveLength(1);
  });

  it("does not duplicate an available fallback in the list", () => {
    const row = fallbackRow("Explore", ["Explore", "custom"], NONE, always);
    expect(row.unresolvable).toBe(false);
    expect(row.values).toEqual(["Explore", "custom", NONE]);
  });

  it("takes the verdict from the resolver rather than re-deriving one", () => {
    // The uniqueness rule needs the full registry, which `available` cannot
    // express (a disabled agent still claims its name). Delegating is the point.
    expect(fallbackRow("explore", ["Explore"], NONE, always).unresolvable).toBe(false);
    expect(fallbackRow("explore", ["Explore"], NONE, never).unresolvable).toBe(true);
  });
});
