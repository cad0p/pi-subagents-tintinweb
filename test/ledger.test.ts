import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { LEDGER_VERSION, lastActivityOf, openChildSession, replayLedger, resumedEntry, SHUTDOWN_NOTICE_ENTRY, settledRecord, settledRuns, shutdownStops, spawnedEntry } from "../src/ledger.js";
import type { OwnerHost } from "../src/owner-identity.js";
import type { AgentRecord } from "../src/types.js";

const record = {
  id: "child-1",
  type: "general-purpose",
  description: "review auth.ts",
  parentAgentId: "parent-1",
  cwd: "/repo",
  persistSession: true,
  startedAt: 1000,
  invocation: { modelId: "faux/model", requestedThinking: "high", thinking: "medium" },
  worktree: { path: "/wt", branch: "b", baseSha: "abc" },
  childSettings: { thinkingLevel: "high", effectiveCwd: "/wt/work", configCwd: "/repo" },
} as unknown as AgentRecord;

describe("ledger entries", () => {
  it("spawned entry carries the spawn inputs and the owner stamp", () => {
    const entry = spawnedEntry(record, "/sessions/parent.jsonl", { pid: 42, bootId: "boot", startTime: "99" });
    expect(entry).toEqual({
      v: LEDGER_VERSION,
      id: "child-1",
      type: "general-purpose",
      description: "review auth.ts",
      sessionFile: "/sessions/parent.jsonl",
      parentId: "parent-1",
      cwd: "/repo",
      worktree: record.worktree,
      persistSession: true,
      model: "faux/model",
      thinking: "high",
      runCwd: "/wt/work",
       configCwd: "/repo",
       spawnedAt: 1000,
      ownerPid: 42,
      bootId: "boot",
      ownerStartTime: "99",
    });
  });

  it("resumed entry carries the id and the owner stamp", () => {
    expect(resumedEntry("child-1", { pid: 42 })).toEqual({ v: LEDGER_VERSION, id: "child-1", ownerPid: 42, bootId: undefined, ownerStartTime: undefined });
  });
});

function custom(customType: string, data: unknown): SessionEntry {
  return { type: "custom", customType, data, id: customType, parentId: null, timestamp: "2026-01-01T00:00:00Z" } as unknown as SessionEntry;
}

const dead: OwnerHost = { bootId: undefined, startTime: () => undefined, pidAlive: () => false };
const alive: OwnerHost = { bootId: undefined, startTime: () => undefined, pidAlive: () => true };
const spawn = (pid = 42) => custom("subagent-spawned", spawnedEntry(record, "/s/child.jsonl", { pid }));
const resume = (pid = 42) => custom("subagent-resumed", resumedEntry("child-1", { pid }));
const settle = (status: string, shutdown?: boolean) => custom("subagents:record", {
  id: "child-1", type: "general-purpose", description: "review auth.ts", status, ...(shutdown ? { shutdown } : {}),
});
const replay = (
  entries: SessionEntry[],
  host: OwnerHost = dead,
  isLiveHere = () => false,
  lastActivity: (sessionFile: string) => number | undefined = () => undefined,
) => replayLedger(entries, { host, isLiveHere, lastActivity, now: 5000 });

describe("ledger replay", () => {
  it("a settled run is not recovered", () => {
    expect(replay([spawn(), settle("completed")])).toEqual([]);
  });

  // Persisted sessions from releases with the removed `isolated` flag carry it in
  // their spawn entries. A stale field must not make the replay drop the run.
  it("recovers a run whose spawn entry still carries the removed isolated flag", () => {
    const legacy = { ...spawnedEntry(record, "/s/child.jsonl", { pid: 42 }), isolated: true };

    const recovered = replay([custom("subagent-spawned", legacy)]);

    expect(recovered).toEqual([
      expect.objectContaining({ id: "child-1", status: "interrupted", sessionFile: "/s/child.jsonl" }),
    ]);
    // The flag is gone: the recovered record does not resurrect it.
    expect(recovered[0].invocation).toEqual({ modelId: "faux/model", requestedThinking: "high" });
  });

  it("carries a spawn entry's name into the replay, and an older entry restores none", () => {
    const named = { ...record, name: "audit" } as unknown as AgentRecord;
    const recovered = replay([custom("subagent-spawned", spawnedEntry(named, "/s/child.jsonl", { pid: 42 }))]);
    expect(recovered[0].name).toBe("audit");

    const legacy = replay([spawn()]);
    expect(legacy[0].name).toBeUndefined();
  });

  it("a run whose owner died is recovered as an interrupted record", () => {
    expect(replay([spawn()])).toEqual([
      expect.objectContaining({ id: "child-1", status: "interrupted", sessionFile: "/s/child.jsonl", parentAgentId: "parent-1", settled: true, interruptedAt: 5000, crashCount: 1 }),
    ]);
  });

  it("a run whose owner is alive is left alone", () => {
    expect(replay([spawn()], alive)).toEqual([]);
  });

  it("this process's own pid counts as dead unless it still holds the run (F4)", () => {
    expect(replay([spawn(process.pid)], alive, () => false)).toHaveLength(1);
    expect(replay([spawn(process.pid)], alive, () => true)).toEqual([]);
  });

  it("the last owner decides, so a resume by a live owner keeps the run", () => {
    const host: OwnerHost = { bootId: undefined, startTime: () => undefined, pidAlive: pid => pid === process.pid };
    expect(replay([spawn(), resume(process.pid)], host, () => true)).toEqual([]);
    expect(replay([spawn(), resume(process.pid)], host, () => false)).toHaveLength(1);
  });

  it("a resume after a settle reopens the run", () => {
    expect(replay([spawn(), settle("completed"), resume()])).toHaveLength(1);
  });

  it("interrupted settles extend the crash streak, any other settle resets it", () => {
    expect(replay([spawn(), settle("interrupted"), resume()])[0]).toMatchObject({ crashCount: 2 });
    expect(replay([spawn(), settle("interrupted"), settle("completed"), resume()])[0]).toMatchObject({ crashCount: 1 });
  });

  it("ignores a resume with no spawn and entries from a later ledger version", () => {
    expect(replay([resume()])).toEqual([]);
    expect(replay([custom("subagent-spawned", { ...spawnedEntry(record, "/s/child.jsonl", { pid: 42 }), v: LEDGER_VERSION + 1 })])).toEqual([]);
  });

  it("the crash time is the session file's last saved entry; unset when the file is unreadable", () => {
    expect(replay([spawn()], dead, () => false, () => 4000)[0]).toMatchObject({ crashedAt: 4000, interruptedAt: 5000 });
    expect(replay([spawn()])[0]).toMatchObject({ crashedAt: undefined, interruptedAt: 5000 });
  });
});

// A parent's nesting state: what a recovered run rebuilds its nested tools and its branch root from. An entry from
// a release before the fields restores none of them, and that absence is read as absence, never as a default.
const nested = { ...record, depth: 2, maxSubagentDepth: 3, rootCwd: "/repo", rootSessionId: "root-session" } as unknown as AgentRecord;

describe("nesting fields", () => {
  it("a spawn entry and its replay keep depth, maxSubagentDepth, rootCwd and rootSessionId", () => {
    const entry = spawnedEntry(nested, "/s/child.jsonl", { pid: 42 });
    expect(entry).toMatchObject({ depth: 2, maxSubagentDepth: 3, rootCwd: "/repo", rootSessionId: "root-session" });
    expect(replay([custom("subagent-spawned", entry)])).toEqual([
      expect.objectContaining({
        id: "child-1", parentAgentId: "parent-1",
        depth: 2, maxSubagentDepth: 3, rootCwd: "/repo", rootSessionId: "root-session",
      }),
    ]);
  });

  it("an entry that recorded none restores them as undefined, inventing no default", () => {
    expect(replay([spawn()])[0]).toMatchObject({
      depth: undefined, maxSubagentDepth: undefined, rootCwd: undefined, rootSessionId: undefined,
    });
  });

  it("a spawn entry from a later ledger version is ignored, nesting fields and all", () => {
    expect(replay([custom("subagent-spawned", { ...spawnedEntry(nested, "/s/child.jsonl", { pid: 42 }), v: LEDGER_VERSION + 1 })])).toEqual([]);
  });
});

// #360: where a `cwd` run was sent, and where its own agent file's relative paths resolved. Additive: an entry from a
// release that wrote neither restores neither, so an old RPC cwd run resumes exactly as recorded.
const cwdRun = {
  ...record,
  cwd: "/target",
  cwdRoot: "/target",
  childSettings: { thinkingLevel: "high", effectiveCwd: "/target", configCwd: "/target", typeRoot: "/parent" },
} as unknown as AgentRecord;
const cwdSpawn = () => custom("subagent-spawned", spawnedEntry(cwdRun, "/s/child.jsonl", { pid: 42 }));

describe("the cwd target (#360)", () => {
  it("a spawn entry carries the trust-checked target and the caller's type root", () => {
    expect(spawnedEntry(cwdRun, "/s/child.jsonl", { pid: 42 })).toMatchObject({
      cwd: "/target", cwdRoot: "/target", typeRoot: "/parent",
    });
  });

  it("a recovery brings both back, so a resume re-checks the same target", () => {
    expect(replay([cwdSpawn()])).toEqual([
      expect.objectContaining({ id: "child-1", cwd: "/target", cwdRoot: "/target", typeRoot: "/parent" }),
    ]);
  });

  it("an entry that recorded no cwd target restores none, inventing no trust", () => {
    expect(spawn().data).not.toHaveProperty("cwdRoot");
    const [recovered] = replay([spawn()]);
    expect(recovered?.cwdRoot).toBeUndefined();
    expect(recovered?.typeRoot).toBeUndefined();
  });

  // The record that owns a settled parent's file comes back through the same recovery (#333).
  it("a settled record keeps the target it ran in", () => {
    const closed = settledRuns([cwdSpawn(), settle("completed")]).get("child-1")!;
    expect(settledRecord(closed).cwdRoot).toBe("/target");
  });
});

describe("shutdown stops", () => {
  const notice = custom(SHUTDOWN_NOTICE_ENTRY, { v: LEDGER_VERSION, ids: ["child-1"] });
  const newerNotice = custom(SHUTDOWN_NOTICE_ENTRY, { v: LEDGER_VERSION + 1, ids: ["child-1"] });

  it("a run the quit stopped is recovered as an interrupted record, marked as a shutdown stop", () => {
    expect(replay([spawn(), settle("stopped", true)])).toEqual([
      expect.objectContaining({ id: "child-1", status: "interrupted", sessionFile: "/s/child.jsonl", stoppedAtShutdown: true, crashCount: 1 }),
    ]);
    expect(replay([spawn()])[0].stoppedAtShutdown).toBeUndefined();
  });

  it("is recovered whatever its owner: the settle says it is not running", () => {
    expect(replay([spawn(), settle("stopped", true)], alive, () => true)).toHaveLength(1);
  });

  it("leaves a run the user stopped alone", () => {
    expect(replay([spawn(), settle("stopped")])).toEqual([]);
  });

  it("a resume after the stop makes it a live run again, owned by its resumer", () => {
    expect(replay([spawn(), settle("stopped", true), resume()], alive)).toEqual([]);
    expect(replay([spawn(), settle("stopped", true), resume()])[0].stoppedAtShutdown).toBeUndefined();
  });

  it("ends the crash streak, and the settle that delivers its recovery does not extend it", () => {
    expect(replay([spawn(), settle("interrupted"), resume(), settle("stopped", true)])[0]).toMatchObject({ crashCount: 1 });
    expect(replay([spawn(), settle("stopped", true), settle("interrupted"), resume()])[0]).toMatchObject({ crashCount: 1 });
    // A crash after the recovered run resumed counts again.
    expect(replay([spawn(), settle("stopped", true), settle("interrupted"), resume(), settle("interrupted"), resume()])[0]).toMatchObject({ crashCount: 2 });
    // Resumed before its recovery was delivered: the next interrupted settle is a crash's.
    expect(replay([spawn(), settle("stopped", true), resume(), settle("interrupted"), resume()])[0]).toMatchObject({ crashCount: 2 });
  });

  it("an older release's notice marker keeps the stop closed; a later shutdown stop reopens it", () => {
    expect(replay([spawn(), settle("stopped", true), notice])).toEqual([]);
    expect(replay([spawn(), settle("stopped", true), notice, resume(), settle("stopped", true)])).toHaveLength(1);
  });

  it("a marker closes only a shutdown stop, and a marker from a later version closes nothing", () => {
    expect(replay([spawn(), notice])).toHaveLength(1);
    expect(replay([spawn(), settle("stopped", true), newerNotice])).toHaveLength(1);
  });

  it("names a run the quit stopped before it started, with its type and description", () => {
    expect(shutdownStops([settle("stopped", true)])).toEqual([
      { id: "child-1", type: "general-purpose", description: "review auth.ts" },
    ]);
  });

  it("leaves a run that started to the replay, and a run the user stopped alone", () => {
    expect(shutdownStops([spawn(), settle("stopped", true)])).toEqual([]);
    expect(shutdownStops([resume(), settle("stopped", true)])).toEqual([]);
    expect(shutdownStops([settle("stopped")])).toEqual([]);
  });

  it("a notice marker keeps the id quiet; a later shutdown stop names it again", () => {
    expect(shutdownStops([settle("stopped", true), notice])).toEqual([]);
    expect(shutdownStops([settle("stopped", true), notice, settle("stopped", true)])).toHaveLength(1);
  });

  it("does not honor a shutdown-notice marker from a later ledger version", () => {
    // The marker would silence the stop if it were read; the version guard in readNoticeIds is what keeps it named.
    expect(shutdownStops([settle("stopped", true), newerNotice])).toHaveLength(1);
  });
});

// A parent's settle entry: the fallback a ledger without the pause cause reads (#298).
const parentSettle = (status: string, completedAt?: number) => custom("subagents:record", {
  id: "parent-1",
  type: "general-purpose",
  description: "orchestrate",
  status,
  ...(completedAt === undefined ? {} : { completedAt }),
});

describe("the pause cause (#298)", () => {
  const pausedEntry = spawnedEntry({ ...record, endedBy: "pause" } as unknown as AgentRecord, "/s/child.jsonl", { pid: 42 });

  it("round-trips through the spawn entry and the replay", () => {
    expect(pausedEntry.endedBy).toBe("pause");
    // No parent settle entry here: the cause alone says the child was paused, not killed by the crash, and nothing
    // says when or whether its parent finished.
    expect(replay([custom("subagent-spawned", pausedEntry)])[0]).toMatchObject({ id: "child-1", endedBy: "pause" });
    expect(replay([custom("subagent-spawned", pausedEntry)])[0]?.pausedBy).toBeUndefined();
    // A spawn entry without the field carries none: an older release's ledger gains no cause it never wrote.
    expect(spawn().data).not.toHaveProperty("endedBy");
    const [plain] = replay([spawn()]);
    expect(plain?.endedBy).toBeUndefined();
    expect(plain?.pausedBy).toBeUndefined();
  });

  it("an older ledger's fallback: an open spawn entry and the parent's settle say the child was paused", () => {
    const [recovered] = replay([spawn(), parentSettle("completed", 900)]);
    expect(recovered).toMatchObject({
      endedBy: "pause",
      pausedBy: { parentId: "parent-1", endedAt: 900, description: "orchestrate" },
    });
  });

  // afterRun pauses the children, then the parent's settle is written; the child's rewrite lands after it.
  it("the write order of a real pause: the parent's settle first, the rewrite after", () => {
    const rewrite = custom("subagent-spawned", { ...pausedEntry });
    const [recovered] = replay([spawn(), parentSettle("completed", 900), rewrite]);
    expect(recovered).toMatchObject({
      endedBy: "pause",
      pausedBy: { parentId: "parent-1", endedAt: 900, description: "orchestrate" },
    });
  });

  // A parent that wraps several times ends several times; the child was paused at the first end that caught it running.
  it("a later end of the parent does not move the pause time", () => {
    const [recovered] = replay([spawn(), parentSettle("completed", 900), parentSettle("completed", 1200)]);
    expect(recovered?.pausedBy?.endedAt).toBe(900);
  });

  it("a resume after the parent's end clears the cause: that run died in the crash", () => {
    const [recovered] = replay([spawn(), parentSettle("completed", 900), resume()]);
    expect(recovered?.endedBy).toBeUndefined();
    expect(recovered?.pausedBy).toBeUndefined();
  });

  it("a parent settle before the child's run started is not its pause", () => {
    const [recovered] = replay([parentSettle("completed", 900), spawn()]);
    expect(recovered?.endedBy).toBeUndefined();
    expect(recovered?.pausedBy).toBeUndefined();
  });

  // A recover-and-report settle ("interrupted") is bookkeeping, not an end that could have paused a running child.
  it("an interrupted settle of the parent is not an end that paused anything", () => {
    const [recovered] = replay([spawn(), parentSettle("interrupted", 900)]);
    expect(recovered?.endedBy).toBeUndefined();
    expect(recovered?.pausedBy).toBeUndefined();
  });

  it("a parent settle with no recorded time still recovers the child as paused", () => {
    expect(replay([spawn(), parentSettle("completed")])[0]).toMatchObject({ endedBy: "pause", pausedBy: { parentId: "parent-1" } });
  });

  // #333: the row's elapsed time ends at the pause, not at the replay.
  it("dates a recovered pause at the pause, not at the replay", () => {
    // This release's rewrite carries the moment itself, which is all a parent's own file holds.
    const [fromRewrite] = replay([custom("subagent-spawned", { ...pausedEntry, pausedAt: 800 })]);
    expect(fromRewrite?.endedBy).toBe("pause");
    expect(fromRewrite?.completedAt).toBe(800);
    expect(fromRewrite?.completedAt).not.toBe(5000);

    // An older rewrite carries none: the end its parent's settle stamped in the same file is the pause.
    const [fromSettle] = replay([spawn(), parentSettle("completed", 900), custom("subagent-spawned", pausedEntry)]);
    expect(fromSettle?.completedAt).toBe(900);
  });
});

/**
 * #333: a settled parent's session file is kept while it holds a paused descendant's ledger, and the record that
 * owns that file comes back with it. The pause's cause is the parent's own end, which that file never saw.
 */
describe("a settled parent's file (#333)", () => {
  const parentSettle = (status: string, completedAt?: number) => custom("subagents:record", {
    id: "p1", type: "general-purpose", description: "orchestrate", status, ...(completedAt === undefined ? {} : { completedAt }),
  });
  const p1 = (extra: Record<string, unknown> = {}) => custom("subagent-spawned", {
    v: 1, id: "p1", type: "general-purpose", description: "orchestrate", sessionFile: "/s/p1.jsonl", persistSession: false, spawnedAt: 100, ownerPid: 42, ...extra,
  });

  it("names the runs a settle closed, with how and when they ended", () => {
    expect(settledRuns([p1(), parentSettle("completed", 900)]).get("p1")).toMatchObject({
      status: "completed",
      completedAt: 900,
      spawned: { id: "p1" },
    });
    // A run a resume restarted after that settle is open again, so it is not one of them.
    expect(settledRuns([p1(), parentSettle("completed", 900), custom("subagent-resumed", resumedEntry("p1", { pid: 42 }))]).size).toBe(0);
    // A run in flight has no settle, and a recovery marker closes nothing.
    expect(settledRuns([p1()]).size).toBe(0);
    expect(settledRuns([p1(), parentSettle("interrupted", 900)]).size).toBe(0);
  });

  it("brings the record back settled and already reported, so only its file needs it", () => {
    const closed = settledRuns([p1(), parentSettle("steered", 900)]).get("p1")!;
    expect(settledRecord(closed)).toMatchObject({
      id: "p1",
      description: "orchestrate",
      status: "steered",
      completedAt: 900,
      startedAt: 100,
      sessionFile: "/s/p1.jsonl",
      settled: true,
      resultDelivered: true,
      resultConsumed: true,
      notified: true,
    });
    // Nothing was interrupted: this run ended on its own.
    expect(settledRecord(closed).interruptedAt).toBeUndefined();
    expect(settledRecord(closed).crashCount).toBeUndefined();
  });

  it("reads a pause's cause from the end its own file cannot carry", () => {
    const paused = custom("subagent-spawned", { ...spawnedEntry({ ...record, endedBy: "pause" } as unknown as AgentRecord, "/s/child.jsonl", { pid: 42 }), pausedAt: 800 });
    const reopened = replayLedger([paused], {
      host: dead,
      isLiveHere: () => false,
      lastActivity: () => undefined,
      now: 5000,
      parentEnd: { parentId: "p1", endedAt: 900, description: "orchestrate" },
    })[0];
    expect(reopened?.endedBy).toBe("pause");
    // The end is where the parent's own settle stamped it; the pause itself is where this run's rewrite did.
    expect(reopened?.pausedBy).toEqual({ parentId: "p1", endedAt: 900, description: "orchestrate" });
    expect(reopened?.completedAt).toBe(800);
  });
});

describe("child session files", () => {
  it("a missing, empty or unparseable file opens as undefined and is left unmodified", () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    try {
      const garbage = join(dir, "garbage.jsonl");
      const empty = join(dir, "empty.jsonl");
      writeFileSync(garbage, "not json\n");
      writeFileSync(empty, "");
      expect(openChildSession(join(dir, "missing.jsonl"))).toBeUndefined();
      expect(openChildSession(empty)).toBeUndefined();
      expect(openChildSession(garbage)).toBeUndefined();
      expect(lastActivityOf(garbage)).toBeUndefined();
      expect(readFileSync(garbage, "utf8")).toBe("not json\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
