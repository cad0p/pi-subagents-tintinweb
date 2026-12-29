import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The pin path must call pi's exported resolver (and only when a fresh spawn reads the pin).
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, resolveCliModel: vi.fn(actual.resolveCliModel) };
});

import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import { type RunOptions, resolveChildSettings, resolveScopedModels } from "../src/agent-runner.js";
import type { AgentConfig } from "../src/types.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";

const models = {
  m1: testModel("acme", "m1"),
  m2: testModel("acme", "m2"),
  sonnet: testModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
  gptoss: testModel("cerebras", "gpt-oss-120b"),
};

function testModel(provider: string, id: string, name = id): Model<string> {
  return {
    provider,
    id,
    name,
    api: "test",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as Model<string>;
}

/** The registry options a test varies: which providers the snapshot says are authed, and `checkAuth`. */
interface RegistryOptions {
  authed?: string[];
  checkAuth?: (provider: string) => Promise<unknown>;
}

function config(patch: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "proof",
    description: "proof agent",
    extensions: false,
    skills: false,
    systemPrompt: "proof",
    promptMode: "replace",
    ...patch,
  };
}

describe("resolveChildSettings — pi settings defaults", () => {
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  let root: string;
  let agentDir: string;
  let cwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "subagents-settings-defaults-"));
    agentDir = join(root, "agent");
    cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  function writeGlobalSettings(settings: Record<string, unknown> | string): void {
    writeFileSync(join(agentDir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  }

  function writeProjectSettings(settings: Record<string, unknown>): void {
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(settings));
  }

  function context(entries: Model<string>[] = [models.m1, models.m2, models.sonnet], registryOptions: RegistryOptions = {}): ExtensionContext {
    return {
      cwd,
      // Deliberately unlike every settings default: if the parent leaks into
      // resolution, these tests fail rather than passing by coincidence.
      model: testModel("parent", "live"),
      modelRegistry: fakeModelRegistry(entries, {
        authed: registryOptions.authed ?? entries.map((entry) => entry.provider),
        checkAuth: registryOptions.checkAuth,
      }),
      scopedModels: [{ model: testModel("parent", "scoped") }],
      getSystemPrompt: () => "parent prompt",
      isProjectTrusted: () => true,
      // resolveChildSettings takes the parent's handles here (there is no manager in these tests), so the
      // session members it reads must exist: an in-memory parent has no file (#287).
      sessionManager: { getSessionId: () => "parent-session", getSessionFile: () => undefined, getSessionDir: () => "/sessions", getBranch: () => [] },
    } as unknown as ExtensionContext;
  }

  async function resolve(
    agent: AgentConfig = config(),
    options: Partial<RunOptions> = {},
    entries: Model<string>[] = [models.m1, models.m2, models.sonnet],
    registryOptions: RegistryOptions = {},
  ) {
    const pi = {
      exec: async () => {
        throw new Error("not a git fixture");
      },
      getActiveTools: () => [],
    } as unknown as ExtensionAPI;
    return resolveChildSettings(context(entries, registryOptions), "proof", { pi, agentConfig: agent, ...options });
  }

  it("passes no model when a defaultModel exists without a scope, delegating pi's chain", async () => {
    writeGlobalSettings({ defaultProvider: "acme", defaultModel: "m1" });

    const settings = await resolve();

    expect(settings.model).toBeUndefined();
    expect(settings.scopedModels).toEqual([]);
  });

  it("the scope pivot picks the saved default when it is in scope", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m2",
      enabledModels: ["acme/m1", "acme/m2"],
    });

    const settings = await resolve();

    expect(settings.model?.id).toBe("m2");
  });

  it("the scope pivot picks the first scoped entry when the saved default is outside it", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m2",
      enabledModels: ["acme/m1"],
    });

    const settings = await resolve();

    expect(settings.model?.id).toBe("m1");
  });

  it("a scoped entry's thinking suffix is the requested level when thinking is unpinned", async () => {
    writeGlobalSettings({ enabledModels: ["acme/m1:max"] });

    const settings = await resolve();

    expect(settings.model?.id).toBe("m1");
    expect(settings.thinkingLevel).toBe("max");
  });

  it("a pinned thinking level beats a scoped entry's suffix", async () => {
    writeGlobalSettings({ enabledModels: ["acme/m1:max"] });

    const settings = await resolve(config({ thinking: "high" }));

    expect(settings.thinkingLevel).toBe("high");
  });

  it("a fuzzy-resolving frontmatter pin beats every settings default", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m1",
      enabledModels: ["acme/m1:max"],
    });

    const settings = await resolve(config({ model: "claude-sonnet" }));

    expect(settings.model?.provider).toBe("anthropic");
    expect(settings.model?.id).toBe("claude-sonnet-4-5");
  });

  it("refuses: an unresolvable frontmatter pin throws pi's text instead of the settings chain", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m1",
      enabledModels: ["acme/m1"],
    });

    await expect(resolve(config({ model: "missing/provider" }))).rejects.toThrow(
      'Model "missing/provider" not found. Use --list-models to see available models.',
    );
  });

  it("refuses: a frontmatter pin on an unauthed provider throws noApiKeyMessage at run start", async () => {
    // The synchronous callers (the Symbol.for registry, the reload hand-over) reach this check
    // with no model on the options; no session may be created after it rejects.
    await expect(resolve(config({ model: "cerebras/gpt-oss-120b" }), {}, [models.gptoss], { authed: [] })).rejects.toThrow(
      'No API key found for cerebras (model "cerebras/gpt-oss-120b"). Use /login to log into a provider via OAuth or API key.',
    );
  });

  it("negative control: checkAuth finds a credential and the pin runs", async () => {
    const settings = await resolve(config({ model: "cerebras/gpt-oss-120b" }), {}, [models.gptoss], {
      authed: [],
      checkAuth: async () => ({ type: "api_key" }),
    });
    expect(settings.model?.id).toBe("gpt-oss-120b");
  });

  it("an explicit option model skips the pin entirely (the spy is never called)", async () => {
    const spy = vi.mocked(resolveCliModel);
    spy.mockClear();
    const settings = await resolve(config({ model: "cerebras/gpt-oss-120b" }), { model: models.m1 }, [models.gptoss], { authed: [] });
    expect(settings.model).toBe(models.m1);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a pin's :suffix sets the level, beaten by thinking:", async () => {
    const suffixed = await resolve(config({ model: "acme/m2:high" }));
    expect(suffixed.model?.id).toBe("m2");
    expect(suffixed.thinkingLevel).toBe("high");
    const explicit = await resolve(config({ model: "acme/m2:high", thinking: "low" }));
    expect(explicit.thinkingLevel).toBe("low");
  });

  it("a pin's :suffix beats the scope pivot's suffix", async () => {
    writeGlobalSettings({ enabledModels: ["acme/m1:max"] });

    const settings = await resolve(config({ model: "acme/m2:high" }));

    expect(settings.model?.id).toBe("m2");
    expect(settings.thinkingLevel).toBe("high");
  });

  it("corrupt settings are treated as empty without throwing", async () => {
    writeGlobalSettings("{ not json");

    const settings = await resolve();

    expect(settings.model).toBeUndefined();
    expect(settings.scopedModels).toEqual([]);
  });

  it("a resume never reads the pin: an unresolvable pin does not refuse, and the resolver is not called", async () => {
    // D3/Q6: the pin picks nothing on a resume; pi restores the session's own model (#264).
    const spy = vi.mocked(resolveCliModel);
    spy.mockClear();
    const settings = await resolve(config({ model: "nope/x" }), { forResume: true });
    expect(settings.model).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it("negative control: the same pin without forResume refuses", async () => {
    await expect(resolve(config({ model: "nope/x" }))).rejects.toThrow('Model "nope/x" not found.');
  });

  it("a resume reads neither the pin's model nor its :suffix", async () => {
    // Fails if either field is read on the resume path: the pin resolves and would set both.
    const settings = await resolve(config({ model: "acme/m2:high" }), { forResume: true });
    expect(settings.model).toBeUndefined();
    expect(settings.thinkingLevel).toBeUndefined();
  });

  it("negative control: without forResume the same pin sets both", async () => {
    const settings = await resolve(config({ model: "acme/m2:high" }));
    expect(settings.model?.id).toBe("m2");
    expect(settings.thinkingLevel).toBe("high");
  });

  it("forResume resolves the scope but never applies its pivot", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m1",
      enabledModels: ["acme/m1:max"],
    });

    const settings = await resolve(config(), { forResume: true });

    expect(settings.scopedModels.map((entry) => entry.model.id)).toEqual(["m1"]);
    expect(settings.model).toBeUndefined();
    expect(settings.thinkingLevel).toBeUndefined();
  });

  it("project settings override global settings", async () => {
    writeGlobalSettings({
      defaultProvider: "acme",
      defaultModel: "m1",
      enabledModels: ["acme/m1"],
    });
    writeProjectSettings({
      defaultProvider: "acme",
      defaultModel: "m2",
      enabledModels: ["acme/m2"],
    });

    const settings = await resolve();

    expect(settings.model?.id).toBe("m2");
    expect(settings.scopedModels.map((entry) => entry.model.id)).toEqual(["m2"]);
  });

  it("re-reads settings on every resolution", async () => {
    writeGlobalSettings({ defaultProvider: "acme", defaultModel: "m1", enabledModels: ["acme/m1"] });
    const first = await resolve();
    writeGlobalSettings({ defaultProvider: "acme", defaultModel: "m2", enabledModels: ["acme/m2"] });
    const second = await resolve();

    expect(first.model?.id).toBe("m1");
    expect(second.model?.id).toBe("m2");
  });

  it("single-lines scope patterns in resolution warnings", async () => {
    const warnings: string[] = [];
    const brokenRegistry = {
      find: () => undefined,
      getAll: () => [],
    };

    const scoped = await resolveScopedModels(true, ["acme/m1\nacme/m2"], brokenRegistry, (message) => warnings.push(message));

    expect(scoped).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("acme/m1 acme/m2");
    expect(warnings[0]).not.toMatch(/[\r\n]/);
  });

  it("adds no fail-fast or fallback of its own when no model is usable", async () => {
    const pi = {
      exec: async () => {
        throw new Error("not a git fixture");
      },
      getActiveTools: () => [],
    } as unknown as ExtensionAPI;

    const settings = await resolveChildSettings(context([]), "proof", { pi, agentConfig: config() });

    expect(settings.model).toBeUndefined();
    expect(settings.scopedModels).toEqual([]);
  });
});
