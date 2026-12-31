/**
 * An agent that is stopped takes everything below it with it, as in the CLI, whoever stops it, and nothing wakes it again.
 * On the built bundle a slice loads, with a stand-in for pi-heartbeat's plugin that stores its timers the same way.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

const Timer: any = defineTask<any, any, any>({
  name: "pc.timers.timer",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task: any, runtime: any, context: any) =>
      runtime.commit(() => ({ status: "sleeping", until: Math.max(task.input.dueAt, runtime.now()), checkpoint: { phase: "deliver" } }), context),
    deliver: async (_task: any, runtime: any, context: any) => {
      const target = await runtime.conversation(runtime.conversationId, context);
      await runtime.commit(async (tx: any) => {
        await target.admit(tx, { type: "input", content: "time is up", whenBusy: "steer", requestId: "pc-timers:" + runtime.taskId });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: (_task: any, runtime: any, context: any) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
} as any);
const extension = {
  name: "test.timers",
  tasks: [Timer],
  tools: [
    {
      name: "timer",
      description: "Arms a timer.",
      direct: true,
      parameters: { type: "object", properties: { ms: { type: "number" } } },
      execute: async ({ ms }: { ms: number }, api: any, context: any) => {
        await api.commit(
          (tx: any) =>
            tx.createTask(Timer, { dueAt: Date.now() + ms }, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true }),
          context,
        );
        return { output: [{ type: "text", text: "armed" }] };
      },
    },
  ],
};
const agent = (name: string, prompt: string) => ({ call: "Agent", args: { prompt, description: name, subagent_type: "lead", name } });
/** Only an agent whose file says so may start others. */
const LEAD = ["---", 'description: "Starts others."', "prompt_mode: append", "extensions: true", "allowed_subagents: all", "---", "Do the task."].join("\n") + "\n";
const WORK = "work ";

describe("a stop reaches everything below the stopped agent", () => {
  let dir: string;
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;
  let hook: ((tx: any, conversation: unknown) => Promise<void>) | undefined;
  /** What each agent's first message makes it do. */
  let plan: Record<string, any>;
  /** The open questions, by the agent's conversation. */
  const questions = new Map<string, string[]>();
  const respond: Respond = async (text) => {
    if (text.startsWith("halt ")) return call("TaskStop", { task_id: text.slice(5) });
    if (text === "who") return call("ListAgents", {});
    if (text === "again") return call("SendMessage", { to: "lead", message: "say hello" });
    const known = Object.keys(plan).find((key) => text.includes(key));
    if (known !== undefined) return plan[known];
    const ms = /work (\d+)/.exec(text)?.[1];
    if (ms !== undefined) await sleep(Number(ms));
    return "noted";
  };
  const start = async (maxConcurrent = 24) => {
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(dir, "project"), { recursive: true });
    writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ maxSubagentDepth: 5, maxConcurrent }));
    writeFileSync(join(agentDir, "agents", "lead.md"), LEAD);
    bench = await openBench(dir, respond, {
      extension,
      gatePollMs: 50,
      durable: () => bench?.harness,
      stops: (given: typeof hook) => {
        hook = given;
      },
      asks: {
        open: async (helper: string) => questions.get(helper) ?? [],
        takeBack: async (helper: string) => void questions.delete(helper),
      },
      rules: { host: durableHost({ agentDir, builtinToolNames: ["read", "bash", "codemode"] }), cwd: join(dir, "project") },
    } as never);
    return bench;
  };
  type Bench = Awaited<ReturnType<typeof start>>;
  const until = async (what: string, test: () => unknown) => {
    const end = Date.now() + 8000;
    while (!(await (async () => test())().catch(() => false))) {
      if (Date.now() > end) throw new Error("not in time: " + what + "\n" + (await bench!.transcript(bench!.root)).join("\n"));
      await sleep(20);
    }
  };
  const runs = async (b: Bench, name: string) => {
    const snapshot = await b.harness.snapshot((await import("@earendil-works/pi-durable")).LiveDoc, (await b.conversation(name)).id, BACKGROUND_CONTEXT);
    return snapshot?.run !== undefined;
  };
  const asked = (b: Bench, words: string) => until(words, () => b.requests.some(({ text }) => text.includes(words)));
  /** Pi Roam's Stop, as its patch makes it: the hook in the first commit, then the abort. */
  const mark = async (b: Bench, name: string) => {
    const { id } = await b.conversation(name);
    await b.harness.commit((tx: any) => hook!(tx, id), BACKGROUND_CONTEXT);
  };
  const press = async (b: Bench, name: string) => {
    await mark(b, name);
    await (await b.conversation(name)).abort(BACKGROUND_CONTEXT);
  };
  const heard = async (b: Bench, from: string) =>
    (await b.transcript(b.root)).filter((line) => line.startsWith("user") && line.includes('name="' + from + '"'));
  const roster = async (b: Bench) => {
    await b.ask(b.root, "who");
    return (await b.transcript(b.root)).findLast((line) => line.startsWith("toolResult"))!;
  };
  /** Nothing below `lead` asks a model any more, and the lead has reported its stop once. */
  const over = async (b: Bench, words: string, ms = 1500) => {
    await until("the report", async () => (await heard(b, "lead")).length > 0);
    const before = b.requests.length;
    await sleep(ms);
    const after = b.requests.slice(before).filter(({ given }) => !given.includes("begin"));
    expect(after.map(({ text }) => text)).toEqual([]);
    const reports = await heard(b, "lead");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(words);
    expect(await b.quiet()).toBe(true);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-stop-"));
    questions.clear();
    // The lead starts mid and waits; mid starts leaf and waits; leaf works.
    plan = {
      begin: { calls: [agent("lead", "lead it"), agent("sister", "sister " + WORK + "1200")] },
      "lead it": { calls: [agent("mid", "mid it"), agent("kid", "kid " + WORK + "900")] },
      "mid it": { calls: [agent("leaf", "leaf " + WORK + "900")] },
    };
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("a person's Stop on one that waits for its own, two levels deep, and its sister goes on", async () => {
    const b = await start();
    await b.ask(b.root, "begin");
    await asked(b, "leaf work");
    await asked(b, "kid work");
    await until("the lead rests", async () => !(await runs(b, "lead")));
    await press(b, "lead");
    await over(b, "(STOPPED BY THE USER)");
    expect(await heard(b, "sister")).toHaveLength(1);
    const list = await roster(b);
    for (const name of ["lead", "mid", "kid", "leaf"]) expect(list).toMatch(new RegExp("Name: " + name + " .*Status: stopped"));
    expect(list).toMatch(/Name: sister .*Status: completed/);
    // It can be woken again, and reports like any other.
    await b.ask(b.root, "again");
    await until("its answer", async () => (await heard(b, "lead")).length === 2);
    expect((await heard(b, "lead"))[1]).not.toContain("STOPPED");
  }, 30_000);

  it("a Stop pressed twice, on one with a timer of its own", async () => {
    const b = await start();
    plan["lead it"] = { calls: [agent("mid", "mid it"), { call: "timer", args: { ms: 60_000 } }] };
    await b.ask(b.root, "begin");
    await asked(b, "leaf work");
    await Promise.all([press(b, "lead"), press(b, "lead")]);
    await over(b, "(STOPPED BY THE USER)");
  }, 30_000);

  it("TaskStop says so, and its owner is told once", async () => {
    const b = await start();
    await b.ask(b.root, "begin");
    await asked(b, "leaf work");
    await b.ask(b.root, "halt lead");
    expect((await b.transcript(b.root)).filter((line) => line.includes('Stopped "lead (lead)"'))).toHaveLength(1);
    await over(b, "STOPPED BY YOU WITH TaskStop");
  }, 30_000);

  it("ends the timers and open questions below, and those that wait for a place", async () => {
    plan["mid it"] = { calls: [agent("leaf", "arm it"), agent("asker", "ask it")] };
    plan["arm it"] = call("timer", { ms: 1500 });
    plan["kid work"] = { calls: [agent("late", "late " + WORK + "10")] };
    const b = await start();
    await b.ask(b.root, "begin");
    await asked(b, "arm it");
    await until("the asker", async () => (await b.conversation("asker")) !== undefined);
    const asker = String((await b.conversation("asker")).id);
    questions.set(asker, ["one"]);
    await until("the timer", async () => (await b.transcript(await b.conversation("leaf"))).some((line) => line.includes("armed")));
    await press(b, "lead");
    await over(b, "(STOPPED BY THE USER)", 2500);
    expect(questions.has(asker)).toBe(false);
    expect(b.requests.some(({ text }) => text.includes("time is up"))).toBe(false);
  }, 30_000);

  it("never starts one below that still waits for a place", async () => {
    plan.begin = { calls: [agent("lead", "lead it")] };
    const b = await start(1);
    await b.ask(b.root, "begin");
    await asked(b, "lead it");
    await until("two are there", async () => Object.keys(await b.rows()).length >= 3);
    await press(b, "lead");
    await over(b, "(STOPPED BY THE USER)", 2500);
  }, 30_000);

  it("carries a stop on after the process died in the commit that made it", async () => {
    let b = await start();
    await b.ask(b.root, "begin");
    await asked(b, "leaf work");
    await until("the lead rests", async () => !(await runs(b, "lead")));
    await Promise.all([mark(b, "lead"), b.close().catch(() => undefined)]);
    b = await start();
    await over(b, "(STOPPED BY THE USER)", 2500);
    const list = await roster(b);
    for (const name of ["lead", "mid", "kid", "leaf"]) expect(list).toMatch(new RegExp("Name: " + name + " .*Status: stopped"));
  }, 30_000);
});
