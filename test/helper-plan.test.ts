/**
 * helper-plan.ts — what one `Agent` call starts, read from real agent files and settings in a folder.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost, helperPlan, type PersonRules, personRules } from "../src/shared/index.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "helper-plan-"));
  mkdirSync(join(dir, "agents"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, head: string) => writeFileSync(join(dir, "agents", name + ".md"), "---\n" + head + "\n---\nDo it well.\n");
const rules = (settings: object = {}): PersonRules => {
  writeFileSync(join(dir, "subagents.json"), JSON.stringify(settings));
  return personRules(durableHost({ agentDir: dir, builtinToolNames: ["read", "bash", "edit"] }), dir);
};
const models = { providerOf: (name: string) => (name === "go" ? "id-go" : undefined), settings: () => ({}) };

describe("what a call starts", () => {
  it("is its file's model, tools and turns", () => {
    file("worker", "description: Works\nmodel: go/flash\nthinking: max\ntools: read, bash\nmax_turns: 7");
    expect(helperPlan(rules(), { subagent_type: "worker", max_turns: 30 }, models)).toMatchObject({
      type: "worker",
      note: "",
      model: { choice: { provider: "id-go", model: "flash", thinking: "max" } },
      tools: ["read", "bash"],
      maxTurns: 7,
    });
  });

  it("takes the call's turns, and every tool of its parent, when the file names none", () => {
    file("worker", "description: Works");
    expect(helperPlan(rules(), { subagent_type: "worker", max_turns: 30 }, models)).toMatchObject({ tools: null, maxTurns: 30 });
  });

  it("is nothing when the file's model isn't here, or the file replaces the instructions", () => {
    file("gone", "description: Gone\nmodel: nowhere/big");
    file("own", "description: Own\nprompt_mode: replace");
    const now = rules();
    expect(helperPlan(now, { subagent_type: "gone" }, models)).toEqual({ refusal: expect.stringContaining("nowhere/big"), lacks: true });
    // One of the accounts here may be it: that is said, not that it isn't here.
    expect(helperPlan(now, { subagent_type: "gone" }, { ...models, unsure: () => true })).toEqual({
      refusal: 'Agent "gone" refused: its agent file names nowhere/big, and which account here is nowhere can\'t be told. Name another model in the file, or none: then the settings decide.',
      lacks: true,
    });
    expect(helperPlan(now, { subagent_type: "own" }, models)).toEqual({ refusal: expect.stringContaining("prompt_mode: replace") });
  });

  it("is on its chat's model, and says why, when the file is the host's own and its account isn't here", () => {
    file("gone", "description: Gone\nmodel: opencode-go/flash\nthinking: max\nmax_turns: 7");
    file("here", "description: Here\nmodel: go/flash");
    const shipped = readFileSync(join(dir, "agents", "gone.md"), "utf8");
    const now = () =>
      personRules(durableHost({ agentDir: dir, builtinToolNames: ["read"], shipped: (name, text) => name === "here.md" || (name === "gone.md" && text === shipped) }), dir);
    const plan = helperPlan(now(), { subagent_type: "gone" }, models);
    const why = "runs on the default model of the settings, or without one on the model of the chat that started it: the OpenCode Go account its file names isn't available here";
    expect(plan).toMatchObject({ type: "gone", note: "Note: gone " + why + ".\n", maxTurns: 7, lacks: true });
    expect(helperPlan(now(), { subagent_type: "gone" }, { ...models, unsure: () => true })).toMatchObject({ note: expect.stringContaining("which account here is the OpenCode Go one its file names can't be told") });
    if ("refusal" in plan) return;
    expect([plan.model, plan.config.model, plan.config.thinking]).toEqual([undefined, undefined, undefined]);
    // Its account is here: as before.
    expect(helperPlan(now(), { subagent_type: "here" }, models)).toMatchObject({ note: "", model: { named: { provider: "go" } } });
    // The person changed the file: their word counts.
    file("gone", "description: Gone\nmodel: opencode-go/other");
    expect(helperPlan(now(), { subagent_type: "gone" }, models)).toEqual({ refusal: expect.stringContaining("opencode-go/other"), lacks: true });
  });

  it("is the general one with a note for an unknown type, unless the person wants that refused", () => {
    expect(helperPlan(rules(), { subagent_type: "typo" }, models)).toMatchObject({
      type: "general-purpose",
      note: 'Note: Unknown agent type "typo" — using general-purpose.\n',
    });
    expect(helperPlan(rules({ fallbackSubagent: "none" }), { subagent_type: "typo" }, models)).toEqual({ refusal: expect.stringContaining("typo") });
  });

  it("keeps the person's number at once", () => {
    expect(rules({ maxConcurrent: 24 }).settings.maxConcurrent).toBe(24);
  });
});
