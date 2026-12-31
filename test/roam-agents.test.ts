import { describe, expect, it } from "vitest";
import { countsOf, linesOf, otherModel, roundOf } from "../roam/agents.ts";
import type { AgentNote } from "../roam/contract.ts";

type Rows = Parameters<typeof linesOf>[0];

/** A row of Pi Roam's own list, as far as the lines read it. */
const row = (id: string, run: "busy" | "idle" | "failed" | "stopped", lastActivityAt: number) => ({
  conversation: id,
  name: `name-${id}`,
  run: { kind: run },
  lastActivityAt,
});
const note = (id: string, startedAt: number, parent = "main"): AgentNote => ({
  conversation: id,
  parent,
  type: "general-purpose",
  description: `does ${id}`,
  startedAt,
});
const lines = (rows: readonly ReturnType<typeof row>[], notes: readonly AgentNote[], asking: readonly string[] = []) =>
  linesOf(rows as unknown as Rows, notes, new Set(asking));
const ids = (from: ReturnType<typeof linesOf>) => from.map(({ row, depth }) => `${"-".repeat(depth)}${row.conversation}`);

describe("the agents above Pi Roam's message box", () => {
  it("puts the running ones first, the newest of them on top, then the failed, then the done", () => {
    const rows = [row("done", "idle", 50), row("failed", "failed", 60), row("old", "busy", 70), row("new", "busy", 70)];
    const notes = [note("done", 4), note("failed", 3), note("old", 1), note("new", 2)];
    expect(ids(lines(rows, notes))).toEqual(["new", "old", "failed", "done"]);
  });

  it("puts an agent under the one that started it, which waits for it", () => {
    const rows = [row("parent", "idle", 20), row("child", "busy", 30), row("other", "idle", 40)];
    const all = lines(rows, [note("parent", 1), note("child", 2, "parent"), note("other", 3)]);
    expect(ids(all)).toEqual(["parent", "-child", "other"]);
    expect(all[0]?.state).toBe("waiting");
  });

  it("calls one that a timer will wake waiting, and one that waits for a place queued", () => {
    const rows = [row("timer", "idle", 20), row("place", "busy", 30), row("ran", "busy", 40), row("ended", "idle", 50)];
    // The last two notes are older than their rows.
    const notes: AgentNote[] = [
      { ...note("timer", 4), waits: "timer" },
      { ...note("place", 3), waits: "place" },
      { ...note("ran", 2), waits: "timer" },
      { ...note("ended", 1), waits: "place" },
    ];
    expect(lines(rows, notes).map(({ row, state }) => [row.conversation, state])).toEqual([
      ["ran", "running"],
      ["timer", "waiting"],
      ["place", "queued"],
      ["ended", "done"],
    ]);
  });

  it("says what an agent was asked, or its name when nothing was kept", () => {
    const [told, untold] = lines([row("a", "busy", 2), row("b", "busy", 1)], [note("a", 2)]);
    expect([told?.title, told?.type]).toEqual(["does a", "general-purpose"]);
    expect([untold?.title, untold?.type]).toEqual(["name-b", undefined]);
  });

  it("names an agent's model only where it isn't its chat's", () => {
    const [big, small] = [{ provider: "a", model: "big" }, { provider: "b", model: "small" }];
    const rows = { same: { parent: "main", model: big }, none: { parent: "main" }, other: { parent: "main", model: small }, under: { parent: "other", model: big }, moved: { parent: "main" }, inherits: { parent: "other" } };
    const picked = (conversation: string) => ({ main: big, moved: small })[conversation];
    expect(Object.keys(rows).map((id) => otherModel(id, rows, picked, small).model)).toEqual([undefined, undefined, "small", undefined, "small", "small"]);
    // A chat nobody picked a model for is on its session's; one whose model isn't known says nothing.
    const none = () => undefined;
    expect([otherModel("same", rows, none, big), otherModel("other", rows, none, big), otherModel("other", rows, none, null)]).toEqual([{}, { model: "small" }, {}]);
  });

  it("keeps the ones that ended in this round, and nothing once all are done", () => {
    const notes = [note("before", 1), note("ended", 11), note("live", 10)];
    const rows = [row("before", "idle", 5), row("ended", "idle", 15)];
    expect(ids(roundOf(lines([...rows, row("live", "busy", 12)], notes)))).toEqual(["live", "ended"]);
    expect(roundOf(lines([...rows, row("live", "idle", 20)], notes))).toEqual([]);
  });

  it("counts an agent woken again from now, not from its first start", () => {
    const woken = { ...row("woken", "busy", 900), run: { kind: "busy" as const, work: { startedAt: 900 } } };
    const all = lines([woken, row("long-done", "idle", 500)], [note("woken", 1), note("long-done", 2)]);
    expect(all[0]?.since).toBe(900);
    expect(ids(roundOf(all))).toEqual(["woken"]);
  });

  it("says how long an agent took once it is over, and that stands still", () => {
    const all = lines([row("busy", "busy", 9000), row("done", "idle", 65_000), row("unknown", "idle", 5)], [note("busy", 1000), note("done", 5000)]);
    expect(all.map(({ row: { conversation }, took }) => [conversation, took])).toEqual([["busy", undefined], ["done", 60_000], ["unknown", undefined]]);
  });

  it("brings nothing old back for an agent that has no time yet", () => {
    const all = lines([row("new", "idle", 0), row("live", "busy", 90), row("long-done", "idle", 5)], [note("long-done", 2)]);
    expect(ids(roundOf(all))).toEqual(["live", "new"]);
  });

  it("puts an agent with a question for the person on top, and counts it apart", () => {
    const all = lines([row("busy", "busy", 9), row("asks", "busy", 1)], [], ["asks"]);
    expect(all.map(({ state }) => state)).toEqual(["asking", "running"]);
    expect(countsOf(all)).toEqual([
      { state: "asking", count: 1 },
      { state: "running", count: 1 },
    ]);
  });

  it("counts each state for the folded line, a stopped one among the done", () => {
    const rows = [row("a", "busy", 1), row("b", "failed", 1), row("c", "stopped", 1), row("d", "idle", 1)];
    expect(countsOf(lines(rows, []))).toEqual([
      { state: "running", count: 1 },
      { state: "failed", count: 1 },
      { state: "done", count: 2 },
    ]);
  });
});
