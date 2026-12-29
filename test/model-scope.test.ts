/**
 * model-scope.test.ts — the shared `scopeModels` policy.
 *
 * Both entry points (the top-level Agent tool and the nested delegation tools)
 * call `modelScopeWarning`, so the allowlist cannot be enforced in one place and
 * silently skipped in the other. The feature is off by default and a no-op when
 * pi has no `enabledModels` — or when no entry resolves to an available model —
 * which is what keeps it from becoming a surprise refusal for users who never
 * opted in.
 *
 * `enabledModels` entries are resolved by pi itself, so the forms tested here
 * (glob, bare id, `:thinking` suffix) are the forms pi accepts, not a matcher of
 * this fork's (#289).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRegistry } from "../src/model-resolver.js";
import { isScopeModelsEnabled, modelScopeWarning, setScopeModelsEnabled } from "../src/model-scope.js";

const MODELS = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gemma-4-31b-it", name: "Gemma 4 31B", provider: "google" },
];

/** Registry facade: `available` is what this session can reach (pi's availability list). */
function makeRegistry(available: readonly (typeof MODELS)[number][] = MODELS) {
  return {
    find: (provider: string, id: string) => available.find((m) => m.provider === provider && m.id === id),
    getAll: () => available,
    getAvailable: () => available,
  };
}

const registry = makeRegistry();

let agentDir: string;
let cwd: string;
let originalEnv: string | undefined;

/** Write pi settings: the project's `.pi/settings.json`, the global `<agentDir>/settings.json`, or both. */
function setEnabledModels(models: string[] | undefined, where: "project" | "global" = "project"): void {
  const dir = where === "project" ? join(cwd, ".pi") : agentDir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(models === undefined ? {} : { enabledModels: models }));
}

const check = (
  model: { provider: string; id: string } | undefined,
  modelInput?: string,
  modelRegistry: ModelRegistry = registry,
) => modelScopeWarning({ model, cwd, modelRegistry, agentLabel: "scout", modelInput });

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "model-scope-agentdir-"));
  cwd = mkdtempSync(join(tmpdir(), "model-scope-"));
  originalEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(() => {
  setScopeModelsEnabled(false);
  if (originalEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("modelScopeWarning", () => {
  it("is off by default", async () => {
    expect(isScopeModelsEnabled()).toBe(false);
    setEnabledModels(["anthropic/claude-opus-5-5"]);
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toBeUndefined();
  });

  it("is a no-op when pi has no enabledModels", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(undefined);
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toBeUndefined();
  });

  it("warns for an out-of-scope model, naming the frontmatter input when there is one", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5"]);

    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" }, "anthropic/claude-haiku-4-5")).toBe(
      'Agent "scout" using out-of-scope model "anthropic/claude-haiku-4-5"',
    );
    // No frontmatter input: the resolved key is reported.
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("anthropic/claude-haiku-4-5");
  });

  it("stays quiet for an in-scope model", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5"]);
    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
  });

  it("stays quiet when there is no resolved model at all", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5"]);
    expect(await check(undefined)).toBeUndefined();
  });

  it("resolves a glob over provider/id", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic*/claude-*"]);

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toBeUndefined();
    expect(await check({ provider: "google", id: "gemma-4-31b-it" })).toContain("out-of-scope");
  });

  it("resolves a glob over the bare id", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["*opus*"]);

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
  });

  it("resolves a :thinking suffix and admits the model that carries it", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5:high"]);

    // The level is pi's to apply; the check only asks whether the model is listed.
    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
  });

  it("resolves a bare model id", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["claude-opus-5-5"]);

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
  });

  it("is a no-op when no entry resolves to an available model", async () => {
    setScopeModelsEnabled(true);
    // pi reports "No models match pattern" and resolves nothing; the check has
    // nothing to validate against, exactly like an empty enabledModels.
    setEnabledModels(["no-such-provider/*"]);
    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
  });

  it("keeps validating when only some entries resolve", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["nope/*", "anthropic/claude-opus-5-5"]);

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
  });

  it("resolves only against the models this session can reach", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/*"]);
    // No credentials for google in this session: its model is not in scope.
    const authed = makeRegistry(MODELS.filter((m) => m.provider === "anthropic"));

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" }, undefined, authed)).toBeUndefined();
    expect(await check({ provider: "google", id: "gemma-4-31b-it" }, undefined, authed)).toContain("out-of-scope");
  });

  it("matches case-insensitively", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["Anthropic/Claude-Opus-5-5"]);
    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "ANTHROPIC", id: "CLAUDE-OPUS-5-5" })).toBeUndefined();
  });

  it("project overrides global", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-haiku-4-5"], "global");
    setEnabledModels(["anthropic/claude-opus-5-5"], "project");

    // The project's list wholly replaces the global one: the global-only model
    // is out of scope, and the project's is not.
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
  });

  it("falls back to the global list when the project sets none", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5"], "global");
    setEnabledModels(undefined, "project");

    expect(await check({ provider: "anthropic", id: "claude-opus-5-5" })).toBeUndefined();
    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" })).toContain("out-of-scope");
  });

  it("is a no-op when the registry exposes no availability list", async () => {
    setScopeModelsEnabled(true);
    setEnabledModels(["anthropic/claude-opus-5-5"]);
    const noAvailability = {
      find: () => undefined,
      getAll: () => MODELS,
    };

    expect(await check({ provider: "anthropic", id: "claude-haiku-4-5" }, undefined, noAvailability)).toBeUndefined();
  });
});
