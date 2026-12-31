/**
 * fallback-subagent-wiring.test.ts — proves `fallbackSubagent` actually gates
 * dispatch through the real registered tools (#183), not just that the resolver
 * returns the right verdict.
 *
 * The load-bearing assertion in the rejection tests is that `runAgent` was NEVER
 * called: the complaint in #183 is that a background call starts executing the
 * wrong agent before the caller learns anything, so a rejection that still
 * spawns would be no fix at all. The fallback tests assert the opposite — that
 * it ran, and which agent it ran.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { getAllTypes, getAvailableTypes, NO_FALLBACK, registerAgents, setFallbackSubagent } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import "./helpers/folder-trusted.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";
import { pendingRun } from "./helpers/subagents-harness.js";

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle };
}

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;
let shutdown: (() => Promise<void>) | undefined;
let registry: ReturnType<typeof fakeModelRegistry>;

/** Real agent files on disk. The Agent tool reloads the registry from
 *  `process.cwd()` on every call, so an in-memory registry would be wiped before
 *  dispatch is resolved — and a "disabled" fixture that never loads would make
 *  the disabled-type test pass merely because the name was unknown. */
function writeAgents(): void {
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scout.md"), "---\ndescription: Scout\ntools: read\n---\nScout.\n");
  writeFileSync(join(dir, "retired.md"), "---\ndescription: Retired\ntools: read\nenabled: false\n---\nRetired.\n");
  // Pinned fixtures for the model-resolution cases (#277).
  writeFileSync(join(dir, "pinned-refused.md"), "---\ndescription: Refused pin\ntools: read\nmodel: nope/x\n---\nRefused.\n");
  writeFileSync(join(dir, "noauth-pin.md"), "---\ndescription: Keyless pin\ntools: read\nmodel: cerebras/keyed\n---\nKeyless.\n");
  writeFileSync(join(dir, "snapshot-pin.md"), "---\ndescription: Snapshot pin\ntools: read\nmodel: acme/pinned:high\n---\nPinned.\n");
  writeFileSync(join(dir, "explicit-thinking.md"), "---\ndescription: Explicit thinking\ntools: read\nmodel: acme/pinned:high\nthinking: low\n---\nExplicit.\n");
  writeFileSync(join(dir, "custom-id.md"), "---\ndescription: Custom id\ntools: read\nmodel: anthropic/zz\n---\nCustom.\n");
}

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    model: undefined,
    modelRegistry: registry,
    isProjectTrusted: vi.fn(() => true),
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

const textOf = (r: any): string => r.content[0].text;

describe("fallbackSubagent gates dispatch through the real Agent tool", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), "fallback-wiring-"));
    writeAgents();
    process.chdir(cwd);
    // A developer's real ~/.pi/subagents.json would otherwise set this very
    // setting under the tests, and their global agents would pollute the roster.
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    originalHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    process.env.HOME = cwd;
    vi.mocked(runAgent).mockReset();
    registry = fakeModelRegistry([
      { provider: "acme", id: "pinned", name: "Pinned" },
      { provider: "cerebras", id: "keyed", name: "Keyed" },
      { provider: "anthropic", id: "base", name: "Base" },
    ], { authed: ["acme", "anthropic"] });
  });

  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    setFallbackSubagent(undefined);
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    process.chdir(originalCwd);
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome == null) delete process.env.HOME;
    else process.env.HOME = originalHome;
    registerAgents(new Map());
    rmSync(cwd, { recursive: true, force: true });
  });

  function boot() {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    shutdown = async () => {
      await lifecycle.get("session_shutdown")?.({}, ctx());
    };
    return { pi, tools, lifecycle };
  }

  it("refuses an unknown type without spawning", async () => {
    const { tools } = boot();
    setFallbackSubagent(NO_FALLBACK);

    const result = await tools.get("Agent").execute(
      "tc-1",
      { prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing" },
      undefined, undefined, ctx(),
    );

    expect(textOf(result)).toContain('Unknown or disabled agent type: "definitely-missing"');
    expect(textOf(result)).toContain("scout");
    // A refusal is a failed tool result: pi paints the row and records the
    // transcript entry from the returned `isError`, not from a throw (#142).
    expect(result.isError).toBe(true);
    // The whole point: nothing ran.
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("still falls back — and says so — when the setting is unset", async () => {
    const { tools } = boot();
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done", session: { dispose: vi.fn(), sessionManager: { getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as any, aborted: false, steered: false,
    });

    const result = await tools.get("Agent").execute(
      "tc-2",
      { prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing" },
      undefined, undefined, ctx(),
    );

    expect(textOf(result)).toContain('Note: Unknown agent type "definitely-missing"');
    // A fallback spawn is not a refusal, so it must not carry the failed flag.
    expect(result.isError).toBeFalsy();
    // Not merely "something ran" — a fallback that routed anywhere else would pass that.
    expect(runAgent).toHaveBeenCalledWith(
      expect.anything(), "general-purpose", "do it", expect.anything(),
    );
  });

  it("says nothing about a blank type, which is not a typo", async () => {
    const { tools } = boot();
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done", session: { dispose: vi.fn(), sessionManager: { getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as any, aborted: false, steered: false,
    });

    const result = await tools.get("Agent").execute(
      "tc-blank",
      { prompt: "do it", description: "blank type", subagent_type: "" },
      undefined, undefined, ctx(),
    );

    // The fallback still routes, but reporting `Unknown agent type ""` describes a
    // mistake the caller did not make: omitting the type is the normal case.
    expect(textOf(result)).not.toContain("Unknown agent type");
    expect(runAgent).toHaveBeenCalledWith(
      expect.anything(), "general-purpose", "do it", expect.anything(),
    );
  });

  it("carries the fallback note on the background envelope", async () => {
    // The note is computed at resolution, before spawn, so a background caller
    // sees it in the same envelope that reports the agent id (#183).
    const { tools } = boot();
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));

    const result = await tools.get("Agent").execute(
      "tc-3",
      { prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing" },
      undefined, undefined, ctx(),
    );

    expect(textOf(result)).toContain('Note: Unknown agent type "definitely-missing"');
    expect(textOf(result)).toContain("started in background");
    expect(result.isError).toBeFalsy();
  });

  it("refuses a disabled type, which used to dispatch with a mixed identity", async () => {
    const { tools } = boot();
    setFallbackSubagent(NO_FALLBACK);
    // Pin the fixture: without this the test passes identically if retired.md
    // stopped loading, since "unknown" and "disabled" share one message.
    expect(getAllTypes()).toContain("retired");
    expect(getAvailableTypes()).not.toContain("retired");

    const result = await tools.get("Agent").execute(
      "tc-4",
      { prompt: "do it", description: "disabled dispatch", subagent_type: "retired" },
      undefined, undefined, ctx(),
    );

    expect(textOf(result)).toContain("Unknown or disabled agent type");
    expect(result.isError).toBe(true);
    expect(runAgent).not.toHaveBeenCalled();
  });

  describe("a disabled general-purpose is refused under the implicit fallback (#142)", () => {
    function disableGeneralPurpose(): void {
      writeFileSync(
        join(cwd, ".pi", "agents", "general-purpose.md"),
        "---\ndescription: Disabled GP\nenabled: false\nmodel: bogus/hybrid-model\n---\nDISABLED GP PROMPT\n",
      );
    }

    it.each([
      ["an unknown type", "definitely-missing"],
      ["a disabled type", "retired"],
      ["an omitted type", ""],
      ["an explicit general-purpose", "general-purpose"],
    ])("refuses %s through the Agent tool and builds no child", async (_label, type) => {
      const { tools } = boot();
      disableGeneralPurpose();

      const result = await tools.get("Agent").execute(
        "tc-142",
        { prompt: "do it", description: "disabled gp dispatch", subagent_type: type },
        undefined, undefined, ctx(),
      );

      expect(getAllTypes()).toContain("general-purpose");
      expect(getAvailableTypes()).not.toContain("general-purpose");
      expect(textOf(result)).toContain("general-purpose is disabled");
      expect(textOf(result)).toContain("Enabled agent types you can use instead:");
      expect(textOf(result)).toContain("scout");
      // The visual-proof clause: a refusal must reach pi as a failed tool call.
      expect(result.isError).toBe(true);
      // No child is built from the disabled file's prompt/model, hybrid or otherwise.
      expect(runAgent).not.toHaveBeenCalled();
    });

    it("refuses a background call the same way, before anything spawns", async () => {
      const { tools } = boot();
      disableGeneralPurpose();

      const result = await tools.get("Agent").execute(
        "tc-142b",
        { prompt: "do it", description: "bg", subagent_type: "typoo", run_in_background: true },
        undefined, undefined, ctx(),
      );

      expect(textOf(result)).toContain("general-purpose is disabled");
      expect(result.isError).toBe(true);
      expect(runAgent).not.toHaveBeenCalled();
    });

    it("refuses cross-extension spawns", () => {
      boot();
      disableGeneralPurpose();
      const registry = (globalThis as any)[Symbol.for("pi-subagents:manager")];

      expect(() => registry.spawn({}, ctx(), "definitely-missing", "do it", { description: "rpc" }))
        .toThrow(/general-purpose is disabled/);
      expect(() => registry.spawn({}, ctx(), "general-purpose", "do it", { description: "rpc" }))
        .toThrow(/general-purpose is disabled/);
      expect(runAgent).not.toHaveBeenCalled();
    });
  });

  it("never persists a blank type into a scheduled job", async () => {
    // `fellBackFrom` is "" for a blank request, and `??` does not treat "" as
    // nullish — the job would be stored with an empty type and re-fail forever.
    const { tools, lifecycle } = boot();
    await lifecycle.get("session_start")({}, ctx());

    const result = await tools.get("Agent").execute(
      "tc-5",
      { prompt: "later", description: "blank type", subagent_type: "   ", schedule: "+1h" },
      undefined, undefined, ctx(),
    );
    expect(textOf(result)).toContain("Scheduled");
    expect(result.isError).toBeFalsy();

    const storeDir = join(cwd, ".pi", "subagent-schedules");
    const jobs = readdirSync(storeDir).flatMap((f) =>
      JSON.parse(readFileSync(join(storeDir, f), "utf-8")).jobs ?? [],
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0].subagent_type).toBe("general-purpose");
  });

  it("never blocks SendMessage to a finished agent, which ignores subagent_type entirely", async () => {
    // resume replays a stored session; the type is required by the schema but
    // unused. Gating it would make a live agent unresumable the moment its type
    // is deleted or disabled — the opposite of what strict dispatch is for.
    const { tools } = boot();
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "first", session: { dispose: vi.fn(), messages: [], sessionManager: { getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as any, aborted: false, steered: false,
    });
    const spawned = await tools.get("Agent").execute(
      "tc-6",
      { prompt: "start", description: "live agent", subagent_type: "scout" },
      undefined, undefined, ctx(),
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawned))?.[1]
      ?? (spawned as any).details?.agentId;
    expect(id).toBeTruthy();

    setFallbackSubagent(NO_FALLBACK);
    const resumed = await tools.get("SendMessage").execute(
      "tc-7",
      { to: id, message: "keep going" },
      undefined, undefined, ctx(),
    );

    expect(textOf(resumed)).not.toContain("Unknown or disabled agent type");
  });

  describe("model pins resolve like pi --model (#277)", () => {
    function resolvedRun(): void {
      vi.mocked(runAgent).mockResolvedValue({
        responseText: "done",
        session: { dispose: vi.fn(), sessionManager: { getSessionFile: () => undefined, getHeader: () => ({ type: "session" }), getEntries: () => [] } } as any,
        aborted: false,
        steered: false,
      });
    }

    it("refuses a pin pi cannot resolve: isError, nothing spawned", async () => {
      const { tools } = boot();
      const result = await tools.get("Agent").execute(
        "tc-pin1",
        { prompt: "x", description: "d", subagent_type: "pinned-refused" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toBe('Agent "pinned-refused" refused: Model "nope/x" not found. Use --list-models to see available models.');
      expect(runAgent).not.toHaveBeenCalled();
    });

    it("refuses a pin pi cannot resolve at schedule registration: no job added", async () => {
      const { tools, lifecycle } = boot();
      await lifecycle.get("session_start")({}, ctx());

      const result = await tools.get("Agent").execute(
        "tc-pin2",
        { prompt: "x", description: "d", subagent_type: "pinned-refused", schedule: "+1h" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain('Agent "pinned-refused" refused');
      const dir = join(cwd, ".pi", "subagent-schedules");
      expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    });

    it("refuses an unauthed pin immediately for a spawn: isError, nothing spawned", async () => {
      // D7: the Agent tool awaits, so no record exists for this refusal.
      const { tools } = boot();
      const result = await tools.get("Agent").execute(
        "tc-pin3",
        { prompt: "x", description: "d", subagent_type: "noauth-pin" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toBe('Agent "noauth-pin" refused: No API key found for cerebras (model "cerebras/keyed"). Use /login to log into a provider via OAuth or API key.');
      expect(runAgent).not.toHaveBeenCalled();
    });

    it("refuses an unauthed pin at schedule registration: no job added", async () => {
      const { tools, lifecycle } = boot();
      await lifecycle.get("session_start")({}, ctx());

      const result = await tools.get("Agent").execute(
        "tc-pin4",
        { prompt: "x", description: "d", subagent_type: "noauth-pin", schedule: "+1h" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain('Agent "noauth-pin" refused: No API key found for cerebras');
      const dir = join(cwd, ".pi", "subagent-schedules");
      expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    });

    it("negative control: a checkAuth credential spawns on the pin", async () => {
      resolvedRun();
      registry = fakeModelRegistry([
        { provider: "acme", id: "pinned" },
        { provider: "cerebras", id: "keyed" },
        { provider: "anthropic", id: "base" },
      ], { authed: ["acme", "anthropic"], checkAuth: async () => ({ type: "api_key" }) });
      const { tools } = boot();

      const result = await tools.get("Agent").execute(
        "tc-pin5",
        { prompt: "x", description: "d", subagent_type: "noauth-pin" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBeFalsy();
      expect(runAgent).toHaveBeenCalledWith(expect.anything(), "noauth-pin", "x", expect.objectContaining({
        model: expect.objectContaining({ provider: "cerebras", id: "keyed" }),
      }));
    });

    it("notifies pi's custom-id warning once, on an accepted call", async () => {
      resolvedRun();
      const { tools } = boot();
      const context = ctx();

      const result = await tools.get("Agent").execute(
        "tc-pin6",
        { prompt: "x", description: "d", subagent_type: "custom-id" },
        undefined, undefined, context,
      );

      expect((result as { isError?: boolean }).isError).toBeFalsy();
      expect(vi.mocked(context.ui.notify).mock.calls.filter((call) => String(call[0]).includes("custom model id"))).toEqual([
        ['Model "zz" not found for provider "anthropic". Using custom model id.', "warning"],
      ]);
    });

    it("a cross-package spawn throws synchronously on a pin pi cannot resolve", () => {
      boot();
      const registryEntry = (globalThis as any)[Symbol.for("pi-subagents:manager")];

      expect(() => registryEntry.spawn({}, ctx(), "pinned-refused", "x", { description: "rpc" }))
        .toThrow('Model "nope/x" not found. Use --list-models to see available models.');
      expect(runAgent).not.toHaveBeenCalled();
    });

    it("a cross-package spawn defers an unauthed pin to the run-start check", () => {
      // D7: the registry contract stays synchronous string; resolveChildSettings refuses at start.
      boot();
      resolvedRun();
      const registryEntry = (globalThis as any)[Symbol.for("pi-subagents:manager")];

      const id = registryEntry.spawn({}, ctx(), "noauth-pin", "x", { description: "rpc" });

      expect(typeof id).toBe("string");
      expect(runAgent).toHaveBeenCalledWith(expect.anything(), "noauth-pin", "x", expect.objectContaining({ model: undefined }));
    });

    it("a pin's suffix sets the Agent tool spawn's thinking level and invocation", async () => {
      resolvedRun();
      const { tools } = boot();

      const result = await tools.get("Agent").execute(
        "tc-pin7",
        { prompt: "x", description: "d", subagent_type: "snapshot-pin" },
        undefined, undefined, ctx(),
      );

      expect((result as { isError?: boolean }).isError).toBeFalsy();
      expect(vi.mocked(runAgent).mock.calls[0][3]).toMatchObject({ thinkingLevel: "high" });
      // The invocation snapshot `execute` builds, read through the tag the tool-result row renders.
      expect((result as { details?: { tags?: string[] } }).details?.tags).toContain("thinking: high");
    });

    it("a schedule registration stores the frontmatter level, not the pin's suffix (D6)", async () => {
      const { tools, lifecycle } = boot();
      await lifecycle.get("session_start")({}, ctx());

      for (const [description, type] of [["suffix only", "snapshot-pin"], ["explicit level", "explicit-thinking"]]) {
        const result = await tools.get("Agent").execute(
          `tc-pin8-${type}`,
          { prompt: "x", description, subagent_type: type, schedule: "+1h" },
          undefined, undefined, ctx(),
        );
        expect(textOf(result)).toContain("Scheduled");
      }

      // D6: a suffix is derived again on every fire, so a later edit applies; only an explicit
      // `thinking:` is frozen into the job. Reverting the registration to the resolved level
      // stores "high" for snapshot-pin and fails here.
      const storeDir = join(cwd, ".pi", "subagent-schedules");
      const jobs = readdirSync(storeDir).flatMap((f) =>
        JSON.parse(readFileSync(join(storeDir, f), "utf-8")).jobs ?? [],
      );
      expect(jobs.map((job) => [job.subagent_type, job.thinking])).toEqual([
        ["snapshot-pin", undefined],
        ["explicit-thinking", "low"],
      ]);
    });

    it("negative control: an authed snapshot pin reaches runAgent with the model and level", () => {
      boot();
      resolvedRun();
      const registryEntry = (globalThis as any)[Symbol.for("pi-subagents:manager")];

      registryEntry.spawn({}, ctx(), "snapshot-pin", "x", { description: "rpc" });

      const options = vi.mocked(runAgent).mock.calls[0][3];
      expect(options.model).toMatchObject({ provider: "acme", id: "pinned" });
      expect(options.thinkingLevel).toBe("high");
    });
  });

  it("applies the same contract to cross-extension spawns", async () => {
    // The registry entry is what RPC callers reach; it must not be a way around
    // the setting. A throw here becomes an error envelope at the RPC boundary.
    boot();
    setFallbackSubagent(NO_FALLBACK);
    const registry = (globalThis as any)[Symbol.for("pi-subagents:manager")];

    expect(() => registry.spawn({}, ctx(), "definitely-missing", "do it", { description: "rpc" }))
      .toThrow(/Unknown or disabled agent type/);
    expect(runAgent).not.toHaveBeenCalled();
  });
});
