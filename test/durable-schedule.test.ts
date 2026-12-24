/**
 * The Agent tool's `schedule` on the durable engine: the job starts its agent at its time, in the chat that made it,
 * goes on after a restart, and is listed and cancelled by the tools a model has. The formats are the CLI's
 * (`shared/schedule.ts`, tried in schedule.test.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { nextRunAfter } from "../src/shared/schedule.js";
import { call, openBench, type Respond } from "./helpers/roam-engine-bench.js";

describe("schedule on this engine", { timeout: 40_000 }, () => {
  let dir: string;
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pc-durable-schedule-"));
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const open = async (respond: Respond) => {
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    const worker = ["---", 'description: "Works."', "prompt_mode: append", "model: faux/helper-model", "---", "Do it."];
    writeFileSync(join(agentDir, "agents", "worker.md"), worker.join("\n") + "\n");
    bench = await openBench(join(dir, "store"), respond, {
      rules: { host: durableHost({ agentDir, builtinToolNames: ["read"] }), cwd: dir },
    } as never);
    return bench;
  };
  const said = async () => (await bench!.transcript(bench!.root)).join("\n");
  /** Waits until `check` holds; the schedules here are a second or two. */
  const until = async (check: () => Promise<boolean>) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) if (await check()) return true;
    return false;
  };
  const started = async () => Object.keys(await bench!.rows()).length;
  const later = (schedule: string, more: object = {}) =>
    call("Agent", { prompt: "do the round", description: "The round", subagent_type: "worker", schedule, ...more });

  it("starts a one-shot's agent once, at its time, and its answer comes to the chat", async () => {
    const b = await open((text) => (text === "begin" ? later("+1s") : text.includes("do the round") ? "round done" : "ok"));
    await b.ask(b.root, "begin");
    expect(await said()).toMatch(/Scheduled "The round" \(id: job-\w+, type: once\)\. Next run: .*Z\./);
    expect(await until(async () => (await said()).includes("round done"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await started()).toBe(1);
  });

  it("lists an interval job, goes on with it after a restart, and cancels it by its name", async () => {
    const respond: Respond = (text) => {
      if (text === "begin") return later("2s");
      if (text === "list") return call("ListAgents", {});
      if (text === "cancel") return call("TaskStop", { task_id: "The round" });
      return "ok";
    };
    let b = await open(respond);
    await b.ask(b.root, "begin");
    await b.close();
    b = await open(respond);
    // What a host does once it's up, with no chat open: stored tasks that are due run.
    b.harness.resume();
    expect(await until(async () => (await started()) >= 3)).toBe(true);
    // Its earlier runs are put away: the list holds the newest, and one more when that had only just answered.
    expect(Object.values(await b.rows()).filter((row) => row.archived !== true).length).toBeLessThan(3);
    await b.ask(b.root, "list");
    expect(await said()).toMatch(/Scheduled: The round \| Id: job-\w+ \| Type: worker \| Schedule: 2s/);
    await b.ask(b.root, "cancel");
    expect(await said()).toContain('Cancelled the scheduled agent "The round"');
    // A run that had begun before the cancel goes on.
    expect(await b.quiet()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = await started();
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect(await started()).toBe(before);
  });

  it("refuses what the CLI refuses: a schedule it can't read, a taken name, a fork", async () => {
    const b = await open((text) => {
      if (text === "nonsense") return later("whenever");
      if (text === "first" || text === "again") return later("1h");
      if (text === "fork") return later("1h", { subagent_type: "fork", description: "A fork" });
      return "ok";
    });
    await b.ask(b.root, "nonsense");
    expect(await said()).toContain('Invalid schedule "whenever"');
    await b.ask(b.root, "first");
    await b.ask(b.root, "again");
    expect(await said()).toContain('A scheduled job named "The round" already exists.');
    await b.ask(b.root, "fork");
    expect(await said()).toContain("Cannot schedule a fork");
    expect(await started()).toBe(0);
  });

  it("says in the chat why a job's agent couldn't start", async () => {
    // No machine in this bench, so its own copy of the repo is refused when it's due.
    const b = await open((text) => (text === "begin" ? later("+1s", { isolation: "worktree" }) : "ok"));
    await b.ask(b.root, "begin");
    expect(await until(async () => (await said()).includes('Scheduled agent "The round"'))).toBe(true);
    expect(await said()).toContain("It had one run, so nothing is scheduled any more.");
    expect(await started()).toBe(0);
  });
});

describe("the next run of a job", () => {
  it("keeps an interval's beat and leaves out what has passed", () => {
    const job = { type: "interval", intervalMs: 1000, schedule: "1s" } as const;
    expect(nextRunAfter(job, 5000, 5010)).toBe(6000);
    expect(nextRunAfter(job, 5000, 9200)).toBe(10_000);
    expect(nextRunAfter(job, 5000, 6000)).toBe(7000);
    expect(nextRunAfter({ type: "once", schedule: "x" }, 5000, 5010)).toBeUndefined();
  });
});
