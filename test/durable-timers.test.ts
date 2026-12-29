/**
 * An agent with a timer armed isn't done, as in the CLI: it counts as running, takes messages, and reports once, after the
 * timer. One that runs again, by its timer or by a message, waits for a place like a new one, and
 * the chat's agents share one limit. On the built bundle a slice loads, with a stand-in for pi-heartbeat's plugin that stores its timers the same way.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost, onTimers } from "../dist/durable/engine.js";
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
        await target.admit(tx, { type: "input", content: "time is up", whenBusy: "followUp", requestId: "timer:" + runtime.taskId });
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
            tx.createTask(
              Timer,
              { dueAt: Date.now() + ms },
              { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
            ),
          context,
        );
        return { output: [{ type: "text", text: "armed" }] };
      },
    },
  ],
};
const agent = (name: string, prompt: string) => ({
  call: "Agent",
  args: { prompt, description: name, subagent_type: "general-purpose", name },
});

describe("an agent that waits for a timer", () => {
  let dir: string;
  /** How many of the model's "work" answers are under way, and the most there were at once. */
  let works = 0;
  let most = 0;
  /** The most "work" answers that were under way when a "say hello" came. */
  let beside = 0;
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;
  /** What the engine last said a helper rests for, by its conversation. */
  const rests = new Map<string, string | undefined>();
  const limitTo = (maxConcurrent: number) => {
    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent", "subagents.json"), JSON.stringify({ maxConcurrent }));
  };
  /** `limit`: how many may work at once. */
  const open = async (agents: ReturnType<typeof agent>[], limit?: number) => {
    const respond: Respond = async (text) => {
      if (text === "begin") return { calls: agents };
      if (text === "who") return call("ListAgents", {});
      if (text === "tell all") return call("SendMessage", { to: "voice-*", message: "one more thing" });
      if (text === "again") return call("SendMessage", { to: "voice-timer", message: "one more thing" });
      if (text === "wake") return call("SendMessage", { to: "voice-done", message: "one more thing" });
      if (text === "more") return { calls: [agent("voice-late", "say hello")] };
      const kids = /start (\w+)-kids/.exec(text)?.[1];
      if (kids !== undefined) return { calls: [agent(kids + "-kid", "work 300"), agent(kids + "-kid-too", "work 300")] };
      if (text === "halt") return call("TaskStop", { task_id: "voice-timer" });
      if (text.includes("say hello")) beside = Math.max(beside, works);
      if (text.includes("time is up")) return "after the timer";
      if (text.includes("one more thing")) return "heard you";
      const busy = /work (\d+)/.exec(text)?.[1];
      if (busy !== undefined) {
        most = Math.max(most, ++works);
        await sleep(Number(busy));
        works--;
      }
      const ms = /wait (\d+)/.exec(text)?.[1];
      return ms === undefined ? "hello" : call("timer", { ms: Number(ms) });
    };
    if (limit !== undefined) limitTo(limit);
    const host = durableHost({ agentDir: join(dir, "agent"), builtinToolNames: ["read"] });
    const more = limit === undefined ? {} : { durable: () => bench?.harness, gatePollMs: 50, waits: (helper: string, on?: string) => void rests.set(helper, on), rules: { host, person: async () => ({ host, cwd: dir, env: {} }) } };
    bench = await openBench(dir, respond, { extension, ...more } as never);
    return bench;
  };
  type Bench = Awaited<ReturnType<typeof open>>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-timers-"));
    rests.clear();
    works = most = beside = 0;
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Until `helper`'s first run is over and its timer is armed. */
  const waits = async (b: Bench, helper: string) => {
    const end = Date.now() + 5000;
    for (;;) {
      const read = await b.conversation(helper).then(b.transcript, () => []);
      if (read.at(-1) === "assistant: ok") return;
      if (Date.now() > end) throw new Error(helper + " armed no timer: " + read.join(" | "));
      await sleep(20);
    }
  };
  /** What the chat's tool said last. */
  const said = async (b: Bench, asked: string) => {
    await b.ask(b.root, asked);
    return (await b.transcript(b.root)).findLast((line) => line.startsWith("toolResult"))!;
  };
  const reportsOf = async (b: Bench, helper: string) =>
    (await b.transcript(b.root)).filter((line) => line.startsWith("user") && line.includes('name="' + helper + '"'));

  it("counts as running, gets a message sent to all, and reports once, after its timer", async () => {
    const b = await open([agent("voice-timer", "wait 4000"), agent("voice-done", "say hello")]);
    await b.ask(b.root, "begin");
    await waits(b, "voice-timer");
    await b.delivered(1);
    const list = await said(b, "who");
    expect(list).toMatch(/voice-timer.*Status: running/);
    expect(list).toMatch(/voice-done.*Status: completed/);
    const sent = await said(b, "tell all");
    expect(sent).toContain("Sent to 1 agent");
    expect(sent).toContain("voice-timer");
    await sleep(700);
    expect((await b.transcript(await b.conversation("voice-timer"))).join()).toContain("heard you");
    expect(await reportsOf(b, "voice-timer")).toEqual([]);
    expect(await b.quiet([b.root], 12_000)).toBe(true);
    const reports = await reportsOf(b, "voice-timer");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("after the timer");
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: completed/);
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("does the same when the host restarts while it waits", async () => {
    const before = await open([agent("voice-timer", "wait 4000")]);
    await before.ask(before.root, "begin");
    await waits(before, "voice-timer");
    await before.close();
    const b = await open([]);
    b.harness.resume();
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: running/);
    expect(await reportsOf(b, "voice-timer")).toEqual([]);
    expect(await b.quiet([b.root], 12_000)).toBe(true);
    const reports = await reportsOf(b, "voice-timer");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("after the timer");
  }, 25_000);

  it("reports when it is stopped, reads as stopped, and is one like any other after its next message", async () => {
    const b = await open([agent("voice-timer", "wait 60000")]);
    await b.ask(b.root, "begin");
    await waits(b, "voice-timer");
    expect(await said(b, "halt")).toContain("the stop was accepted");
    // This bench gives the engine no way to end a stored task; Pi Roam's harness does.
    const { items } = await b.harness.commit((tx: any) => tx.scanTasks({ kind: "pc.timers.timer" }, 10), b.context);
    const armed = items.filter(({ state }: any) => state.status !== "terminal");
    expect(armed).toHaveLength(1);
    await b.harness.abortTask(armed[0].id, b.context);
    expect(await b.quiet()).toBe(true);
    const reports = await reportsOf(b, "voice-timer");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("Agent stopped");
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: stopped/);
    await b.ask(b.root, "again");
    expect(await b.quiet()).toBe(true);
    expect((await reportsOf(b, "voice-timer")).at(-1)).toContain("Agent completed");
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: completed/);
  }, 25_000);

  it("gives its place free: one more agent starts while as many as may run wait", async () => {
    const waiting = Array.from({ length: 12 }, (_, at) => agent("waits-" + at, "wait 60000"));
    const b = await open([...waiting, agent("voice-late", "say hello")]);
    await b.ask(b.root, "begin");
    const end = Date.now() + 15_000;
    while ((await reportsOf(b, "voice-late")).length === 0 && Date.now() < end) await sleep(50);
    expect(await reportsOf(b, "voice-late")).toHaveLength(1);
    expect((await said(b, "who")).match(/waits-\d+ .*Status: running/g)).toHaveLength(12);
  }, 25_000);

  /** Until `helper` is listed as `status`. */
  const listed = async (b: Bench, helper: string, status: string) => {
    const end = Date.now() + 8000;
    const wanted = new RegExp(helper + ".*Status: " + status);
    while (!wanted.test(await said(b, "who"))) {
      if (Date.now() > end) throw new Error(helper + " never read " + status);
      await sleep(50);
    }
  };
  /** Until the chat has a report of `helper`. */
  const reported = async (b: Bench, helper: string) => {
    const end = Date.now() + 8000;
    while ((await reportsOf(b, helper)).length === 0) {
      if (Date.now() > end) throw new Error(helper + " never reported");
      await sleep(20);
    }
  };
  /** The place of each text among the helpers' requests. */
  const orderOf = (b: Bench, ...texts: string[]) => texts.map((text) => b.requests.findIndex((request) => request.text.includes(text)));

  it("waits in line for a place when its timer fires while as many as may run work", async () => {
    const b = await open([agent("voice-timer", "wait 1500"), agent("voice-long", "work 4000"), agent("voice-next", "say hello")], 1);
    await b.ask(b.root, "begin");
    await waits(b, "voice-timer");
    await listed(b, "voice-timer", "queued");
    expect(orderOf(b, "time is up")).toEqual([-1]);
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    const order = orderOf(b, "work 4000", "say hello", "time is up");
    expect(order).toEqual(order.toSorted((one, other) => one - other));
    const reports = await reportsOf(b, "voice-timer");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("after the timer");
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("waits for a place too when the limit was lowered while its timer ran, and nobody new started", async () => {
    // The timer's agent is the last to start, so nobody is let in, and counted, after its turn.
    const b = await open([agent("voice-long", "work 4000"), agent("voice-timer", "wait 1500")], 2);
    await b.ask(b.root, "begin");
    await waits(b, "voice-timer");
    limitTo(1);
    await listed(b, "voice-timer", "queued");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    const lines = (await b.transcript(b.root)).filter((line) => line.startsWith("user") && line.includes('name="voice-'));
    expect(lines.map((line) => /name="(voice-\w+)"/.exec(line)![1])).toEqual(["voice-long", "voice-timer"]);
  }, 25_000);

  it("is stopped while it waits for that place: its owner is told, and the model isn't asked", async () => {
    const b = await open([agent("voice-timer", "wait 1500"), agent("voice-long", "work 4000")], 1);
    await b.ask(b.root, "begin");
    await waits(b, "voice-timer");
    await listed(b, "voice-timer", "queued");
    expect(await said(b, "halt")).toContain("the stop was accepted");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    const reports = await reportsOf(b, "voice-timer");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("Agent stopped");
    expect(orderOf(b, "time is up")).toEqual([-1]);
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: stopped/);
  }, 25_000);

  it("waits in line for a place when a message wakes it after its report", async () => {
    const b = await open([agent("voice-done", "say hello"), agent("voice-long", "work 4000")], 1);
    await b.ask(b.root, "begin");
    await reported(b, "voice-done");
    expect(await said(b, "wake")).toContain("had finished; resumed it");
    await listed(b, "voice-done", "queued");
    expect(orderOf(b, "one more thing")).toEqual([-1]);
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(await reportsOf(b, "voice-long")).toHaveLength(1);
    const reports = await reportsOf(b, "voice-done");
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain("heard you");
    const lines = await b.transcript(b.root);
    expect(lines.indexOf(reports[1]!)).toBeGreaterThan(lines.findIndex((line) => line.startsWith("user") && line.includes('name="voice-long"')));
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("takes a place again when a person writes to it: a new one waits", async () => {
    const b = await open([agent("voice-done", "say hello")], 1);
    await b.ask(b.root, "begin");
    await reported(b, "voice-done");
    const asked = b.ask(await b.conversation("voice-done"), "work 4000");
    await listed(b, "voice-done", "running");
    expect(await said(b, "more")).toContain("Position: queued");
    await asked;
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect(await reportsOf(b, "voice-late")).toHaveLength(1);
  }, 25_000);

  it("leaves its place at the end of a run a person started: under a lowered limit its next run waits", async () => {
    // Nobody waits for a place in between, so nobody counts. It is the last one, so a count would be over before it.
    const b = await open([agent("voice-long", "work 5000"), agent("voice-long-too", "work 5000"), agent("voice-done", "say hello")], 3);
    await b.ask(b.root, "begin");
    await reported(b, "voice-done");
    await b.ask(await b.conversation("voice-done"), "say hello again");
    limitTo(1);
    expect(await said(b, "wake")).toContain("had finished; resumed it");
    await listed(b, "voice-done", "queued");
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    expect((await reportsOf(b, "voice-done")).at(-1)).toContain("heard you");
    expect(b.reports).toEqual([]);
  }, 25_000);

  it("keeps its place from one message of a person to the next", async () => {
    const b = await open([agent("voice-done", "say hello")], 1);
    await b.ask(b.root, "begin");
    await reported(b, "voice-done");
    const helper = await b.conversation("voice-done");
    const both = [b.ask(helper, "work 1500"), sleep(300).then(() => helper.submit({ type: "input", content: "work 1500", whenBusy: "followUp" }, BACKGROUND_CONTEXT)).then((sent: any) => sent.wait(BACKGROUND_CONTEXT))];
    await sleep(600);
    expect(await said(b, "more")).toContain("Position: queued");
    await Promise.all(both);
    expect(await b.quiet([b.root], 15_000)).toBe(true);
    const order = b.requests.map(({ text }) => (text === "work 1500" ? "work" : text.includes("say hello") ? "hello" : "")).filter(Boolean);
    expect(order).toEqual(["hello", "work", "work", "hello"]);
    expect(await reportsOf(b, "voice-late")).toHaveLength(1);
    expect(beside).toBe(0);
  }, 25_000);

  it("says it waits for its timer, also when a person's message armed it, and after a restart", async () => {
    const b = await open([agent("voice-done", "say hello")], 4);
    await b.ask(b.root, "begin");
    await reported(b, "voice-done");
    const helper = await b.conversation("voice-done");
    const id = String(helper.id);
    const until = async (on: string | undefined) => {
      const end = Date.now() + 5000;
      while (rests.get(id) !== on) {
        if (Date.now() > end) throw new Error("rests for " + rests.get(id) + ", not " + on);
        await sleep(20);
      }
    };
    await b.ask(helper, "wait 1500");
    await until("timer");
    await until(undefined);
    await b.ask(helper, "wait 60000");
    await until("timer");
    await b.close();
    const again = await open([], 4);
    expect(await onTimers(again.harness, BACKGROUND_CONTEXT)).toEqual([id]);
  }, 25_000);

  it("has one limit for the whole chat, and an agent that waits for its own agents leaves its place to them", async () => {
    mkdirSync(join(dir, "agent", "agents"), { recursive: true });
    writeFileSync(join(dir, "agent", "agents", "lead.md"), "---\ndescription: starts agents\nallowed_subagents: all\n---\nYou lead.\n");
    const lead = (name: string) => ({ call: "Agent", args: { prompt: "start " + name + "-kids", description: name, subagent_type: "lead", name } });
    const b = await open([lead("red"), lead("blue"), agent("voice-long", "work 1500")], 2);
    await b.ask(b.root, "begin");
    expect(await b.quiet([b.root], 25_000)).toBe(true);
    expect(b.requests.filter(({ text }) => text.includes("work 300"))).toHaveLength(4);
    // A limit for each lead would let its two work beside the other's. Leads that kept their places would let theirs go first.
    expect(most).toBe(2);
    const before = b.requests.slice(0, orderOf(b, "work 1500")[0]).filter(({ text }) => text.includes("work 300"));
    expect(before.length).toBeLessThan(2);
    for (const name of ["red", "blue"]) expect(await reportsOf(b, name)).toHaveLength(1);
    expect(b.reports).toEqual([]);
  }, 35_000);

  it("has that limit over a chat and its branches, as the CLI has one for a session", async () => {
    const b = await open([agent("voice-long", "work 2000")], 1);
    await b.ask(b.root, "begin");
    const branch = await b.thread();
    await b.ask(branch, "more");
    expect((await b.transcript(branch)).findLast((line) => line.startsWith("toolResult"))).toContain("Position: queued");
    expect(await b.quiet([b.root, branch], 15_000)).toBe(true);
    const order = orderOf(b, "work 2000", "say hello");
    expect(order[0]).toBeGreaterThanOrEqual(0);
    expect(order[1]).toBeGreaterThan(order[0]!);
  }, 25_000);

  it("still waits for that place after a restart", async () => {
    const before = await open([agent("voice-timer", "wait 1500"), agent("voice-long", "work 4000")], 1);
    await before.ask(before.root, "begin");
    await waits(before, "voice-timer");
    await listed(before, "voice-timer", "queued");
    await before.close();
    const b = await open([], 1);
    b.harness.resume();
    expect(await said(b, "who")).toMatch(/voice-timer.*Status: queued/);
    expect(await b.quiet([b.root], 20_000)).toBe(true);
    const order = orderOf(b, "work 4000", "time is up");
    expect(order[0]).toBeGreaterThanOrEqual(0);
    expect(order[1]).toBeGreaterThan(order[0]!);
    expect(await reportsOf(b, "voice-timer")).toHaveLength(1);
  }, 35_000);
});
