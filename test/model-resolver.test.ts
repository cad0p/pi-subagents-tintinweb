import { beforeEach, describe, expect, it, vi } from "vitest";

// The guard: the wrapper must call pi's exported resolver, never match on its own. The spy wraps
// the REAL function, so the parity table below still runs pi's matching.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, resolveCliModel: vi.fn(actual.resolveCliModel) };
});

import type { Model } from "@earendil-works/pi-ai";
import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import { modelRuntimeOf, noApiKeyMessage, resolveModelPin, resolveSpawnModel } from "../src/model-resolver.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";

const spy = vi.mocked(resolveCliModel);

/** One catalog for every parity row: aliases, a dated id, gateway ids and a colon-bearing id. */
const MODELS = [
  { provider: "anthropic", id: "claude-sonnet-4-5" },
  { provider: "anthropic", id: "claude-sonnet-4-5-20250929", name: "Claude Sonnet 4.5" },
  { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
  { provider: "anthropic", id: "claude-haiku-4-5" },
  // One candidate only, as the live catalog has: the undated alias is what #277 resolved by
  // accident, so a fixture that carries it hides the fuzzy path.
  { provider: "mistral-2-api", id: "deepseek-v4-1-flash-1017" },
  { provider: "cerebras", id: "gpt-oss-120b", name: "GPT OSS 120B" },
  { provider: "ollama", id: "gpt-oss:120b", name: "GPT OSS 120B" },
  { provider: "openrouter", id: "anthropic/claude-haiku-4.5", name: "Haiku 4.5" },
];
const AUTHED = ["anthropic", "mistral-2-api", "cerebras", "ollama"];

const registry = () => fakeModelRegistry(MODELS, { authed: AUTHED });

const SENTINEL = { provider: "sentinel", id: "sentinel", name: "Sentinel" } as Model<any>;

beforeEach(() => {
  spy.mockClear();
});

describe("the guard: pi's resolver is the only matcher", () => {
  it("calls pi once with the raw pin, the explicit level and the registry's runtime", () => {
    // Catches any local matching before or after pi: an exact `find`, a `.`→`-` rewrite, a
    // bare-id retry or a `getAvailable()` filter either short-circuits the call (no spy call) or
    // changes what pi is asked for.
    const reg = registry();
    const resolved = resolveModelPin(reg, "anthropic/opus", "high");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ cliModel: "anthropic/opus", cliThinking: "high", modelRuntime: reg.runtime });
    expect(spy.mock.calls[0][0].modelRuntime).toBe(reg.runtime);
    expect(modelRuntimeOf(reg)).toBe(reg.runtime);
    expect("error" in resolved ? undefined : resolved.model.id).toBe("claude-opus-4-6");
  });

  it("returns what pi returned (success control)", () => {
    spy.mockReturnValueOnce({ model: SENTINEL, thinkingLevel: "low", warning: "w", error: undefined });
    const resolved = resolveModelPin(registry(), "anthropic/opus");
    expect(resolved).toMatchObject({ model: SENTINEL, thinkingLevel: "low", warning: "w" });
  });

  it("passes pi's error through unchanged, without matching the pin itself", () => {
    // The pin is carried exactly by an authed provider, so any matcher of our own (the old
    // available-only filter included) would find it and return a model instead of this error.
    const reg = fakeModelRegistry([{ provider: "p", id: "m" }], { authed: ["p"] });
    spy.mockReturnValueOnce({ model: undefined, thinkingLevel: undefined, warning: undefined, error: "E" });
    expect(resolveModelPin(reg, "p/m")).toEqual({ error: "E" });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("treats pi's all-undefined result as an error, never as success", () => {
    // `resolveCliModel` returns all-undefined for an empty `cliModel`.
    spy.mockReturnValueOnce({ model: undefined, thinkingLevel: undefined, warning: undefined, error: undefined });
    expect(resolveModelPin(registry(), "")).toEqual({ error: 'Model "" not found.' });
  });
});

interface ParityRow {
  text: string;
  /** `provider/id` of the expected model, or undefined for an error. */
  model?: string;
  level?: string;
  warning?: string;
  error?: string;
}

describe("parity with pi, over the real resolver", () => {
  const rows: ParityRow[] = [
    // A partial id under a named provider.
    { text: "anthropic/opus", model: "anthropic/claude-opus-4-6" },
    // A partial id plus a valid `:suffix`: pi fuzzily picks the only dated candidate and the
    // suffix sets the level (#277's headline shape: main's matcher never matched this pin).
    { text: "mistral-2-api/deepseek-v4-1-flash:max", model: "mistral-2-api/deepseek-v4-1-flash-1017", level: "max" },
    // A name substring, with pi's own case folding.
    { text: "Opus 4.6", model: "anthropic/claude-opus-4-6" },
    // An exact id with a level suffix.
    { text: "mistral-2-api/deepseek-v4-1-flash-1017:high", model: "mistral-2-api/deepseek-v4-1-flash-1017", level: "high" },
    // pi's gateway rule: a `provider/rest` the named provider lacks raw-matches the one provider
    // carrying the whole text as its literal id.
    { text: "openrouter/anthropic/claude-haiku-4.5", model: "openrouter/anthropic/claude-haiku-4.5" },
    // A colon-bearing id is carried verbatim; "120b" is no thinking level.
    { text: "ollama/gpt-oss:120b", model: "ollama/gpt-oss:120b" },
    // A bare id carried by one provider.
    { text: "deepseek-v4-1-flash-1017", model: "mistral-2-api/deepseek-v4-1-flash-1017" },
    // The named provider lacks the dotted id, so pi's provider hint falls to the one provider that
    // carries the whole text as its literal id (the old matcher silently matched the dashed id).
    { text: "anthropic/claude-haiku-4.5", model: "openrouter/anthropic/claude-haiku-4.5" },
    // A dated pin over an undated-only registry: a custom id + warning, not the alias.
    {
      text: "anthropic/claude-haiku-4-5-20251001",
      model: "anthropic/claude-haiku-4-5-20251001",
      warning: 'Model "claude-haiku-4-5-20251001" not found for provider "anthropic". Using custom model id.',
    },
    // An unknown id under a known provider: pi's custom-id fallback, warning included.
    {
      text: "anthropic/zz",
      model: "anthropic/zz",
      warning: 'Model "zz" not found for provider "anthropic". Using custom model id.',
    },
    // An unknown provider: pi's not-found text, verbatim.
    { text: "nope/x", error: 'Model "nope/x" not found. Use --list-models to see available models.' },
  ];

  it.each(rows)("$text", (row) => {
    const resolved = resolveModelPin(registry(), row.text);
    if (row.error !== undefined) {
      expect(resolved).toEqual({ error: row.error });
      return;
    }
    if ("error" in resolved) throw new Error(`unexpected error for ${row.text}: ${resolved.error}`);
    expect(`${resolved.model.provider}/${resolved.model.id}`).toBe(row.model);
    expect(resolved.thinkingLevel).toBe(row.level);
    expect(resolved.warning).toBe(row.warning);
    // The same one-call guard as above, on every row: pi was asked the raw pin, once.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].cliModel).toBe(row.text);
  });

  it("refuses an id carried by two authed providers with pi's ambiguity text", () => {
    const reg = fakeModelRegistry([{ provider: "a", id: "shared" }, { provider: "b", id: "shared" }], { authed: ["a", "b"] });
    expect(resolveModelPin(reg, "shared")).toEqual({
      error: 'Model "shared" is ambiguous across providers: a/shared, b/shared. More than one matching provider is authenticated. Use --provider or provider/model.',
    });
  });

  it("lets auth separate the same id on two providers", () => {
    const reg = fakeModelRegistry([{ provider: "a", id: "shared" }, { provider: "b", id: "shared" }], { authed: ["b"] });
    const resolved = resolveModelPin(reg, "shared");
    expect("error" in resolved ? resolved.error : `${resolved.model.provider}/${resolved.model.id}`).toBe("b/shared");
  });

  it("no longer treats a dot as a dash: over a dashed-only catalog the dotted pin is a custom id", () => {
    const reg = fakeModelRegistry([{ provider: "anthropic", id: "claude-haiku-4-5" }], { authed: ["anthropic"] });
    const resolved = resolveModelPin(reg, "anthropic/claude-haiku-4.5");
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.model.id).toBe("claude-haiku-4.5");
    expect(resolved.warning).toBe('Model "claude-haiku-4.5" not found for provider "anthropic". Using custom model id.');
  });

  it("rejects an invalid suffix instead of resolving a different model", () => {
    // `strict`: `flash:mx` is not a level, so the whole text stays a custom id — it is neither
    // fuzzy-matched to the 1017 model (the row above) nor given a level. A wrapper that loosened
    // the suffix or matched fuzzily on its own lands on `deepseek-v4-1-flash-1017` and fails both
    // assertions.
    const resolved = resolveModelPin(registry(), "mistral-2-api/deepseek-v4-1-flash:mx");
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.model.id).toBe("deepseek-v4-1-flash:mx");
    expect(resolved.thinkingLevel).toBeUndefined();
    expect(resolved.warning).toBe('Model "deepseek-v4-1-flash:mx" not found for provider "mistral-2-api". Using custom model id.');
  });

  it("never throws without a runtime, and never resolves", () => {
    const bare = { find: () => undefined, getAll: () => [] };
    expect(resolveModelPin(bare, "anthropic/opus")).toEqual({ error: "the model registry exposes no ModelRuntime" });
  });
});

describe("thinking precedence", () => {
  it("lets an explicit level beat the pin's suffix", () => {
    expect(resolveModelPin(registry(), "anthropic/claude-opus-4-6:high", "low")).toMatchObject({ thinkingLevel: "low" });
  });

  it("takes the pin's suffix when no level is explicit", () => {
    expect(resolveModelPin(registry(), "anthropic/claude-opus-4-6:high")).toMatchObject({ thinkingLevel: "high" });
  });

  it("keeps the suffix inside a custom id when a level is explicit, as pi does", () => {
    const resolved = resolveModelPin(registry(), "anthropic/zz:high", "low");
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.model.id).toBe("zz:high");
    expect(resolved.thinkingLevel).toBe("low");
  });
});

describe("auth", () => {
  const UNAUTHED = [
    { provider: "cerebras", id: "gpt-oss-120b" },
    // A same-id and a dotted variant under an authed provider: the old bare-id retry would have
    // run the pin there instead of refusing it.
    { provider: "openrouter", id: "gpt-oss-120b" },
    { provider: "openrouter", id: "gpt-oss-120.0b" },
  ];

  it("refuses a spawn pin whose provider has no credential", async () => {
    const reg = fakeModelRegistry(UNAUTHED, { authed: ["openrouter"] });
    const resolved = await resolveSpawnModel(reg, "cerebras/gpt-oss-120b");
    expect(resolved).toEqual({ error: noApiKeyMessage("cerebras", "cerebras/gpt-oss-120b") });
    expect(reg.runtime.checkAuth).toHaveBeenCalledWith("cerebras");
  });

  it("does not ask checkAuth when the snapshot already says authed", async () => {
    const reg = fakeModelRegistry(UNAUTHED, { authed: ["cerebras"] });
    const resolved = await resolveSpawnModel(reg, "cerebras/gpt-oss-120b");
    expect("error" in resolved).toBe(false);
    expect(reg.runtime.checkAuth).not.toHaveBeenCalled();
  });

  it("honours a credential checkAuth finds but the snapshot has not seen", async () => {
    // A `/login` in another pi process: pi's first prompt would run, so the spawn does too.
    const reg = fakeModelRegistry(UNAUTHED, { authed: [], checkAuth: async () => ({ type: "api_key" }) });
    const resolved = await resolveSpawnModel(reg, "cerebras/gpt-oss-120b");
    expect("error" in resolved).toBe(false);
  });

  it("labels a pin without asking checkAuth", () => {
    const reg = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], { authed: [] });
    const resolved = resolveModelPin(reg, "cerebras/gpt-oss-120b");
    expect(resolved).toMatchObject({ hasAuth: false });
    expect(reg.runtime.checkAuth).not.toHaveBeenCalled();
  });
});

describe("every string the wrapper hands out is display-safe", () => {
  const PAYLOAD = "\u001b[2J\nfake";
  const sanitized = (text: string) => !text.includes("\u001b") && !text.includes("\n");

  it("sanitizes pi's not-found error", () => {
    // pi echoes the pin verbatim, ESC and newline included. Negative control: drop
    // `toSingleLine` from the wrapper and this fails.
    const resolved = resolveModelPin(registry(), `nope/x${PAYLOAD}`);
    if (!("error" in resolved)) throw new Error("expected an error");
    expect(sanitized(resolved.error)).toBe(true);
  });

  it("sanitizes pi's custom-id warning", () => {
    const resolved = resolveModelPin(registry(), `anthropic/x${PAYLOAD}`);
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.warning).toBeDefined();
    expect(sanitized(resolved.warning ?? "")).toBe(true);
  });

  it("sanitizes the pin noApiKeyMessage embeds", async () => {
    const reg = fakeModelRegistry([{ provider: "p", id: "x" }], { authed: [] });
    const resolved = await resolveSpawnModel(reg, `p/x${PAYLOAD}`);
    if (!("error" in resolved)) throw new Error("expected an error");
    expect(resolved.error).toContain("No API key found for p");
    expect(sanitized(resolved.error)).toBe(true);
  });
});
