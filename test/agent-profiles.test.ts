import { describe, expect, it } from "vitest";
import { profileNamed } from "../roam/agents.ts";
import { type AgentConfig, agentProfiles, type ModelSettings } from "../src/shared/index.js";

const file = (name: string, fields: Partial<AgentConfig> = {}) => [name, { name, ...fields } as AgentConfig] as const;
const host = (settings: ModelSettings = {}) => ({
  providerOf: (name: string) => ({ "opencode-go": "id-go", anthropic: "id-claude" })[name],
  settings: () => settings,
});
const person: ModelSettings = { defaultProvider: "anthropic", defaultModel: "opus", defaultThinkingLevel: "high" };

describe("what /agent offers a chat", () => {
  it("is the person's settings, then each enabled type but the fork", () => {
    const types = new Map([file("worker", { model: "opencode-go/flash", thinking: "max" }), file("off", { enabled: false }), file("fork")]);
    expect(agentProfiles(types, host(person), true)).toEqual([
      { name: "default", model: "anthropic/opus", choice: { provider: "id-claude", model: "opus", thinking: "high" } },
      { name: "worker", model: "opencode-go/flash", choice: { provider: "id-go", model: "flash", thinking: "max" } },
    ]);
    expect(agentProfiles(types, host(person), false).map(({ name }) => name)).toEqual(["worker"]);
  });

  it("leaves the chat's model alone for a file that names none", () => {
    const types = new Map([file("plain"), file("deep", { thinking: "xhigh" })]);
    expect(agentProfiles(types, host(person), false)).toEqual([
      { name: "plain" },
      { name: "deep", thinking: "xhigh" },
    ]);
  });

  it("keeps the chat's level when neither the file nor the settings name one", () => {
    const types = new Map([file("quick", { model: "opencode-go/flash" })]);
    expect(agentProfiles(types, host(), false)).toEqual([
      { name: "quick", model: "opencode-go/flash", choice: { provider: "id-go", model: "flash", thinking: "medium" }, keepsLevel: true },
    ]);
    expect(agentProfiles(types, host(person), false)[0]).not.toHaveProperty("keepsLevel");
  });

  it("says why one can't be applied", () => {
    const types = new Map([file("gone", { model: "mistral/large" }), file("odd", { thinking: "a lot" as never }), file("both", { model: "anthropic/opus", thinking: "a lot" as never })]);
    expect(agentProfiles(types, host(), true).map(({ refusal }) => refusal)).toEqual([
      "settings name no defaultProvider/defaultModel",
      "no provider here for mistral/large",
      'no thinking level "a lot"',
      'no thinking level "a lot"',
    ]);
    // One of the accounts here may be it.
    const [gone] = agentProfiles(new Map([file("gone", { model: "mistral/large" })]), { ...host(), unsure: () => true }, false);
    expect(gone?.refusal).toBe("which account here is the one of mistral/large can't be told");
  });
});

describe("the type a person typed", () => {
  const types = [{ name: "Worker" }, { name: "worker" }, { name: "Plan" }];
  it("is the exact one, else the only one in another case", () => {
    expect(profileNamed(types, "worker")).toBe(types[1]);
    expect(profileNamed(types, "plan")).toBe(types[2]);
    expect(profileNamed(types, "WORKER")).toBeUndefined();
    expect(profileNamed(types, "pla")).toBeUndefined();
  });
});
