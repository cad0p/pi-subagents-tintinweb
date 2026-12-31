/**
 * The Agent tool's `schedule` on the durable engine: the job starts its agent at its time, in the chat that made it,
 * goes on after a restart, and is listed and cancelled by the tools a model has. The formats are the CLI's
 * (`shared/schedule.ts`, tried in schedule.test.ts).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { missedRuns, nextRunAfter } from "../src/shared/schedule.js";
import { missedRunsText } from "../src/shared/tool-texts.js";
import { call, openBench, type Respond } from "./helpers/roam-engine-bench.js";

/**
 * This computer, as a host hands a conversation's machine to the engine: the skill's files are the real ones, answered
 * the way pi-env answers them — an ok/error result, never a throw.
 */
const machineHere = (home: string) => ({
  cwd: home,
  readTextFile: async (path: string) => {
    try {
      return { ok: true as const, value: readFileSync(path, "utf8") };
    } catch {
      return { ok: false as const, error: { code: "not_found" } };
    }
  },
  listDir: async (path: string) => {
    try {
      const entries = readdirSync(path, { withFileTypes: true });
      return { ok: true as const, value: entries.map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" })) };
    } catch {
      return { ok: false as const, error: { code: "not_found" } };
    }
  },
  fileInfo: async (path: string) => {
    try {
      return { ok: true as const, value: { name: path, kind: statSync(path).isDirectory() ? "directory" : "file" } };
    } catch {
      return { ok: false as const, error: { code: "not_found" } };
    }
  },
  canonicalPath: async (path: string) => {
    try {
      return { ok: true as const, value: realpathSync(path) };
    } catch {
      return { ok: false as const, error: { code: "not_found" } };
    }
  },
});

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

  const open = async (respond: Respond, withMachine = false, enabledModels?: string[]) => {
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    const worker = ["---", 'description: "Works."', "prompt_mode: append", "model: faux/helper-model", "---", "Do it."];
    writeFileSync(join(agentDir, "agents", "worker.md"), worker.join("\n") + "\n");
    bench = await openBench(join(dir, "store"), respond, {
      rules: {
        host: durableHost({ agentDir, builtinToolNames: ["read"] }),
        cwd: dir,
        ...(enabledModels === undefined ? {} : { models: { providerOf: (name: string) => (name === "faux" ? name : undefined), settings: () => ({ enabledModels }) } }),
        // Only a case whose task names a skill needs the machine: those files are read there, not in this process.
        ...(withMachine ? { machine: async () => machineHere(dir) } : {}),
      },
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

  it("says at the head of the report why a job's agent isn't on the first model of the list, or why it couldn't start", async () => {
    const respond: Respond = (text) => (text === "begin" ? later("+1s", { subagent_type: "general-purpose" }) : text.includes("do the round") ? "round done" : "ok");
    const b = await open(respond, false, ["nokey/large", "faux/helper-model"]);
    await b.ask(b.root, "begin");
    expect(await until(async () => (await said()).includes("round done"))).toBe(true);
    expect(await said()).toContain("Note: the settings name nokey/large, which isn't available here. It runs on faux/helper-model, the next one that is.\n\nround done");
    await b.close();
    rmSync(join(dir, "store"), { recursive: true, force: true });
    const none = await open(respond, false, ["nokey/large"]);
    await none.ask(none.root, "begin");
    expect(await until(async () => (await said()).includes("there is no key for nokey"))).toBe(true);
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

  /** The helper's own first request, as its model read it: this is where its task is. */
  const taskOf = async (b: Awaited<ReturnType<typeof openBench>>) => {
    expect(await until(async () => b.requests.some((one) => one.model === "helper-model"))).toBe(true);
    return b.requests.find((one) => one.model === "helper-model")!.given;
  };
  /** A host that was away past the job's due times, then back: close, wait, open, and let its stored tasks run. */
  const cameBack = async (b: Awaited<ReturnType<typeof openBench>>, respond: Respond, withMachine = false) => {
    await b.close();
    await new Promise((resolve) => setTimeout(resolve, 9000));
    const back = await open(respond, withMachine);
    back.harness.resume();
    return back;
  };

  it("tells a run that stood for missed ones so, at the head of its task", async () => {
    const respond: Respond = (text) => (text === "begin" ? later("2s") : "ok");
    const first = await open(respond);
    await first.ask(first.root, "begin");
    const b = await cameBack(first, respond);
    const task = await taskOf(b);
    expect(task).toContain("do the round");
    expect(task).toMatch(
      /This run of "The round" stands for \d+ missed runs?, the ones due since \d{4}-\d{2}-\d{2}T[\d:.]+Z\. It is the latest, so start from how things are now\./,
    );
  });

  it("says nothing of missed runs when the job came on time", async () => {
    const b = await open((text) => (text === "begin" ? later("+1s") : "ok"));
    await b.ask(b.root, "begin");
    const task = await taskOf(b);
    expect(task).toContain("do the round");
    expect(task).not.toContain("missed run");
  });

  it("keeps a scheduled task's skill when its run stood for missed ones, and says the line first", async () => {
    // A skill in the person's agent folder, where the machine's files have it.
    const skills = join(dir, "agent", "skills");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "sk-greeting.md"), ["---", 'description: "Says hello."', "---", "Say hello plainly."].join("\n") + "\n");
    const skillTask = call("Agent", { prompt: "/skill:sk-greeting say hello", description: "The round", subagent_type: "worker", schedule: "2s" });
    const respond: Respond = (text) => (text === "begin" ? skillTask : "ok");
    const first = await open(respond, true);
    await first.ask(first.root, "begin");
    const b = await cameBack(first, respond, true);
    const task = await taskOf(b);
    // The task named a skill and still got it, expanded, with the line for the missed ones at its head.
    expect(task).toContain("Say hello plainly.");
    expect(task).toMatch(/This run of "The round" stands for \d+ missed run/);
    expect(task.indexOf("This run of ")).toBeLessThan(task.indexOf("Say hello plainly."));
  });
});

describe("the runs a late run stands for", () => {
  it("counts an interval's beats that came and went, a cron's own due times, and none for a one-shot", () => {
    expect(missedRuns({ type: "interval", intervalMs: 1000, schedule: "1s" }, 5000, 5000)).toBe(0);
    expect(missedRuns({ type: "interval", intervalMs: 1000, schedule: "1s" }, 5000, 8200)).toBe(3);
    expect(missedRuns({ type: "interval", intervalMs: 60_000, schedule: "1m" }, 0, 59_999)).toBe(0);
    expect(missedRuns({ type: "once", schedule: "+1h" }, 5000, 90_000)).toBe(0);
    // A cron's own matches between the two: due 10:00:02, now 10:34:59.999 — 10:10, 10:20 and 10:30.
    const due = new Date(2026, 11, 25, 10, 0, 2).getTime();
    const now = new Date(2026, 11, 25, 10, 35, 0).getTime() - 1;
    expect(missedRuns({ type: "cron", schedule: "0 */10 * * * *" }, due, now)).toBe(3);
  });

  it("writes one line: which run it is, how many it stands for and since when — and nothing of why", () => {
    const line = missedRunsText({ name: "night notes" }, 3, Date.UTC(2026, 11, 25, 14, 0, 0));
    expect(line).toBe(
      'This run of "night notes" stands for 3 missed runs, the ones due since 2026-12-25T14:00:00.000Z. It is the latest, so start from how things are now.',
    );
    expect(missedRunsText({ name: "one" }, 1, 0)).toContain('"one" stands for 1 missed run,');
    // A slow start can overrun a short interval with nothing having been away: the line never claims otherwise.
    expect(line).not.toContain("nothing was running");
  });

  it("keeps a name with a newline or a quote on one line, inside its own quotes", () => {
    const line = missedRunsText({ name: 'a "quoted"' + "\n" + "name" }, 1, 0);
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain('"a \\"quoted\\" name"');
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
