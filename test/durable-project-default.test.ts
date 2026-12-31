/** The model an agent starts on when its file names none, or one whose account isn't here: on the built bundle. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HostModels, ModelSettings } from "../src/shared/model-choice.js";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench } from "./helpers/roam-engine-bench.js";

let dir: string;
let bench: Awaited<ReturnType<typeof openBench>>;
const asked: unknown[] = [];
let settings: ModelSettings;
const models = (settings: ModelSettings): HostModels => ({ providerOf: (name) => (name === "faux" ? name : undefined), settings: () => settings });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pc-project-default-"));
  mkdirSync(join(dir, "agent"), { recursive: true });
  asked.length = 0;
  settings = { defaultProvider: "faux", defaultModel: "helper-model" };
  const respond = (text: string) => (text === "begin" ? call("Agent", { prompt: "do it", description: "Works", subagent_type: "general-purpose" }) : "ok");
  bench = await openBench(join(dir, "store"), respond, {
    rules: {
      host: durableHost({ agentDir: join(dir, "agent"), builtinToolNames: ["read"], shipped: () => true }),
      cwd: dir,
      models: models({}),
      modelsIn: async (conversation: string, folder: string | undefined) => {
        asked.push([conversation, folder]);
        return models(settings);
      },
    },
  } as never);
});
afterEach(async () => {
  await bench.close();
  rmSync(dir, { recursive: true, force: true });
});

it("is the default of the project its chat works in", async () => {
  await bench.ask(bench.root, "begin");
  expect(await bench.quiet()).toBe(true);
  expect(asked).toEqual([[String(bench.root.id), undefined]]);
  expect(bench.requests.some((one) => one.model === "helper-model")).toBe(true);
});

it.each([
  ["scoped_models:\n  - faux*/helper-model:max", {}, "helper-model", "runs on faux/helper-model, from the list in its file."],
  ["", { defaultProvider: "faux", defaultModel: "helper-model" }, "helper-model", "runs on faux/helper-model, from the settings."],
  ["", {}, "main-model", "runs on the model of the chat that started it."],
])("is the one its answer names when the account of a shipped file isn't here (%j, %j)", async (list, said, model, words) => {
  settings = said;
  mkdirSync(join(dir, "agent", "agents"), { recursive: true });
  writeFileSync(join(dir, "agent", "agents", "general-purpose.md"), `---\ndescription: Works\nmodel: opencode-go/flash\n${list}\n---\n`);
  await bench.ask(bench.root, "begin");
  expect(await bench.quiet()).toBe(true);
  expect(bench.requests.find((one) => one.text.includes("do it"))?.model).toBe(model);
  expect((await bench.transcript(bench.root)).join("\n")).toContain(
    "Note: general-purpose isn't on the model its file names: the OpenCode Go account isn't available here.\nNote: general-purpose " + words,
  );
});
