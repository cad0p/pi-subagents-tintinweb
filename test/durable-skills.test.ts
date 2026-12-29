/**
 * The skills a helper is started with, by its task ("/skill:<name>") or its agent file: a folder's own wait for the
 * person's yes to that folder, theirs don't. On the built bundle, with real folders and the list a host brings.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersonEnv } from "../src/shared/person-files.js";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench } from "./helpers/roam-engine-bench.js";

describe("a folder's own skills", () => {
  let dir: string;
  let home: string;
  let work: string;
  let list: Record<string, boolean> | undefined;
  let bench: Awaited<ReturnType<typeof openBench>>;

  const skill = (at: string, name: string, words: string) => {
    mkdirSync(join(at, name), { recursive: true });
    writeFileSync(join(at, name, "SKILL.md"), "---\nname: " + name + "\ndescription: d\n---\n" + words + "\n");
  };
  /** Starts a helper in `cwd` and answers what it was given, and what the caller read. */
  const start = async (cwd: string, args: object) => {
    const env = new NodeExecutionEnv({ cwd }) as unknown as PersonEnv;
    const host = durableHost({ agentDir: join(home, ".pi/agent"), builtinToolNames: ["read"] });
    const trustFiles = async () => {
      if (list === undefined) throw new Error("closed");
      return { list: JSON.stringify(list), settings: null };
    };
    bench = await openBench(
      join(dir, "store"),
      (text) => (text === "begin" ? call("Agent", { description: "Works", subagent_type: "skilled", name: "worker", ...args }) : "done"),
      { durable: () => bench.harness, rules: { host, machine: async () => env, person: async () => ({ host, cwd, env: {}, trustFiles }) } } as never,
    );
    await bench.ask(bench.root, "begin");
    await bench.quiet();
    const given = bench.requests.map(({ given }) => given).find((words) => words.includes("name=\"main\"/>")) ?? "";
    const read = (await bench.transcript(bench.root)).find((line) => line.startsWith("toolResult")) ?? "";
    return { given, read };
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "pc-durable-skills-")));
    home = join(dir, "home");
    work = join(dir, "work");
    skill(join(work, ".pi/skills"), "local", "LOCAL WORDS");
    skill(join(home, ".pi/agent/skills"), "mine", "MY WORDS");
    mkdirSync(join(home, ".pi/agent/agents"), { recursive: true });
    writeFileSync(join(home, ".pi/agent/agents/skilled.md"), "---\ndescription: d\nskills: true\n---\nWork.\n");
    writeFileSync(join(home, ".pi/agent/agents/named.md"), "---\ndescription: d\nskills: local, mine\n---\nWork.\n");
    list = {};
  });
  afterEach(async () => {
    await bench.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("are read for a task that names one once the person said yes", async () => {
    list = { [work]: true };
    expect((await start(work, { prompt: "/skill:local go" })).given).toContain("LOCAL WORDS");
  });

  it("are left out before that, and the caller is told", async () => {
    const { given, read } = await start(work, { prompt: "/skill:local go" });
    expect(given).toContain("/skill:local go");
    expect(given).not.toContain("LOCAL WORDS");
    expect(read).toContain("the person hasn't said yes to the folder");
  });

  it("are left out when the list can't be read", async () => {
    list = undefined;
    expect((await start(work, { prompt: "/skill:local go" })).given).not.toContain("LOCAL WORDS");
  });

  it("are left out of what an agent file names, where the person's own still come", async () => {
    await start(work, { prompt: "go", subagent_type: "named" });
    // Its instructions, which the stand-in model isn't shown.
    const given = JSON.stringify(await bench.agentOf(await bench.conversation("worker")));
    expect(given).toContain("MY WORDS");
    expect(given).not.toContain("LOCAL WORDS");
    expect(given).toContain("the person hasn't said yes to the folder");
  });

  it("need no yes in the person's home", async () => {
    skill(join(home, ".agents/skills"), "shared", "SHARED WORDS");
    expect((await start(home, { prompt: "/skill:shared go" })).given).toContain("SHARED WORDS");
  });
});
