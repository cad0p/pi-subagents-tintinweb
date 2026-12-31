/** The model an agent starts on when its file names none: what the settings say where it was started, on the built bundle. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HostModels, ModelSettings } from "../src/shared/model-choice.js";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench } from "./helpers/roam-engine-bench.js";

let dir: string;
let bench: Awaited<ReturnType<typeof openBench>>;
const asked: unknown[] = [];
const models = (settings: ModelSettings): HostModels => ({ providerOf: (name) => (name === "faux" ? name : undefined), settings: () => settings });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pc-project-default-"));
  mkdirSync(join(dir, "agent"), { recursive: true });
  asked.length = 0;
  const respond = (text: string) => (text === "begin" ? call("Agent", { prompt: "do it", description: "Works", subagent_type: "general-purpose" }) : "ok");
  bench = await openBench(join(dir, "store"), respond, {
    rules: {
      host: durableHost({ agentDir: join(dir, "agent"), builtinToolNames: ["read"] }),
      cwd: dir,
      models: models({}),
      modelsIn: async (conversation: string, folder: string | undefined) => {
        asked.push([conversation, folder]);
        return models({ defaultProvider: "faux", defaultModel: "helper-model" });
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
