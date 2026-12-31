import { describe, expect, it } from "vitest";
import { withProjectSettings } from "../dist/durable/profile-rules.js";
import type { AgentConfig } from "../src/shared/index.js";
import { type ModelSettings, modelChoice, modelSettingsOf } from "../src/shared/model-choice.js";
import { modelGoneText, modelMissingText } from "../src/shared/tool-texts.js";

const helper = (fields: Partial<AgentConfig>) => ({ name: "worker", ...fields }) as AgentConfig;
const roam = (settings: ModelSettings = {}) => ({
  providerOf: (name: string) => ({ "opencode-go": "id-go", anthropic: "id-claude" })[name],
  settings: () => settings,
});
const person: ModelSettings = { defaultProvider: "anthropic", defaultModel: "opus", defaultThinkingLevel: "high" };

describe("the model a helper starts on", () => {
  it("is the one its file names, under the host's own provider id", () => {
    expect(modelChoice(helper({ model: "opencode-go/flash", thinking: "max" }), roam(person))).toMatchObject({
      choice: { provider: "id-go", model: "flash", thinking: "max" },
    });
  });

  it("takes the level from the file, then the model's suffix, then the person's settings, then medium", () => {
    const level = (fields: Partial<AgentConfig>, settings: ModelSettings) => {
      const made = modelChoice(helper(fields), roam(settings));
      return made !== undefined && "choice" in made ? made.choice : undefined;
    };
    expect(level({ model: "anthropic/opus:low", thinking: "max" }, person)?.thinking).toBe("max");
    expect(level({ model: "anthropic/opus:low" }, person)).toEqual({ provider: "id-claude", model: "opus", thinking: "low" });
    expect(level({ model: "anthropic/opus" }, { ...person, modelThinkingLevels: { "anthropic/opus": "xhigh" } })?.thinking).toBe("xhigh");
    expect(level({ model: "anthropic/opus" }, person)?.thinking).toBe("high");
    expect(level({ model: "anthropic/opus" }, {})?.thinking).toBe("medium");
    expect(level({ model: "anthropic/llama:free" }, person)?.model).toBe("llama:free");
  });

  it("is the person's default when the file names none, and the chat's own for a fork", () => {
    expect(modelChoice(helper({}), roam(person))).toMatchObject({ choice: { provider: "id-claude", model: "opus", thinking: "high" } });
    expect(modelChoice(helper({ name: "fork" }), roam(person))).toBeUndefined();
    // Its provider has no key here: for the caller to refuse, never the chat's own.
    expect(modelChoice(helper({}), roam({ ...person, defaultProvider: "gone" }))).toEqual({ missing: { provider: "gone", model: "opus" }, by: "settings" });
    expect(modelChoice(helper({}), roam())).toBeUndefined();
  });

  it("is the first model of the list that applies when the person's default isn't on it", () => {
    const choice = (fields: Partial<AgentConfig>, settings: ModelSettings) => {
      const made = modelChoice(helper(fields), roam(settings));
      return made !== undefined && "choice" in made ? made.choice : undefined;
    };
    const go = { provider: "id-go", model: "flash", thinking: "low" };
    expect(choice({ scopedModels: ["gone/one", "opencode-go*/flash:low", "anthropic/sonnet"] }, person)).toEqual(go);
    expect(choice({ scopedModels: ["opencode-go/flash:low", "anth*/op*:max"] }, person)).toEqual({ provider: "id-claude", model: "opus", thinking: "max" });
    expect(choice({}, { ...person, enabledModels: ["opencode-go/flash:low"] })).toEqual(go);
    expect(choice({ scopedModels: false }, { ...person, enabledModels: ["opencode-go/flash:low"] })?.model).toBe("opus");
  });

  it("is the next of the list when the one the settings name isn't there, and never one they don't name", () => {
    const there = (settings: ModelSettings, ...models: string[]) => modelChoice(helper({}), { ...roam(settings), has: (id, model) => models.includes(`${id}/${model}`) });
    const listed = { ...person, enabledModels: ["anthropic/opus:high", "anthropic/typo", "opencode-go/flash:low"] };
    expect(there(listed, "id-claude/opus", "id-go/flash")).toEqual({ choice: { provider: "id-claude", model: "opus", thinking: "high" }, named: { provider: "anthropic", model: "opus", thinking: "high" }, by: "settings" });
    expect(there(listed, "id-go/flash", "id-claude/sonnet")).toMatchObject({ choice: { provider: "id-go", model: "flash", thinking: "low" }, gone: { provider: "anthropic", model: "opus" } });
    // Nothing of the list is there, or there is no list: the first stays, for the host to refuse.
    expect(there(listed, "id-claude/sonnet")).toMatchObject({ choice: { provider: "id-claude", model: "opus" } });
    expect(there(listed, "id-claude/sonnet")).not.toHaveProperty("gone");
    expect(there(person, "id-claude/sonnet")).toMatchObject({ choice: { provider: "id-claude", model: "opus" } });
    // A default whose provider has no key here gives way too, also when nobody can say which models there are.
    const noKey = { defaultProvider: "mistral", defaultModel: "large", enabledModels: ["mistral/large", "opencode-go/flash"] };
    expect(modelChoice(helper({}), roam(noKey))).toMatchObject({ choice: { provider: "id-go", model: "flash" }, gone: { provider: "mistral", model: "large" } });
    // So does an entry that isn't the default, for a list of the settings and for one of the agent's file.
    const list = ["mistral/large", "opencode-go/flash"];
    const next = { choice: { provider: "id-go", model: "flash" }, gone: { provider: "mistral", model: "large" } };
    expect(modelChoice(helper({}), roam({ enabledModels: list }))).toMatchObject({ ...next, by: "settings" });
    expect(modelChoice(helper({}), roam({ ...person, enabledModels: list }))).toMatchObject({ ...next, by: "settings" });
    expect(modelChoice(helper({ scopedModels: list }), roam(person))).toMatchObject({ ...next, by: "agent file" });
    // With none of the list here it is the default, and with no default here nothing: the caller refuses.
    expect(modelChoice(helper({}), roam({ ...person, enabledModels: ["mistral/large"] }))).toMatchObject({ choice: { provider: "id-claude", model: "opus" }, gone: { provider: "mistral", model: "large" } });
    for (const enabledModels of [undefined, [], ["mistral/large"], ["mistral/large", "groq/fast"]])
      expect(modelChoice(helper({}), roam({ ...noKey, enabledModels }))).toEqual({ missing: { provider: "mistral", model: "large" }, by: "settings" });
    // An account here may be the one that is named: nobody can say that it has no key.
    const maybe = (settings: ModelSettings) => modelChoice(helper({}), { ...roam(settings), unsure: (name: string) => name === "mistral" });
    expect(maybe({ ...noKey, enabledModels: [] })).toEqual({ missing: { provider: "mistral", model: "large" }, by: "settings", unsure: true });
    expect(maybe({ enabledModels: ["groq/fast", "mistral/large"] })).toMatchObject({ missing: { provider: "mistral", model: "large" }, unsure: true });
    expect(maybe(noKey)).toMatchObject({ ...next, goneUnsure: true });
    expect(modelChoice(helper({}), roam(noKey))).not.toHaveProperty("goneUnsure");
    expect(modelChoice(helper({ model: "mistral/large" }), { ...roam(), unsure: () => true })).toEqual({ missing: { provider: "mistral", model: "large" }, by: "agent file", unsure: true });
    // What can't be read here is passed over: a pattern or a bare word of a provider that isn't here.
    expect(modelChoice(helper({}), roam({ enabledModels: ["mistral/*", "mis*/large", "*/x", "large", "opencode-go/flash"] }))).not.toHaveProperty("gone");
    // A model the agent's own file names stays as it is.
    expect(modelChoice(helper({ model: "anthropic/typo" }), { ...roam(listed), has: () => false })).toMatchObject({ choice: { model: "typo" } });
  });

  it("is missing, in the file's own words, when no provider here has that name", () => {
    expect(modelChoice(helper({ model: "mistral/large" }), roam(person))).toEqual({ missing: { provider: "mistral", model: "large" }, by: "agent file" });
  });

  it("is named on one line in what an agent reads, with who names it", () => {
    expect(modelMissingText("x", { provider: "a\nb", model: "c\nd" }, "settings")).toBe('Agent "x" refused: a b/c d, the model the settings name, isn\'t available here. Connect an account that serves it, or change the model in the settings.');
    expect(modelMissingText("x", { provider: "mistral", model: "large" }, "settings", true)).toContain("there is no key for mistral");
    expect(modelGoneText({ provider: "mistral", model: "la\nrge" }, { provider: "go", model: "flash" }, "agent file")).toBe("its agent file names mistral/la rge, which isn't available here. It runs on go/flash, the next one that is.");
    expect(modelGoneText({ provider: "mistral", model: "large" }, { provider: "go", model: "flash" }, "settings", true)).toBe("the settings name mistral/large, and which account here is mistral can't be told. It runs on go/flash, the next one that is.");
  });

  it("is the file's own words on a host that names providers as the person does", () => {
    expect(modelChoice(helper({ model: "anthropic-2/opus" }), undefined)).toMatchObject({ choice: { provider: "anthropic-2", model: "opus" } });
    expect(modelChoice(helper({}), undefined)).toBeUndefined();
  });
});

describe("the settings a new chat starts on", () => {
  it("are the person's, with what the project's file says over them", () => {
    const own = { ...person, enabledModels: ["anthropic/opus"], modelThinkingLevels: { "anthropic/opus": "low", "opencode-go/flash": "off" } };
    const project = { defaultProvider: "opencode-go", defaultModel: "flash", modelThinkingLevels: { "opencode-go/flash": "max" }, enabledModels: ["opencode-go/flash"] };
    expect(withProjectSettings(own, project)).toEqual({ ...own, ...project, modelThinkingLevels: { "anthropic/opus": "low", "opencode-go/flash": "max" } });
    // Key by key, as pi merges the two files.
    expect(withProjectSettings(own, { defaultModel: "sonnet", defaultThinkingLevel: "max" })).toEqual({ ...own, defaultModel: "sonnet", defaultThinkingLevel: "max" });
    expect(withProjectSettings(own, { enabledModels: [] })).toEqual({ ...own, enabledModels: [] });
    expect(withProjectSettings(own, undefined)).toBe(own);
  });

  it("start a helper on the project's default only when it is on the list that counts", () => {
    const own = { ...person, enabledModels: ["anthropic/opus"] };
    const project = { defaultProvider: "opencode-go", defaultModel: "flash" };
    expect(modelChoice(helper({}), roam(withProjectSettings(own, project)))).toMatchObject({ choice: { provider: "id-claude", model: "opus" } });
    expect(modelChoice(helper({}), roam(withProjectSettings(own, { ...project, enabledModels: ["opencode-go/*"] })))).toMatchObject({ choice: { provider: "id-go", model: "flash" } });
  });

  it("leave out what pi would not take", () => {
    expect(modelSettingsOf({ defaultProvider: "anthropic", defaultModel: "", defaultThinkingLevel: "huge", modelThinkingLevels: { "a/b": "high", "a/c": 3 }, enabledModels: ["a/b", 4, ""], theme: "dark" })).toEqual({
      defaultProvider: "anthropic",
      modelThinkingLevels: { "a/b": "high" },
      enabledModels: ["a/b"],
    });
  });
});
