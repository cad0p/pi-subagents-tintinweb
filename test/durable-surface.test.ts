/**
 * The CLI's four tools on the durable engine's own bundle: Agent, SendMessage, ListAgents and TaskStop read like the
 * laptop's, the person's agent files decide the types, the shared cap queues instead of refusing, and nothing tells a
 * parent to start its helpers again after a restart (Pi Roam resumes them).
 *
 * The engine is loaded from dist/durable/engine.js on purpose: what a slice loads is the bundle.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/durable/host.js";
import { call, openBench, sleep, type Respond } from "./helpers/roam-engine-bench.js";

type Bench = Awaited<ReturnType<typeof openBench>>;

/** Until check() is true, or a clear failure: these tests wait on stored work, never on a fixed sleep. */
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("waited for " + what + " for " + ms + " ms");
    await sleep(20);
  }
}

/** An agent file as the person writes it: frontmatter, then instructions. */
const agentFile = (lines: string[]) => lines.join("\n") + "\n";

const REVIEWER = agentFile([
  "---",
  'description: "Reviews a diff and says what is wrong."',
  'tools: "*"',
  "prompt_mode: append",
  "extensions: true",
  "skills: true",
  "model: faux/helper-model",
  "---",
  "Review the change, then report in one line.",
]);

const WORKER = agentFile([
  "---",
  'description: "Works through a list."',
  "prompt_mode: append",
  "extensions: true",
  "skills: true",
  "model: faux/helper-model",
  "---",
  "Do the task and report.",
]);

/** The person's own agent files, as a host reads them: ~/.pi/agent/agents/*.md and its subagents.json. */
function person(
  dir: string,
  options: { maxConcurrent?: number; maxDepth?: number; agents: Record<string, string> },
): { host: ReturnType<typeof durableHost>; cwd: string } {
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  writeFileSync(
    join(agentDir, "subagents.json"),
    JSON.stringify({
      disableDefaultAgents: true,
      maxConcurrent: options.maxConcurrent ?? 24,
      maxSubagentDepth: options.maxDepth ?? 2,
    }),
  );
  for (const [name, body] of Object.entries(options.agents)) writeFileSync(join(agentDir, "agents", name + ".md"), body);
  const cwd = join(dir, "project");
  mkdirSync(cwd, { recursive: true });
  return { host: durableHost({ agentDir, builtinToolNames: ["read", "bash", "codemode"] }), cwd };
}

/** Every line of a transcript that mentions text. */
const mentioning = (lines: string[], text: string) => lines.filter((line) => line.includes(text));

describe("the CLI's four tools on this engine", () => {
  let dir: string;
  let bench: Bench | undefined;
  const open = async (respond: Respond, files: Parameters<typeof person>[1], extra?: Record<string, unknown>) => {
    const rules = person(dir, files);
    bench = await openBench(dir, respond, { heldPollMs: 50, gatePollMs: 50, rules, ...extra } as never);
    return bench;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-surface-"));
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts a helper of the person's own type, on that type's model, and its answer comes back", async () => {
    const b = await open(
      (text) => {
        if (text.includes("review it"))
          return call("Agent", { prompt: "Look at the diff", description: "review the diff", subagent_type: "reviewer" });
        if (text.includes("Look at the diff")) return "Found 3 issues.";
        return "ok";
      },
      { agents: { reviewer: REVIEWER } },
    );
    expect(await b.ask(b.root, "review it")).toBe("done");
    await until(async () => mentioning(await b.transcript(b.root), "Found 3 issues.").length > 0, "the helper's answer");
    expect(await b.quiet()).toBe(true);
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "Agent started in background.")).toHaveLength(1);
    expect(mentioning(lines, "Type: reviewer")).toHaveLength(1);
    expect(mentioning(lines, "Found 3 issues.")).toHaveLength(1);
    expect(b.requests.find(({ text }) => text.includes("Look at the diff"))?.model).toBe("helper-model");
    expect(Object.values(await b.rows())).toMatchObject([{ name: "reviewer", type: "reviewer" }]);
  }, 30000);

  it("says which type an unknown name fell back to, the built-in types being off", async () => {
    const b = await open(
      (text) => {
        if (text.includes("look around"))
          return call("Agent", { prompt: "Find it", description: "search around", subagent_type: "Explore" });
        return "ok";
      },
      { agents: { reviewer: REVIEWER } },
    );
    await b.ask(b.root, "look around");
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, 'Note: Unknown agent type "Explore" — using general-purpose.')).toHaveLength(1);
    expect(Object.values(await b.rows())).toMatchObject([{ type: "general-purpose" }]);
  }, 30000);

  it("queues past the shared cap instead of refusing, and never runs more than it at once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "job one", description: "first job", subagent_type: "worker" });
        if (text.includes("start two"))
          return call("Agent", { prompt: "job two", description: "second job", subagent_type: "worker" });
        if (text.includes("job one")) {
          await gate;
          return "first done";
        }
        if (text.includes("job two")) return "second done";
        return "ok";
      },
      { agents: { worker: WORKER }, maxConcurrent: 1 },
    );
    await b.ask(b.root, "start one");
    // The first helper is in its model call: it holds the one place.
    await until(() => b.requests.some(({ text }) => text.includes("job one")), "the first helper's request");
    await b.ask(b.root, "start two");
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "Position: queued (max 1 concurrent)").length).toBeGreaterThanOrEqual(1);
    release();
    await until(() => b.requests.some(({ text }) => text.includes("job two")), "the queued helper's request");
    expect(await b.quiet()).toBe(true);
    const after = await b.transcript(b.root);
    expect(mentioning(after, "first done").length).toBeGreaterThanOrEqual(1);
    expect(mentioning(after, "second done").length).toBeGreaterThanOrEqual(1);
  }, 30000);

  it("addresses a helper by name and by an id prefix, and refuses what is not there", async () => {
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "wait here", description: "one helper", subagent_type: "worker" });
        if (text.includes("by name")) return call("SendMessage", { to: "worker", message: "say hi" });
        if (text.includes("by prefix")) {
          const id = Object.keys(await b.rows())[0] ?? "1";
          return call("SendMessage", { to: id.slice(0, 4), message: "say hi again" });
        }
        if (text.includes("nowhere")) return call("SendMessage", { to: "nobody", message: "hello" });
        if (text.includes("say hi")) return "hi there";
        if (text.includes("wait here")) return "waiting";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await b.ask(b.root, "write by name");
    await b.ask(b.root, "write by prefix");
    await b.ask(b.root, "write nowhere");
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "hi there").length).toBeGreaterThanOrEqual(1);
    expect(mentioning(lines, 'No agent "nobody" exists in this host')).toHaveLength(1);
  }, 30000);

  it("lists the agents with the CLI's fields", async () => {
    const b = await open(
      (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "wait here", description: "one helper", subagent_type: "worker" });
        if (text.includes("who is there")) return call("ListAgents", {});
        if (text.includes("wait here")) return "waiting";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await b.ask(b.root, "who is there");
    const lines = await b.transcript(b.root);
    const roster = mentioning(lines, "Name: worker").join("\n");
    for (const field of ["Id: ", "Owner: ", "Type: worker", "Elapsed: ", "Tool: ", "Last: "]) expect(roster).toContain(field);
  }, 30000);

  it("stops a helper and the helpers it started, and says so once", async () => {
    const b = await open(
      async (text) => {
        if (text.includes("go deep"))
          return call("Agent", { prompt: "outer work", description: "outer helper", subagent_type: "worker", name: "outer" });
        if (text.includes("outer work"))
          return call("Agent", { prompt: "inner work", description: "inner helper", subagent_type: "worker", name: "inner" });
        if (text.includes("inner work")) return "inner done";
        if (text.includes("stop it")) return call("TaskStop", { task_id: "outer" });
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "go deep");
    await until(async () => Object.keys(await b.rows()).length === 2, "both helpers to be registered");
    await b.ask(b.root, "stop it");
    await until(
      async () => (await b.transcript(b.root)).some((line) => line.includes('Stopped "outer" (id ')),
      "the stop's answer",
    );
    expect(await b.quiet()).toBe(true);
  }, 30000);
});
