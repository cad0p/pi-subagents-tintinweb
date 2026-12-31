/**
 * schedule.test.ts — SubagentScheduler engine.
 *
 * Tests:
 *   - Static format parsers (cron / relative / interval / detection)
 *   - Job lifecycle (add / update / remove / cleanup)
 *   - Fire path (interval, one-shot) with mocked AgentManager + fake timers
 *   - Past-timestamp rejection
 *   - One-shot auto-disable
 *   - Concurrency-bypass option flows through to manager.spawn
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSpawnCwd } from "../src/agent-manager.js";
import { NO_FALLBACK, registerAgents, setDefaultsDisabled, setFallbackSubagent } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import type { ScheduledSubagent } from "../src/types.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";
import "./helpers/folder-trusted.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";
import { makePi, spawnCtx, textOf } from "./helpers/subagents-harness.js";

function makeMockManager() {
  const spawnFn = vi.fn(() => "agent-" + Math.random().toString(36).slice(2, 10));
  return {
    spawn: spawnFn,
    getRecord: vi.fn(() => ({ promise: Promise.resolve("done") })),
  } as any;
}

function makeMockPi() {
  return {
    events: { emit: vi.fn() },
  } as any;
}

function makeMockCtx() {
  return {
    cwd: "/tmp",
    // A real runtime behind the facade: an unpinned job never reaches pi's resolver,
    // a pinned one does.
    modelRegistry: fakeModelRegistry([]),
    sessionManager: { getSessionId: () => "sess-1" },
  } as any;
}

/** Store record fixture for seeded jobs. */
function rawJob(overrides: Partial<ScheduledSubagent> = {}): ScheduledSubagent {
  return {
    id: "job",
    name: "job",
    description: "x",
    schedule: "1s",
    scheduleType: "interval",
    intervalMs: 1_000,
    subagent_type: "general-purpose",
    prompt: "x",
    enabled: true,
    createdAt: new Date().toISOString(),
    runCount: 0,
    ...overrides,
  };
}

describe("SubagentScheduler — static format parsers", () => {
  it("parseRelativeTime accepts +Ns/Nm/Nh/Nd and rejects bare numbers", () => {
    const before = Date.now();
    const iso = SubagentScheduler.parseRelativeTime("+10s");
    expect(iso).not.toBeNull();
    const t = new Date(iso!).getTime();
    expect(t - before).toBeGreaterThanOrEqual(9_000);
    expect(t - before).toBeLessThanOrEqual(11_000);

    expect(SubagentScheduler.parseRelativeTime("+5m")).not.toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+1h")).not.toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+2d")).not.toBeNull();

    // Bare digits / wrong unit / no plus → null
    expect(SubagentScheduler.parseRelativeTime("10s")).toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+5x")).toBeNull();
    expect(SubagentScheduler.parseRelativeTime("hello")).toBeNull();

    // Offsets past the Date ceiling are not representable → null, not a throw
    expect(SubagentScheduler.parseRelativeTime("+100000000000d")).toBeNull();
  });

  it("parseInterval converts unit-suffixed strings to milliseconds", () => {
    expect(SubagentScheduler.parseInterval("10s")).toBe(10_000);
    expect(SubagentScheduler.parseInterval("5m")).toBe(300_000);
    expect(SubagentScheduler.parseInterval("1h")).toBe(3_600_000);
    expect(SubagentScheduler.parseInterval("2d")).toBe(172_800_000);

    expect(SubagentScheduler.parseInterval("+5m")).toBeNull();   // relative isn't an interval
    expect(SubagentScheduler.parseInterval("5x")).toBeNull();
    expect(SubagentScheduler.parseInterval("five-minutes")).toBeNull();

    // 100000000d is exactly the Date ceiling (8.64e15 ms); one day more is not
    // representable and must be rejected rather than armed and persisted.
    expect(SubagentScheduler.parseInterval("100000000d")).toBe(8.64e15);
    expect(SubagentScheduler.parseInterval("100000001d")).toBeNull();
    expect(SubagentScheduler.parseInterval("999999999999999999999999d")).toBeNull();
  });

  it("validateCronExpression rejects non-6-field expressions", () => {
    expect(SubagentScheduler.validateCronExpression("* * * * *").valid).toBe(false);  // 5 fields
    expect(SubagentScheduler.validateCronExpression("0 0 9 * * 1").valid).toBe(true);
    expect(SubagentScheduler.validateCronExpression("0 0 9 * * *").valid).toBe(true);
    expect(SubagentScheduler.validateCronExpression("not-a-cron").valid).toBe(false);
  });

  it("detectSchedule tags type and normalizes input", () => {
    expect(SubagentScheduler.detectSchedule("+10m").type).toBe("once");
    expect(SubagentScheduler.detectSchedule("5m").type).toBe("interval");
    expect(SubagentScheduler.detectSchedule("5m").intervalMs).toBe(300_000);
    expect(SubagentScheduler.detectSchedule("0 0 9 * * 1").type).toBe("cron");

    const iso = "2099-01-01T00:00:00.000Z";
    const r = SubagentScheduler.detectSchedule(iso);
    expect(r.type).toBe("once");
    expect(r.normalized).toBe(iso);

    expect(() => SubagentScheduler.detectSchedule("garbage")).toThrow(/Invalid schedule/);

    // Absurd magnitudes are creation errors, not records that brick the menu
    expect(() => SubagentScheduler.detectSchedule("999999999999999999999999d")).toThrow(/Invalid schedule/);
    expect(() => SubagentScheduler.detectSchedule("+100000000000d")).toThrow(/Invalid schedule/);
  });

  it.each(["25d", "100000000d"])("detectSchedule rejects unarmable interval %s with the bound", (expr) => {
    expect(() => SubagentScheduler.detectSchedule(expr)).toThrow(/2147483647/);
  });
});

describe("SubagentScheduler — lifecycle", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scheduler-test-"));
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("isActive() reports start/stop state", () => {
    expect(scheduler.isActive()).toBe(true);
    scheduler.stop();
    expect(scheduler.isActive()).toBe(false);
  });

  it("addJob persists, arms, and emits added event", () => {
    const job = scheduler.addJob({
      name: "j1",
      description: "test",
      schedule: "1h",
      subagent_type: "general-purpose",
      prompt: "hi",
    });
    expect(job.scheduleType).toBe("interval");
    expect(scheduler.list()).toHaveLength(1);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "added" }));
  });

  it("addJob rejects duplicate names", () => {
    scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    expect(() => scheduler.addJob({
      name: "j1", description: "y", schedule: "2h", subagent_type: "general-purpose", prompt: "p2",
    })).toThrow(/already exists/);
  });

  it("removeJob clears the job and emits removed", () => {
    const job = scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    expect(scheduler.removeJob(job.id)).toBe(true);
    expect(scheduler.list()).toEqual([]);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "removed", jobId: job.id }));
  });

  it("updateJob({enabled: false}) unschedules but keeps the record", () => {
    const job = scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    scheduler.updateJob(job.id, { enabled: false });
    expect(scheduler.list()[0].enabled).toBe(false);
    expect(scheduler.getNextRun(job.id)).toBeUndefined();
  });

  // Regression: getNextRun on a freshly-created interval used to return undefined
  // (the lastRun-based branch needs lastRun, which is undefined before first fire),
  // surfacing as "Next run: (unknown)" in the agent's create-response.
  it("getNextRun returns an approximate future time for a fresh interval (no lastRun yet)", () => {
    const before = Date.now();
    const job = scheduler.addJob({
      name: "fresh-interval", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    const next = scheduler.getNextRun(job.id);
    expect(next).toBeDefined();
    const t = new Date(next!).getTime();
    // Should be ~now + 1h, with a small tolerance for the time spent in the call
    expect(t - before).toBeGreaterThanOrEqual(3_600_000 - 1_000);
    expect(t - before).toBeLessThanOrEqual(3_600_000 + 1_000);
  });

  // Once a fire happens and `lastRun` is set, getNextRun should pivot to it.
  it("getNextRun uses lastRun when present for interval jobs", () => {
    const job = scheduler.addJob({
      name: "ran-once", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    const lastRun = new Date(Date.now() - 30 * 60_000).toISOString(); // 30m ago
    scheduler.updateJob(job.id, { lastRun });
    const next = scheduler.getNextRun(job.id);
    expect(next).toBe(new Date(new Date(lastRun).getTime() + 3_600_000).toISOString());
  });

  // The store is not validated per field, so a corrupted or hand-edited
  // interval can reach getNextRun. It must answer undefined rather than throw
  // while the scheduled-jobs menu still has rows to render.
  const CORRUPT_INTERVALS: Array<[string, unknown]> = [
    ["a string interval", "5m"],
    ["NaN", Number.NaN],
    ["a negative interval", -60_000],
    ["a finite interval past the Date range", 1e16],
    ["the Date ceiling interval", 8.64e15],
    ["a huge numeric string interval", "1e100"],
    ["a Number.MAX_VALUE interval", Number.MAX_VALUE],
  ];
  it.each(CORRUPT_INTERVALS)("getNextRun returns undefined for %s", (_name, intervalMs) => {
    const job = scheduler.addJob({
      name: "corrupt-interval", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    // Unschedule first, then corrupt the record in place without re-arming.
    scheduler.updateJob(job.id, { enabled: false });
    store.update(job.id, { enabled: true, intervalMs: intervalMs as number });
    expect(() => scheduler.getNextRun(job.id)).not.toThrow();
    expect(scheduler.getNextRun(job.id)).toBeUndefined();
  });

  const CORRUPT_ONCE: Array<[string, unknown]> = [
    ["a numeric schedule", 42],
    ["an unparseable string", "not-a-date"],
  ];
  it.each(CORRUPT_ONCE)("getNextRun returns undefined for a once job carrying %s", (_name, schedule) => {
    const job = scheduler.addJob({
      name: "corrupt-once", description: "x", schedule: "+1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    // Unschedule first, then corrupt the record in place without re-arming.
    scheduler.updateJob(job.id, { enabled: false });
    store.update(job.id, { enabled: true, scheduleType: "once", schedule: schedule as string });
    expect(() => scheduler.getNextRun(job.id)).not.toThrow();
    expect(scheduler.getNextRun(job.id)).toBeUndefined();
  });

  it("rejects past one-shot timestamps upfront — no record created", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(() => scheduler.addJob({
      name: "past", description: "x", schedule: past, subagent_type: "general-purpose", prompt: "p",
    })).toThrow(/in the past/);
    // No dead-on-arrival record left behind
    expect(scheduler.list()).toEqual([]);
  });

  // A record the arm path disables must not advertise a next run either, or
  // the menu promises a fire that can never happen.
  function seedInterval(intervalMs: unknown): void {
    store.add(rawJob({ id: "seeded-interval", name: "seeded-interval", prompt: "p", intervalMs: intervalMs as number }));
  }

  const UNARMABLE_INTERVAL_NEXT_RUNS: Array<[string, unknown]> = [
    ["a sub-second fraction", 0.5],
    ["a boolean", true],
    ["one millisecond under the minimum", 999],
    ["a non-integer fraction", 1000.5],
    ["a numeric string", "1"],
  ];
  it.each(UNARMABLE_INTERVAL_NEXT_RUNS)("getNextRun reports no next run for an interval with %s", (_name, intervalMs) => {
    seedInterval(intervalMs);
    expect(scheduler.getNextRun("seeded-interval")).toBeUndefined();
  });

  const ARMABLE_INTERVAL_NEXT_RUNS: Array<[string, number]> = [
    ["the minimum", 1000],
    ["the timer ceiling", 2 ** 31 - 1],
  ];
  it.each(ARMABLE_INTERVAL_NEXT_RUNS)("getNextRun reports a date for an interval at %s", (_name, intervalMs) => {
    seedInterval(intervalMs);
    const next = scheduler.getNextRun("seeded-interval");
    expect(next).toBeDefined();
    const delta = new Date(next!).getTime() - Date.now();
    expect(delta).toBeGreaterThanOrEqual(intervalMs - 1_000);
    expect(delta).toBeLessThanOrEqual(intervalMs + 1_000);
  });

  // A finite interval past the Date ceiling would pass the old finite check,
  // get persisted and armed, then throw in getNextRun whenever the menu read it.
  it("rejects an out-of-range interval upfront — no record created or armed", () => {
    expect(() => scheduler.addJob({
      name: "absurd", description: "x", schedule: "999999999999999999999999d",
      subagent_type: "general-purpose", prompt: "p",
    })).toThrow(/Invalid schedule/);
    expect(scheduler.list()).toEqual([]);

    expect(() => scheduler.addJob({
      name: "absurd-relative", description: "x", schedule: "+100000000000d",
      subagent_type: "general-purpose", prompt: "p",
    })).toThrow(/Invalid schedule/);
    expect(scheduler.list()).toEqual([]);
  });

  // parseInterval accepts these (they fit the Date range), but they would
  // overflow the JS timer and must be refused before a record exists.
  it.each(["25d", "100000000d"])("addJob rejects unarmable interval %s without persisting", (expr) => {
    expect(() => scheduler.addJob({
      name: "unarmable", description: "x", schedule: expr,
      subagent_type: "general-purpose", prompt: "p",
    })).toThrow(/2147483647/);
    expect(scheduler.list()).toEqual([]);
  });

  it("getNextRun returns the normalized schedule for a valid once job", () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const job = scheduler.addJob({
      name: "valid-once", description: "x", schedule: future,
      subagent_type: "general-purpose", prompt: "p",
    });
    expect(scheduler.getNextRun(job.id)).toBe(future);
  });

  it("canonicalizes a store-seeded once schedule in getNextRun", () => {
    // Valid but non-canonical ISO (no milliseconds): the once branch must
    // return the canonical form, not the raw store string.
    store.add(rawJob({
      id: "raw-once", name: "raw-once", prompt: "p",
      schedule: "2030-01-01T00:00:00Z", scheduleType: "once", intervalMs: undefined,
    }));
    expect(scheduler.getNextRun("raw-once")).toBe("2030-01-01T00:00:00.000Z");
  });

  it("getNextRun reports the next cron occurrence", () => {
    const job = scheduler.addJob({
      name: "valid-cron", description: "x", schedule: "0 0 9 * * 1",
      subagent_type: "general-purpose", prompt: "p",
    });
    const next = scheduler.getNextRun(job.id);
    expect(next).toBeDefined();
    expect(new Date(next!).getTime()).toBeGreaterThan(Date.now());
  });

  // The safety net in scheduleJob's past-branch only fires on store reload —
  // a once-job persisted with a future ISO whose time has now passed (process
  // restart after the trigger window). detectSchedule rejects past timestamps
  // at create time, so this is the only remaining production path.
  it("disables a previously-enabled one-shot reloaded from disk past its time", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    // Direct store insert bypasses addJob's upfront validation, mimicking a
    // record that was valid when written but is now stale on reload.
    store.add(rawJob({
      id: "reload-test", name: "reload", description: "reload",
      schedule: past, scheduleType: "once", createdAt: past, intervalMs: undefined,
    }));
    // Re-arm: stop drops timers, start re-reads store.list() and calls scheduleJob
    // for every enabled job → the past-branch fires for our seeded record.
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    const reloaded = scheduler.list().find(j => j.id === "reload-test");
    expect(reloaded?.enabled).toBe(false);
    expect(reloaded?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: "reload-test", error: expect.stringMatching(/in the past/),
    }));
  });
});

describe("SubagentScheduler — fire path", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;

  beforeEach(() => {
    vi.useFakeTimers();
    tmp = mkdtempSync(join(tmpdir(), "scheduler-fire-"));
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.stop();
    vi.useRealTimers();
    setDefaultsDisabled(false);
    // Module-global: restore here, not at the end of a test body, so a failing
    // assertion can't leak strict dispatch into every test that follows.
    setFallbackSubagent(undefined);
    registerAgents(new Map());
    rmSync(tmp, { recursive: true, force: true });
  });

  it("interval jobs fire repeatedly via setInterval", () => {
    scheduler.addJob({
      name: "every-10s", description: "tick", schedule: "10s",
      subagent_type: "general-purpose", prompt: "tick",
    });

    expect(manager.spawn).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(10_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    expect(manager.spawn).toHaveBeenCalledTimes(3);
  });

  it("refuses at fire time when the job's agent type no longer resolves", () => {
    // The registry is what production populates at activation; a job outliving
    // its agent must not silently run something else (#183).
    registerAgents(new Map());
    setFallbackSubagent(NO_FALLBACK);
    scheduler.addJob({
      name: "gone", description: "vanished agent", schedule: "+1s",
      subagent_type: "deleted-since", prompt: "run",
    });

    vi.advanceTimersByTime(2_000);

    expect(manager.spawn).not.toHaveBeenCalled();
    // The record is reclassified into the store's `skipped` list by the write
    // below (its agent type no longer validates), so lastStatus is not readable
    // through get() — the emitted event is the observable surface here.
    // Pin WHY it failed — "didn't spawn" alone would be satisfied by any
    // unrelated pre-spawn throw.
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:scheduled",
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("Unknown or disabled agent type"),
      }),
    );
  });

  it("refuses at fire time when general-purpose has been disabled since the job was armed (#142)", () => {
    scheduler.addJob({
      name: "gp-job", description: "gp", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "run",
    });
    registerAgents(new Map([
      ["general-purpose", {
        name: "general-purpose", description: "gp", builtinToolNames: [], extensions: false, skills: false,
        systemPrompt: "DISABLED GP PROMPT", promptMode: "replace", enabled: false,
      }],
    ]));

    vi.advanceTimersByTime(2_000);

    expect(manager.spawn).not.toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:scheduled",
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("general-purpose is disabled"),
      }),
    );
  });

  it("one-shot fires once and auto-disables", async () => {
    const job = scheduler.addJob({
      name: "soon", description: "once", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "once",
    });

    vi.advanceTimersByTime(2_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);

    // The auto-disable update happens synchronously inside the timer callback
    expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(false);

    // Subsequent ticks shouldn't fire again
    vi.advanceTimersByTime(60_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });

  it("reports the store's disabled record when a +0s one-shot cannot arm", () => {
    const job = scheduler.addJob({
      name: "zero-relative", description: "x", schedule: "+0s",
      subagent_type: "general-purpose", prompt: "p",
    });

    expect(job.enabled).toBe(false);
    expect(job.lastStatus).toBe("error");
    expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(false);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "added", job: expect.objectContaining({ id: job.id, enabled: false }),
    }));
  });

  it("fires a job re-armed through updateJob", () => {
    const job = scheduler.addJob({
      name: "re-armed", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "x",
    });
    expect(manager.spawn).not.toHaveBeenCalled();

    scheduler.updateJob(job.id, { intervalMs: 1_000, schedule: "1s" });
    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });

  it("fire passes bypassQueue: true to manager.spawn", () => {
    scheduler.addJob({
      name: "every-1s", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    const optsArg = manager.spawn.mock.calls[0][4];
    expect(optsArg.bypassQueue).toBe(true);
  });

  it("fires an unpinned job without the session model", () => {
    // The scheduler used to be able to ride the live session model by omission.
    // `undefined` is the meaningful value here: resolveChildSettings reads it as
    // "unpinned" and applies pi's settings-default chain instead.
    ctx.model = { provider: "live", id: "parent-model" };
    scheduler.addJob({
      name: "unpinned-model", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].model).toBeUndefined();
  });

  it("resolves a pinned job model at fire time", () => {
    const pinned = { provider: "acme", id: "pinned", name: "Pinned" };
    ctx.modelRegistry = fakeModelRegistry([pinned], { authed: ["acme"] });
    scheduler.addJob({
      name: "pinned-model", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x", model: "acme/pinned",
    });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn.mock.calls[0][4].model).toBe(pinned);
  });

  it("an authed pin spawns synchronously and writes running", () => {
    // The normal case stays synchronous: the fire's spawn happens inside the timer tick.
    const job = scheduler.addJob({
      name: "sync-pin", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x", model: "acme/pinned",
    });
    ctx.modelRegistry = fakeModelRegistry([{ provider: "acme", id: "pinned" }], { authed: ["acme"] });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(store.get(job.id)?.lastStatus).toBe("running");
  });

  it("refuses a pin pi cannot resolve: a job error, no spawn", () => {
    ctx.modelRegistry = fakeModelRegistry([{ provider: "acme", id: "pinned" }], { authed: ["acme"] });
    scheduler.addJob({
      name: "bad-pin", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x", model: "nope/x",
    });

    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    expect(manager.spawn).not.toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error",
      error: 'Model "nope/x" not found. Use --list-models to see available models.',
    }));
  });

  it("refuses an unauthed pin at fire time: a job error, no spawn", async () => {
    ctx.modelRegistry = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], { authed: [] });
    scheduler.addJob({
      name: "no-key-pin", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x", model: "cerebras/gpt-oss-120b",
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error",
      error: 'No API key found for cerebras (model "cerebras/gpt-oss-120b"). Use /login to log into a provider via OAuth or API key.',
    }));
  });

  it("fires through a pending checkAuth: one-shot ends success, not running", async () => {
    // The async pass path (snapshot unauthed, a /login found by checkAuth) spawns, emits,
    // and finalizes. A .then that re-checked the enabled flag would drop the fire: the
    // one-shot callback disables the job the moment executeJob returns.
    ctx.modelRegistry = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], {
      authed: [],
      checkAuth: async () => ({ type: "api_key" }),
    });
    const job = scheduler.addJob({
      name: "async-pass", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x", model: "cerebras/gpt-oss-120b:high",
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].model.id).toBe("gpt-oss-120b");
    expect(manager.spawn.mock.calls[0][4].thinkingLevel).toBe("high");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "fired", jobId: job.id }));
    expect(store.get(job.id)?.lastStatus).toBe("success");
    expect(store.get(job.id)?.enabled).toBe(false);
  });

  it("drops a fire whose scheduler stopped during checkAuth, touching no state", async () => {
    // D8: stop() during the await (a session switch, a shutdown/reload, scheduling off) must
    // not spawn into the torn-down activation, and must not leave the old store at running.
    let release: (value: unknown) => void = () => {};
    ctx.modelRegistry = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], {
      authed: [],
      checkAuth: () => new Promise((resolve) => { release = resolve; }),
    });
    const job = scheduler.addJob({
      name: "dropped", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x", model: "cerebras/gpt-oss-120b",
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    scheduler.stop();
    release({ type: "api_key" });
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.spawn).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "fired" }));
    expect(store.get(job.id)?.lastStatus).not.toBe("running");
    // The one-shot callback disabled it; the dropped fire changed nothing else.
    expect(store.get(job.id)?.enabled).toBe(false);
  });

  it("drops a late refusal after a restart, leaving the new activation's store untouched", async () => {
    // The refusal is the old activation's, but reportJobError writes through `this.store` and
    // emits on `this.pi`: with scheduling toggled off then on (the same per-session file, a new
    // store) an unguarded branch would mark the new activation's job errored and announce it there.
    let release: (value: unknown) => void = () => {};
    ctx.modelRegistry = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], {
      authed: [],
      checkAuth: () => new Promise((resolve) => { release = resolve; }),
    });
    const job = scheduler.addJob({
      name: "late-refusal", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x", model: "cerebras/gpt-oss-120b",
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    scheduler.stop();
    const restarted = new ScheduleStore(join(tmp, "s.json"));
    const restartedPi = makeMockPi();
    scheduler.start(restartedPi, ctx, manager, restarted);

    release(undefined);
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.spawn).not.toHaveBeenCalled();
    expect(restarted.get(job.id)?.lastStatus).not.toBe("error");
    expect(restartedPi.events.emit).not.toHaveBeenCalledWith(
      "subagents:scheduled",
      expect.objectContaining({ type: "error" }),
    );
  });

  it("drops a late checkAuth rejection the same way", async () => {
    let reject: (reason: unknown) => void = () => {};
    ctx.modelRegistry = fakeModelRegistry([{ provider: "cerebras", id: "gpt-oss-120b" }], {
      authed: [],
      checkAuth: () => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }),
    });
    const job = scheduler.addJob({
      name: "late-rejection", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x", model: "cerebras/gpt-oss-120b",
    });

    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.stop();
    const restarted = new ScheduleStore(join(tmp, "s.json"));
    const restartedPi = makeMockPi();
    scheduler.start(restartedPi, ctx, manager, restarted);

    reject(new Error("auth probe failed"));
    await vi.advanceTimersByTimeAsync(0);

    expect(restarted.get(job.id)?.lastStatus).not.toBe("error");
    expect(restartedPi.events.emit).not.toHaveBeenCalledWith(
      "subagents:scheduled",
      expect.objectContaining({ type: "error" }),
    );
  });

  it("resolves an agent-config pin at fire time", () => {
    registerAgents(new Map([["pinned-agent", {
      name: "pinned-agent", description: "pinned", builtinToolNames: [], extensions: false, skills: false,
      systemPrompt: "pinned", promptMode: "replace", model: "acme/pinned",
    }]]));
    ctx.modelRegistry = fakeModelRegistry([{ provider: "acme", id: "pinned" }], { authed: ["acme"] });
    scheduler.addJob({
      name: "agent-pin", description: "x", schedule: "1s",
      subagent_type: "pinned-agent", prompt: "x",
    });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn.mock.calls[0][4].model.id).toBe("pinned");
  });

  it("keeps a suffix level out of the stored job but derives it on every fire", () => {
    // D6: registration stores frontmatter thinking: only; a later edit of the suffix applies.
    ctx.modelRegistry = fakeModelRegistry([{ provider: "acme", id: "pinned" }], { authed: ["acme"] });
    const suffixed = scheduler.addJob({
      name: "suffix-only", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x", model: "acme/pinned:max",
    });
    expect(suffixed.thinking).toBeUndefined();

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn.mock.calls[0][4].thinkingLevel).toBe("max");

    // Negative control: frontmatter thinking: is stored, and is what the fire passes.
    const explicit = scheduler.addJob({
      name: "thinking-set", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x", model: "acme/pinned:max", thinking: "low",
    });
    expect(explicit.thinking).toBe("low");
    vi.advanceTimersByTime(1_000);
    expect(manager.spawn.mock.calls[1][4].thinkingLevel).toBe("low");
  });

  it("disabled jobs do not fire", () => {
    const job = scheduler.addJob({
      name: "off", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    scheduler.updateJob(job.id, { enabled: false });
    vi.advanceTimersByTime(5_000);
    expect(manager.spawn).toHaveBeenCalledTimes(0);
  });

  it("does not spawn a job whose agent type is unregistered before the fire", () => {
    const dead = scheduler.addJob({
      name: "read-only", description: "x", schedule: "1s",
      subagent_type: "Explore", prompt: "x",
    });
    // The user disables default agents mid-session — Explore is gone. Strict
    // dispatch (fallbackSubagent: none) is what refuses the fire; the default
    // policy would route it to general-purpose.
    setFallbackSubagent(NO_FALLBACK);
    setDefaultsDisabled(true);
    registerAgents(new Map());

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: dead.id, error: expect.stringMatching(/Explore/),
    }));
  });

  it("routes a case-ambiguous job type through the fallback at fire time", () => {
    // The store accepts "SCOUT" because isValidType() resolves case-insensitively
    // to the first match; dispatch refuses to guess between two case variants and
    // applies the fallback policy (#183). This is the scheduler half of that
    // single decision point.
    const cfg = { description: "Scout", extensions: true, skills: true, systemPrompt: "s", promptMode: "replace" as const };
    registerAgents(new Map([
      ["Scout", { ...cfg, name: "Scout" }],
      ["scout", { ...cfg, name: "scout" }],
    ]));
    scheduler.addJob({
      name: "ambiguous", description: "x", schedule: "1s",
      subagent_type: "SCOUT", prompt: "x",
    });

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][2]).toBe("general-purpose");
  });

  it("clears the timer when a fire aborts on an invalid agent type", () => {
    scheduler.addJob({
      name: "read-only-timer", description: "x", schedule: "1s",
      subagent_type: "Explore", prompt: "x",
    });
    setFallbackSubagent(NO_FALLBACK);
    setDefaultsDisabled(true);
    registerAgents(new Map());
    // Isolate the guard from the reclassification path: a real
    // reportJobError() update reloads the store, whose listener would clear
    // the timer as a side effect. The guard must clear it on its own.
    vi.spyOn(store, "update").mockReturnValue(undefined);

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    vi.mocked(store.update).mockRestore();
  });

  it("clears the timer when a load reclassifies a live record into skipped", () => {
    const job = scheduler.addJob({
      name: "later-invalid", description: "x", schedule: "1h",
      subagent_type: "Explore", prompt: "x",
    });
    expect(vi.getTimerCount()).toBe(1);

    // The type vanishes mid-session; the next store mutation reloads and
    // reclassifies the record out of the live set.
    setDefaultsDisabled(true);
    registerAgents(new Map());
    store.update(job.id, { lastStatus: "error" });

    expect(vi.getTimerCount()).toBe(0);
    expect(scheduler.list()).toEqual([]);
    vi.advanceTimersByTime(3_600_000);
    expect(manager.spawn).not.toHaveBeenCalled();
  });

  it("arms a record promoted back into the live set when its type returns", () => {
    const file = join(tmp, "s.json");
    setDefaultsDisabled(true);
    registerAgents(new Map());
    const seeded = scheduler.buildJob({
      name: "promoted", description: "x", schedule: "1s",
      subagent_type: "Explore", prompt: "promoted-prompt",
    });
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [seeded] }, null, 2));
    store = new ScheduleStore(file);
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    // Skipped at load: not live, not armed.
    expect(scheduler.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // The type returns; one supported mutation reloads and promotes the record.
    setDefaultsDisabled(false);
    registerAgents(new Map());
    const trigger = scheduler.addJob({
      name: "trigger", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "trigger",
    });

    expect(scheduler.list().map(j => j.id)).toEqual([seeded.id, trigger.id]);
    // The promoted record holds its own timer again; the trigger's timer is
    // separate, so arming both leaves exactly two.
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledWith(pi, ctx, "Explore", "promoted-prompt", expect.objectContaining({
      bypassQueue: true,
    }));
  });

  it("emits the distant one-shot error once when a kept-state reload drains no promotion", () => {
    const file = join(tmp, "s.json");
    const farOnce = rawJob({
      id: "far-once",
      name: "far-once",
      scheduleType: "once",
      schedule: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      intervalMs: undefined,
    });
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [farOnce] }, null, 2));
    store = new ScheduleStore(file);
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    // Enabled but intentionally unarmed: the far target is reported once and
    // the record stays live for a later start.
    expect(vi.getTimerCount()).toBe(0);
    const errorsForFarOnce = () => pi.events.emit.mock.calls.filter(
      (c: any[]) => c[0] === "subagents:scheduled" && c[1].type === "error" && c[1].jobId === farOnce.id,
    );
    expect(errorsForFarOnce()).toHaveLength(1);

    // The file vanishes, then a mutation reloads. The constructor staged the
    // id in pendingPromoted; a kept-state reload must not drain it, or the
    // scheduler re-reports the same error for a record nothing reclassified.
    rmSync(file);
    scheduler.addJob({
      name: "trigger", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "trigger",
    });
    expect(errorsForFarOnce()).toHaveLength(1);
  });

  it("ignores a promotion report for a record that already holds a timer", () => {
    const job = scheduler.addJob({
      name: "already-armed", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "x",
    });
    expect(vi.getTimerCount()).toBe(1);

    // A stale or replayed promotion report must not double-arm: the guard
    // skips ids that already hold a timer.
    store.onPromoted!([job.id]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("disarms a promoted record whose interval is outside the armable range", () => {
    const file = join(tmp, "s.json");
    setDefaultsDisabled(true);
    registerAgents(new Map());
    const seeded = {
      ...scheduler.buildJob({
        name: "promoted-bad", description: "x", schedule: "1s",
        subagent_type: "Explore", prompt: "x",
      }),
      intervalMs: 1e16,
    };
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [seeded] }, null, 2));
    store = new ScheduleStore(file);
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);
    expect(vi.getTimerCount()).toBe(0);

    // The promote path arms the record from the drain, which runs after the
    // mutation lock is released, and the arm guard disarms it again with a
    // nested store write. Every write the guard performs must therefore see no
    // lock file. Moving the drain inside the lock would make that nested update
    // re-enter acquireLock while the lock is held — under fake timers its
    // busy-wait never advances, so the regression would hang, not fail.
    const lockFile = file + ".lock";
    const lockObserved: boolean[] = [];
    const originalUpdate = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation((id, patch) => {
      const lockPresent = existsSync(lockFile);
      lockObserved.push(lockPresent);
      // Do not re-enter the real update while the lock is held: the nested
      // acquireLock would spin forever and hide this assertion.
      return lockPresent ? undefined : originalUpdate(id, patch);
    });

    setDefaultsDisabled(false);
    registerAgents(new Map());
    expect(() => scheduler.addJob({
      name: "trigger", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "trigger",
    })).not.toThrow();

    expect(lockObserved.length).toBeGreaterThan(0);
    expect(lockObserved).not.toContain(true);
    const stored = scheduler.list().find(j => j.id === seeded.id);
    expect(stored?.enabled).toBe(false);
    expect(stored?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: seeded.id,
    }));
    expect(vi.getTimerCount()).toBe(1); // only the trigger's 1h timer
  });

  it("keeps a valid job's timer armed and firing across a reload", () => {
    const a = scheduler.addJob({
      name: "still-valid", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    scheduler.addJob({
      name: "also-valid", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    expect(vi.getTimerCount()).toBe(2);

    // A plain mutation reloads the store with both records still valid.
    store.update(a.id, { lastStatus: "success" });
    expect(vi.getTimerCount()).toBe(2);

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(2);
  });

  it("still fires a job whose agent type is registered", () => {
    scheduler.addJob({
      name: "valid-type", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });

  it("aborts the fire when persisting the running state fails", () => {
    scheduler.addJob({
      name: "vanished", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    // Simulate the record disappearing between get() and update().
    vi.spyOn(store, "update").mockReturnValue(undefined);

    vi.advanceTimersByTime(1_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    vi.mocked(store.update).mockRestore();
  });

  it("does not arm a shadowed duplicate whose live twin was cancelled", () => {
    const file = join(tmp, "s.json");
    const first = rawJob({ id: "dup", name: "first" });
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [first, { ...first, name: "second" }] }, null, 2));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    scheduler.stop();
    scheduler.start(pi, ctx, manager, new ScheduleStore(file));
    expect(scheduler.list().map(j => j.name)).toEqual(["first"]);

    // Cancel the live id, then start again from disk — the shadowed twin must
    // not come back armed.
    expect(scheduler.removeJob("dup")).toBe(true);
    scheduler.stop();
    scheduler.start(pi, ctx, manager, new ScheduleStore(file));
    expect(scheduler.list()).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(manager.spawn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // Regression: remove() runs its load() under the lock, and that load can
  // reclassify the very record being deleted (its agent type was invalidated
  // mid-session). The old remove() bailed on the failed jobs.delete() and left
  // the record in the preserved list, so restoring the type resurrected a job
  // the user had cancelled.
  it("cancelling a job whose type was invalidated mid-session purges it from every list", () => {
    const file = join(tmp, "s.json");
    const raw = rawJob({ id: "dead-type", name: "dead-type", subagent_type: "Explore" });
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [raw] }, null, 2));
    store = new ScheduleStore(file);
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);
    expect(vi.getTimerCount()).toBe(1);

    // The user disables default agents mid-session — Explore is no longer valid.
    setDefaultsDisabled(true);
    registerAgents(new Map());

    expect(scheduler.removeJob("dead-type")).toBe(true);
    expect(scheduler.list()).toEqual([]);
    expect(store.get("dead-type")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    const afterCancel = JSON.parse(readFileSync(file, "utf-8"));
    expect(afterCancel.jobs).toEqual([]);
    expect(afterCancel.shadowed).toEqual([]);

    // The type comes back — a fresh store and scheduler must not resurrect or
    // arm the cancelled record.
    setDefaultsDisabled(false);
    registerAgents(new Map());
    scheduler.stop();
    scheduler.start(pi, ctx, manager, new ScheduleStore(file));
    expect(scheduler.list()).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(manager.spawn).not.toHaveBeenCalled();
  });

  // The menu reads the job list, then the user confirms the cancel. A reload
  // in that window (a fire aborting on an invalidated type) reclassifies the
  // record out of the live set, so removeJob() arrives with the id preserved
  // only. The cancel must still purge it and keep it gone.
  it("cancels a stale menu row whose record an earlier reload reclassified", () => {
    const job = scheduler.addJob({
      name: "stale", description: "x", schedule: "1h",
      subagent_type: "Explore", prompt: "x",
    });

    // The type vanishes mid-session; a prior mutation's reload moves the
    // record out of the live set and clears its timer.
    setDefaultsDisabled(true);
    registerAgents(new Map());
    store.update(job.id, { lastStatus: "error" });
    expect(scheduler.list()).toEqual([]);

    expect(scheduler.removeJob(job.id)).toBe(true);
    expect(scheduler.list()).toEqual([]);

    // Restoring the type and reloading must not resurrect the cancelled id.
    setDefaultsDisabled(false);
    registerAgents(new Map());
    scheduler.addJob({
      name: "trigger", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "x",
    });
    const fresh = new ScheduleStore(join(tmp, "s.json"));
    expect(fresh.list().some(j => j.id === job.id)).toBe(false);
    expect(fresh.remove(job.id)).toBe(false);
  });

  it("emits fired event with agentId on successful spawn", () => {
    scheduler.addJob({
      name: "fire-once", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    vi.advanceTimersByTime(2_000);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "fired", name: "fire-once", agentId: expect.stringMatching(/^agent-/),
    }));
  });

  it("records lastStatus error and emits when manager.spawn throws", async () => {
    manager.spawn.mockImplementationOnce(() => { throw new Error("no slots"); });
    const job = scheduler.addJob({
      name: "boom", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    vi.advanceTimersByTime(2_000);

    // Update is synchronous in the spawn-throw path
    expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: job.id, error: "no slots",
    }));
  });

  // resolveModel runs before manager.spawn and used to sit outside any
  // try/catch; a truthy non-string model threw a TypeError straight out of the
  // bare interval callback, which Node treats as an uncaught exception.
  it("reports a model-resolution throw instead of escaping the timer callback", () => {
    const job = scheduler.addJob({
      name: "bad-model", description: "x", schedule: "1s",
      subagent_type: "general-purpose", prompt: "x",
      model: true as unknown as string,
    });

    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    expect(manager.spawn).not.toHaveBeenCalled();
    expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: job.id,
    }));
  });

  it("catches a throw from the once callback's auto-disable and reports it", () => {
    const job = scheduler.addJob({
      name: "once-disk-fail", description: "x", schedule: "+1s",
      subagent_type: "general-purpose", prompt: "x",
    });
    const originalUpdate = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation((id: string, patch: any) => {
      // Only the post-fire auto-disable write fails; executeJob's own writes pass.
      if (patch?.enabled === false && Object.keys(patch).length === 1) throw new Error("disk full");
      return originalUpdate(id, patch);
    });

    expect(() => vi.advanceTimersByTime(2_000)).not.toThrow();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: job.id, error: "disk full",
    }));
    vi.mocked(store.update).mockRestore();
  });

  // ── Status reflection from record.status (regression for bug #1) ────
  // The real AgentManager's promise *always* resolves (its .catch returns ""),
  // so the schedule's success/error must be inferred from `record.status`,
  // not from promise resolution. These two tests model that contract.
  describe("infers success vs error from record.status, not promise resolution", () => {
    type FakeRecord = { status: string; promise: Promise<string>; resolve: () => void };

    function installFaithfulMock(): Map<string, FakeRecord> {
      const records = new Map<string, FakeRecord>();
      manager.spawn.mockImplementation(() => {
        const id = "agent-" + Math.random().toString(36).slice(2, 10);
        let resolve!: () => void;
        const promise = new Promise<string>(r => { resolve = () => r(""); });
        records.set(id, { status: "running", promise, resolve });
        return id;
      });
      manager.getRecord.mockImplementation((id: string) => records.get(id));
      return records;
    }

    it("records lastStatus 'error' when the agent terminates with status='error'", async () => {
      const records = installFaithfulMock();
      const job = scheduler.addJob({
        name: "fail-job", description: "x", schedule: "+1s",
        subagent_type: "general-purpose", prompt: "x",
      });

      vi.advanceTimersByTime(2_000);
      expect(manager.spawn).toHaveBeenCalledTimes(1);

      // The agent ran and ended in error — same shape the real AgentManager produces.
      const r = [...records.values()][0];
      r.status = "error";
      r.resolve();

      // Flush microtasks so .then(finalize) runs.
      await vi.advanceTimersByTimeAsync(0);

      expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
    });

    it("records lastStatus 'success' when the agent terminates with status='completed'", async () => {
      const records = installFaithfulMock();
      const job = scheduler.addJob({
        name: "ok-job", description: "x", schedule: "+1s",
        subagent_type: "general-purpose", prompt: "x",
      });

      vi.advanceTimersByTime(2_000);
      const r = [...records.values()][0];
      r.status = "completed";
      r.resolve();

      await vi.advanceTimersByTimeAsync(0);

      expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("success");
    });

    it("treats aborted and stopped as errors (terminal failure states)", async () => {
      const records = installFaithfulMock();
      const a = scheduler.addJob({
        name: "abort-job", description: "x", schedule: "+1s",
        subagent_type: "general-purpose", prompt: "x",
      });
      const b = scheduler.addJob({
        name: "stop-job", description: "x", schedule: "+2s",
        subagent_type: "general-purpose", prompt: "x",
      });

      vi.advanceTimersByTime(3_000);
      const recs = [...records.values()];
      recs[0].status = "aborted";
      recs[0].resolve();
      recs[1].status = "stopped";
      recs[1].resolve();

      await vi.advanceTimersByTimeAsync(0);

      expect(scheduler.list().find(j => j.id === a.id)?.lastStatus).toBe("error");
      expect(scheduler.list().find(j => j.id === b.id)?.lastStatus).toBe("error");
    });
  });
});

describe("SubagentScheduler — arm-path range guard", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;

  beforeEach(() => {
    vi.useFakeTimers();
    tmp = mkdtempSync(join(tmpdir(), "scheduler-arm-"));
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.stop();
    vi.useRealTimers();
    rmSync(tmp, { recursive: true, force: true });
  });

  // Reload is the realistic path for a corrupt delay: start() re-arms every
  // enabled record straight from the store.
  function seedJob(id: string, patch: Partial<ScheduledSubagent>): void {
    store.add(rawJob({ id, name: id, ...patch }));
  }

  // 25d = 2,160,000,000 ms is rejected at creation now, so the store-reload
  // path is exercised with seeded values instead. 1e16 and "1e100" are also
  // outside the Date-representable range entirely.
  const OUT_OF_RANGE_INTERVALS: Array<[string, unknown]> = [
    ["a finite delay past the timer ceiling", 1e16],
    ["a huge numeric string", "1e100"],
    ["a boolean", true],
    ["a numeric string", "1"],
    ["a single-element array", [1]],
    ["a sub-second fraction", 0.5],
    ["the smallest subnormal float", 5e-324],
    ["zero", 0],
    ["a negative delay", -60_000],
    ["one millisecond under the minimum", 999],
    ["a non-integer fraction", 1000.5],
    ["one millisecond past the ceiling", 2 ** 31],
  ];
  it.each(OUT_OF_RANGE_INTERVALS)("does not arm an interval with %s", (_name, intervalMs) => {
    seedJob("hot-loop", { scheduleType: "interval", intervalMs: intervalMs as number });
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(manager.spawn).not.toHaveBeenCalled();

    const stored = scheduler.list().find(j => j.id === "hot-loop");
    expect(stored?.enabled).toBe(false);
    expect(stored?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: "hot-loop",
    }));
  });

  const ARMABLE_INTERVALS: Array<[string, number]> = [
    ["the minimum", 1000],
    ["the timer ceiling", 2 ** 31 - 1],
  ];
  it.each(ARMABLE_INTERVALS)("arms an interval at %s", (_name, intervalMs) => {
    seedJob("armable", { scheduleType: "interval", intervalMs });
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    expect(vi.getTimerCount()).toBe(1);
    expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: "armable",
    }));
    expect(scheduler.list().find(j => j.id === "armable")?.enabled).toBe(true);
  });

  it.each(["1s", "5m", "1h", "2d"])("still creates and arms %s end-to-end", (expr) => {
    const job = scheduler.addJob({
      name: `valid-${expr}`, description: "x", schedule: expr,
      subagent_type: "general-purpose", prompt: "p",
    });

    expect(job.scheduleType).toBe("interval");
    expect(job.intervalMs).toBeGreaterThanOrEqual(1000);
    expect(vi.getTimerCount()).toBe(1);
    expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(true);
  });

  it("emits the post-arm record when a patch makes an interval unarmable", () => {
    const job = scheduler.addJob({
      name: "patch-to-corrupt", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    const returned = scheduler.updateJob(job.id, { intervalMs: 0.5 });

    expect(returned?.enabled).toBe(false);
    expect(returned?.lastStatus).toBe("error");
    const updatedCalls = pi.events.emit.mock.calls.filter(
      (c: any[]) => c[0] === "subagents:scheduled" && c[1].type === "updated",
    );
    expect(updatedCalls).toHaveLength(1);
    expect(updatedCalls[0][1].job).toMatchObject({ id: job.id, enabled: false, lastStatus: "error" });
    expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("arms a valid interval on reload", () => {
    seedJob("valid-interval", { scheduleType: "interval", intervalMs: 3_600_000 });
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3_600_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });

  it("validates a cron expression without arming a timer", () => {
    expect(vi.getTimerCount()).toBe(0);
    expect(SubagentScheduler.validateCronExpression("0 0 9 * * 1").valid).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not arm a one-shot more than the max timer delay away but keeps it enabled", () => {
    const job = scheduler.addJob({
      name: "far-once", description: "x", schedule: "+30d",
      subagent_type: "general-purpose", prompt: "p",
    });

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(manager.spawn).not.toHaveBeenCalled();

    // Still a valid future schedule — a later start can arm it when it is closer.
    const stored = scheduler.list().find(j => j.id === job.id);
    expect(stored?.enabled).toBe(true);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: job.id,
    }));
  });

  it("arms a one-shot inside the max timer delay on reload", () => {
    seedJob("near-once", {
      scheduleType: "once",
      schedule: new Date(Date.now() + 60_000).toISOString(),
      intervalMs: undefined,
    });
    scheduler.stop();
    scheduler.start(pi, ctx, manager, store);

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("SubagentScheduler — stopped state", () => {
  it("throws on mutation when not started", () => {
    const scheduler = new SubagentScheduler();
    expect(() => scheduler.addJob({
      name: "x", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p",
    })).toThrow(/not started/);
  });

  it("list() returns empty array when not started", () => {
    const scheduler = new SubagentScheduler();
    expect(scheduler.list()).toEqual([]);
  });
});

// #360 D6/D6b: a job carries the spawn's `cwd`, checked once at registration and again at every fire.
describe("SubagentScheduler — a job's cwd (#360)", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;
  let onFireError: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scheduler-cwd-"));
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    ctx.cwd = tmp;
    onFireError = vi.fn();
    scheduler.start(pi, ctx, manager, store, onFireError);
    // The real spawn() runs this same check first, so a mock that means "the spawn refused" has to
    // raise the same curated text.
    manager.spawn.mockImplementation((_pi: unknown, spawnContext: any, type: any, _prompt: unknown, options: any) => {
      normalizeSpawnCwd(options.cwd, {
        baseCwd: spawnContext.cwd,
        isolation: options.isolation,
        fileIsolation: undefined,
        type,
        fork: false,
      });
      return "agent-" + Math.random().toString(36).slice(2, 10);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.stop();
    vi.useRealTimers();
    registerAgents(new Map());
    rmSync(tmp, { recursive: true, force: true });
  });

  /** The Agent tool's registration path (#360 D6): check the cwd, then store what it resolved. */
  function register(name: string, cwd: unknown) {
    const resolved = normalizeSpawnCwd(cwd, {
      baseCwd: ctx.cwd,
      isolation: undefined,
      fileIsolation: undefined,
      type: "general-purpose",
      fork: false,
    });
    return scheduler.addJob({
      name,
      description: name,
      schedule: "1s",
      subagent_type: "general-purpose",
      prompt: "p",
      ...(resolved !== undefined ? { cwd: resolved } : {}),
    });
  }

  /** Why a registration refused, or "" when it did not. */
  function refusalOf(cwd: unknown): string {
    try {
      register("refused", cwd);
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  it("refuses a cwd that is missing, a file, or the session's own directory, creating no job", () => {
    writeFileSync(join(tmp, "a-file"), "x");
    mkdirSync(join(tmp, "target"));

    expect(refusalOf(join(tmp, "nope"))).toBe("`cwd` does not exist: \"" + join(tmp, "nope") + "\"");
    // A relative entry resolves against the session's directory before it is checked.
    expect(refusalOf("a-file")).toBe("`cwd` is not a directory: \"" + join(tmp, "a-file") + "\"");
    expect(refusalOf(".")).toBe("`cwd` is this session's own directory; omit it.");
    // A no-op cwd is the one that registers, and it must not be a silent pass for the others.
    expect(refusalOf("target")).toBe("");
    // Refused before the job exists: nothing is left to arm or to fix.
    expect(scheduler.list()).toHaveLength(1);
    expect(scheduler.list()[0].cwd).toBe(join(tmp, "target"));
  });

  it("stores the absolute path a relative cwd resolves to", () => {
    mkdirSync(join(tmp, "target"));
    const job = register("relative", "target");

    expect(job.cwd).toBe(join(tmp, "target"));
    expect(new ScheduleStore(join(tmp, "s.json")).get(job.id)?.cwd).toBe(join(tmp, "target"));
  });

  it("checks the stored cwd again at every fire", async () => {
    vi.useFakeTimers();
    mkdirSync(join(tmp, "target"));
    const job = register("vanished", join(tmp, "target"));
    rmSync(join(tmp, "target"), { recursive: true, force: true });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].cwd).toBe(join(tmp, "target"));
    expect(onFireError).toHaveBeenCalledWith(
      expect.objectContaining({ id: job.id, cwd: join(tmp, "target") }),
      "`cwd` does not exist: \"" + join(tmp, "target") + "\"",
    );
    // The job stays, and says why: the user is told and can fix or cancel it.
    expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(true);
    expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
  });

  it("keeps a stored non-string cwd armed, and its fire reports it", async () => {
    vi.useFakeTimers();
    scheduler.stop();
    // A hand-edited or corrupted store entry: the record loads live and armed, and the refusal
    // happens at the fire, where the main session hears about it (#360 D6b).
    const file = join(tmp, "s.json");
    writeFileSync(file, JSON.stringify({
      version: 1,
      jobs: [rawJob({ id: "job-bad", name: "bad-cwd", cwd: 42 })],
    }));
    scheduler.start(pi, ctx, manager, new ScheduleStore(file), onFireError);
    expect(scheduler.list().map(j => j.id)).toEqual(["job-bad"]);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(onFireError).toHaveBeenCalledWith(expect.objectContaining({ id: "job-bad" }), "`cwd` must be a path: \"42\"");
    expect(scheduler.list().map(j => j.id)).toEqual(["job-bad"]);
  });
});

// #472: a job made before a schedule could carry a folder has none, and its agent starts in the session's folder,
// exactly as every such job always has. It is not refused and not skipped; the session is told once per job.
describe("SubagentScheduler — a job without a folder (#472)", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;
  let onNoFolder: ReturnType<typeof vi.fn<(job: ScheduledSubagent, ranIn: string) => void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    tmp = mkdtempSync(join(tmpdir(), "scheduler-nofolder-"));
    store = new ScheduleStore(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    ctx.cwd = tmp;
    onNoFolder = vi.fn();
    scheduler.start(pi, ctx, manager, store, undefined, onNoFolder);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.stop();
    vi.useRealTimers();
    registerAgents(new Map());
    rmSync(tmp, { recursive: true, force: true });
  });

  it("keeps firing, and says once which job it is and where its agent started", () => {
    const job = scheduler.addJob({
      name: "walk", description: "walk", schedule: "1s",
      subagent_type: "general-purpose", prompt: "p",
    });

    // Three fires: three agents, one sentence. A job every 20 minutes must not say it 72 times a day.
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(1_000);

    expect(manager.spawn).toHaveBeenCalledTimes(3);
    expect(onNoFolder).toHaveBeenCalledTimes(1);
    expect(onNoFolder).toHaveBeenCalledWith(expect.objectContaining({ id: job.id, name: "walk" }), tmp);
    // Nothing was refused and nothing was dropped: it runs exactly as it did before.
    expect(scheduler.list()[0].enabled).toBe(true);
    expect(manager.spawn.mock.calls[0][4].cwd).toBeUndefined();
  });

  it("stays quiet for a job that names its folder", () => {
    const target = join(tmp, "target");
    mkdirSync(target);
    scheduler.addJob({
      name: "owned", description: "owned", schedule: "1s",
      subagent_type: "general-purpose", prompt: "p", cwd: target,
    });

    vi.advanceTimersByTime(1_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].cwd).toBe(target);
    expect(onNoFolder).not.toHaveBeenCalled();
  });

  it("stays quiet for a job that asks for a worktree: it runs in a copy, and cwd is refused with a worktree", () => {
    setWorktreeIsolationEnabled(true);
    scheduler.addJob({
      name: "copy", description: "copy", schedule: "1s",
      subagent_type: "general-purpose", prompt: "p", isolation: "worktree",
    });

    vi.advanceTimersByTime(1_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(manager.spawn.mock.calls[0][4].isolation).toBe("worktree");
    expect(onNoFolder).not.toHaveBeenCalled();
  });

  it("warns for a stored null folder, which every reader takes as unset", () => {
    scheduler.stop();
    const file = join(tmp, "s.json");
    writeFileSync(file, JSON.stringify({ version: 1, jobs: [rawJob({ id: "job-null-cwd", name: "null-cwd", cwd: null as unknown as string })] }));
    scheduler.start(pi, ctx, manager, new ScheduleStore(file), undefined, onNoFolder);

    vi.advanceTimersByTime(1_000);

    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(onNoFolder).toHaveBeenCalledWith(expect.objectContaining({ id: "job-null-cwd" }), tmp);
  });

  it("says it again after the scheduler is bound to a new session", () => {
    scheduler.addJob({ name: "walk", description: "walk", schedule: "1s", subagent_type: "general-purpose", prompt: "p" });
    vi.advanceTimersByTime(1_000);
    expect(onNoFolder).toHaveBeenCalledTimes(1);

    // A bound session is the unit, not the process: a /reload or switching scheduling off and on binds again.
    scheduler.stop();
    scheduler.start(pi, ctx, makeMockManager(), new ScheduleStore(join(tmp, "s.json")), undefined, onNoFolder);
    vi.advanceTimersByTime(1_000);

    expect(onNoFolder).toHaveBeenCalledTimes(2);
  });
});

// #360 D6b: the notice the main session's model receives is composed at the wiring (src/index.ts),
// so this drives the real extension: register through the Agent tool, then let the fire fail.
describe("a failed fire reaches the main session (#360 D6b)", () => {
  let cwd: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    cwd = mkdtempSync(join(tmpdir(), "scheduler-notice-"));
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "scout.md"), "---\ndescription: Scout\ntools: read\n---\nScout.\n");
    prevCwd = process.cwd();
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    process.env.HOME = cwd;
  });

  afterEach(() => {
    vi.useRealTimers();
    registerAgents(new Map());
    process.chdir(prevCwd);
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("names the job and the error, and keeps the job", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = spawnCtx(cwd);
    await lifecycle.get("session_start")({ reason: "startup" }, ctx);

    const target = join(cwd, "target");
    mkdirSync(target, { recursive: true });
    const registered = await tools.get("Agent").execute(
      "tc-cwd-job",
      { prompt: "go", description: "cwd job", subagent_type: "scout", schedule: "1s", cwd: target },
      undefined,
      undefined,
      ctx,
    );
    expect(textOf(registered)).toContain("Scheduled");

    const storePath = join(cwd, ".pi", "subagent-schedules", "parent-session.json");
    const jobId = JSON.parse(readFileSync(storePath, "utf8")).jobs[0].id;
    expect(JSON.parse(readFileSync(storePath, "utf8")).jobs[0].cwd).toBe(target);

    // The directory vanishes between the registration and the fire.
    rmSync(target, { recursive: true, force: true });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(pi.sendMessage).toHaveBeenCalledWith(
      {
        customType: "subagent-schedule-error",
        content: 'Scheduled agent "cwd job" (job ' + jobId +
          ") failed to spawn: `cwd` does not exist: \"" + target +
          '". The job is kept; fix or cancel it via /agents → Scheduled jobs.',
        display: true,
      },
      { deliverAs: "steer", triggerTurn: true },
    );
    // "The job is kept" is literal.
    expect(JSON.parse(readFileSync(storePath, "utf8")).jobs.map((j: { id: string }) => j.id)).toEqual([jobId]);
  });
});

