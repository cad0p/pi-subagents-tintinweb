/**
 * An agent with a timer armed isn't done, as in the CLI: it counts as running, takes messages, and reports once, after the
 * timer. On the built bundle a slice loads, with a stand-in for pi-heartbeat's plugin that stores its timers the same way.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTask } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;
  const open = async (agents: ReturnType<typeof agent>[]) => {
    const respond: Respond = (text) => {
      if (text === "begin") return { calls: agents };
      if (text === "who") return call("ListAgents", {});
      if (text === "tell all") return call("SendMessage", { to: "voice-*", message: "one more thing" });
      if (text === "again") return call("SendMessage", { to: "voice-timer", message: "one more thing" });
      if (text === "halt") return call("TaskStop", { task_id: "voice-timer" });
      if (text.includes("time is up")) return "after the timer";
      if (text.includes("one more thing")) return "heard you";
      const ms = /wait (\d+)/.exec(text)?.[1];
      return ms === undefined ? "hello" : call("timer", { ms: Number(ms) });
    };
    bench = await openBench(dir, respond, { extension });
    return bench;
  };
  type Bench = Awaited<ReturnType<typeof open>>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-timers-"));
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
    const { items } = await b.harness.commit((tx: any) => tx.scanTasks({ kind: "pc.timers.timer", status: "sleeping" }, 10), b.context);
    expect(items).toHaveLength(1);
    await b.harness.abortTask(items[0].id, b.context);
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
});
