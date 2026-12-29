/**
 * An agent is asked for a report every `maxBackgroundWait` minutes, as in the CLI: also while it only waits, and over a
 * restart. When none came, the tool it runs is cut and it is asked again; its run goes on. On the built bundle a slice loads.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTask } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../dist/durable/engine.js";
import { maxBackgroundWait } from "../src/durable/run-report.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

const ASK = "Time cap: send your report";
const NOTICE = "The time cap interrupted the command";

/** pi-heartbeat's timer, as far as the engine reads it. */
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
        await target.admit(tx, { type: "input", content: "time is up", whenBusy: "followUp", requestId: "timer:" + runtime.taskId });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: (_task: any, runtime: any, context: any) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
} as any);

describe("the report an agent is asked for", () => {
  let dir: string;
  /** How the long tool ended each time. */
  let holds: string[] = [];
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;
  const extension = {
    name: "test.tools",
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
      {
        name: "hold",
        description: "Takes long.",
        direct: true,
        parameters: { type: "object", properties: { ms: { type: "number" } } },
        execute: async ({ ms }: { ms: number }, _api: any, context: any) => {
          const cut = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), ms);
            const stop = () => {
              clearTimeout(timer);
              resolve(true);
            };
            context.abortSignal?.addEventListener("abort", stop, { once: true });
          });
          holds.push(cut ? "cut" : "ended");
          return { output: [{ type: "text", text: "held" }] };
        },
      },
      {
        name: "doze",
        description: "Sleeps by itself.",
        direct: true,
        parameters: { type: "object", properties: { ms: { type: "number" } } },
        execute: async ({ ms }: { ms: number }, api: any) =>
          api.wake === undefined ? { kind: "sleep", until: api.now() + ms } : { output: [{ type: "text", text: "slept" }] },
      },
    ],
  };
  /** Parks "hold" before it runs, as an approval card does, for that many milliseconds. */
  let parks = 0;
  const beforeTool = async (asked: { name: string }, api: any, context: any) => {
    if (asked.name !== "hold" || parks === 0) return undefined;
    const until = await api.memo("until", Date.now() + parks, context);
    return Date.now() < until ? { sleep: { until } } : undefined;
  };
  /** `answers`: whether the agent sends the report it is asked for. */
  const open = async (task: string | undefined, seconds: number, answers = true) => {
    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent", "background-work.json"), JSON.stringify({ maxBackgroundWait: seconds / 60 }));
    const respond: Respond = (text) => {
      if (text === "begin") return call("Agent", { prompt: task, description: "worker", subagent_type: "general-purpose", name: "worker" });
      if (text === "time is up" && task?.includes("then")) return call("timer", { ms: 60_000 });
      if (text === "wake") return call("SendMessage", { to: "worker", message: "hold 200" });
      if (text.startsWith(ASK) || text.startsWith(NOTICE)) return answers ? call("SendMessage", { to: "@parent", message: "half done" }) : "no report";
      const [, tool, ms] = /(wait|hold|doze) (\d+)/.exec(text) ?? [];
      if (tool !== undefined) return call(tool === "wait" ? "timer" : tool, { ms: Number(ms) });
      return "all done";
    };
    const host = durableHost({ agentDir: join(dir, "agent"), builtinToolNames: ["read"] });
    bench = await openBench(dir, respond, {
      extension: { ...extension, hooks: [{ task: "pi.tool", handlers: { beforeTool } }] },
      durable: () => bench?.harness,
      gatePollMs: 50,
      rules: { host, person: async () => ({ host, cwd: dir, env: {} }) },
    } as never);
    return bench;
  };
  type Bench = Awaited<ReturnType<typeof open>>;
  const asked = (b: Bench, words: string) => b.requests.filter(({ text }) => text.startsWith(words)).length;
  const heard = async (b: Bench, words: string) => (await b.transcript(b.root)).filter((line) => line.startsWith("user") && line.includes(words));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-run-report-"));
    holds = [];
    parks = 0;
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("cuts the tool of an agent that sent none, asks again, and the run goes on to its end", async () => {
    const b = await open("hold 60000", 4);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(holds).toEqual(["cut"]);
    // The first text was never read, behind that tool: the notice stands in its place, and gets one report.
    expect(asked(b, ASK)).toBe(0);
    expect(asked(b, NOTICE)).toBe(1);
    expect(await heard(b, "half done")).toHaveLength(1);
    expect(await heard(b, 'outcome=')).toHaveLength(1);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("asks one that only waits for a timer, once in each interval, and leaves it when it reported", async () => {
    const b = await open("wait 7000", 4);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    // At 2 and 6 seconds; the timer ends it at 7.
    expect(asked(b, ASK)).toBe(2);
    expect(asked(b, NOTICE)).toBe(0);
    expect(await heard(b, "half done")).toHaveLength(2);
    const ends = await heard(b, 'outcome=');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toContain("all done");
    await sleep(2500);
    expect(asked(b, ASK)).toBe(2);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("cuts a tool that sleeps by itself too", async () => {
    const b = await open("doze 60000", 4);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(asked(b, NOTICE)).toBe(1);
    expect(await heard(b, "half done")).toHaveLength(1);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("goes on asking one that sets its next timer each time", async () => {
    // Its first message is long answered when the second timer goes: what keeps it from being done is the timer.
    const b = await open("wait 2500 then 60000", 4);
    await b.ask(b.root, "begin");
    await sleep(7500);
    expect(asked(b, ASK)).toBe(2);
    expect(await heard(b, "outcome=")).toHaveLength(0);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("leaves a call alone that waits for a person", async () => {
    parks = 4000;
    const b = await open("hold 100", 4);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(holds).toEqual(["ended"]);
    expect(asked(b, ASK)).toBe(1);
    expect(asked(b, NOTICE)).toBe(0);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("asks after a restart too", async () => {
    const before = await open("wait 5000", 6);
    await before.ask(before.root, "begin");
    await sleep(1000);
    expect(asked(before, ASK)).toBe(0);
    await before.close();
    const b = await open(undefined, 6);
    b.harness.resume();
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(asked(b, ASK)).toBe(1);
    expect(await heard(b, "half done")).toHaveLength(1);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("counts from the message that woke it, not from its first", async () => {
    const b = await open("hold 100", 4);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 5000)).toBe(true);
    await sleep(1500);
    await b.ask(b.root, "wake");
    expect(await b.quiet([b.root], 5000)).toBe(true);
    await sleep(3000);
    expect(holds).toEqual(["ended", "ended"]);
    expect(asked(b, ASK)).toBe(0);
    expect(b.reports).toEqual([]);
  }, 25_000);
});

describe("how often", () => {
  const files = new Map<string, string>();
  const warned: string[] = [];
  const host: any = {
    agentDir: () => "/home/me/.pi/agent",
    files: { read: (path: string) => files.get(path) ?? null },
    warn: (message: string) => warned.push(message),
  };
  it("is the project's, then the person's, then 30 minutes, as in the CLI", () => {
    expect(maxBackgroundWait(host, "/work")).toBe(30);
    files.set("/home/me/.pi/agent/background-work.json", '{"maxBackgroundWait": 10}');
    expect(maxBackgroundWait(host, "/work")).toBe(10);
    files.set("/work/.pi/background-work.json", '{"maxBackgroundWait": 0.5}');
    expect(maxBackgroundWait(host, "/work")).toBe(0.5);
    expect(warned).toEqual([]);
    files.set("/work/.pi/background-work.json", '{"maxBackgroundWait": 0}');
    expect(maxBackgroundWait(host, "/work")).toBe(10);
    files.set("/work/.pi/background-work.json", "{");
    expect(maxBackgroundWait(host, "/work")).toBe(10);
    expect(warned).toHaveLength(2);
  });
});
