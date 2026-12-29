/**
 * fork-usage.test.ts — a fork child's spend is its own entries (#267).
 *
 * pi's getSessionStats() sums the whole session file, and a fork's file holds its parent's prefix:
 * read whole, the child is billed for history it never spent and every ancestor folds that in. The
 * boundary lives in readSessionUsage, so the seed, each growth delta and the settle read agree.
 */

import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { ownEntries } from "../src/session-role.js";
import { readSessionUsage, type SessionLike, sessionFileUsage } from "../src/usage.js";

/** The instant the fork was written: everything up to it is the parent's, everything after is the child's. */
const COPIED_AT = Date.parse("2026-12-08T10:00:00.000Z");

function assistant(id: string, at: number, input: number, output: number): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      content: [],
      provider: "faux",
      model: "faux-1",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  } as SessionEntry;
}

const parentTurns = [assistant("p1", COPIED_AT - 2000, 1000, 100), assistant("p2", COPIED_AT - 1000, 2000, 200)];
const childTurn = assistant("c1", COPIED_AT + 1000, 10, 5);

function header(overrides: Partial<SessionHeader> = {}): SessionHeader {
  return { type: "session", id: "fork", timestamp: new Date(COPIED_AT).toISOString(), cwd: "/work", ...overrides } as SessionHeader;
}

/** A live session as pi exposes it: whole-file stats plus the entries it walked. */
function session(entries: SessionEntry[], headerValue: SessionHeader | null): SessionLike {
  const whole = sessionFileUsage(entries);
  return {
    getSessionStats: () => ({
      tokens: { input: whole.input, output: whole.output, cacheWrite: whole.cacheWrite, cacheRead: whole.cacheRead },
      cost: whole.cost,
    }),
    sessionManager: { getEntries: () => entries, getHeader: () => headerValue },
  };
}

const FORKED = (entries: SessionEntry[]) => session(entries, header({ parentSession: "/sessions/parent.jsonl" }));

describe("readSessionUsage on a fork", () => {
  const forkedFile = [...parentTurns, childTurn];

  it("counts the child's own turns, not the prefix it copied", () => {
    expect(readSessionUsage(FORKED(forkedFile)).stats).toMatchObject({ input: 10, output: 5, cacheWrite: 0, cacheRead: 0, cost: 0 });
    // The negative control: the same file read whole counts the parent's turns too. That is what pi's
    // own stats report, and what the child would be billed without the boundary.
    expect(readSessionUsage(session(forkedFile, header())).stats.input).toBe(3010);
  });

  it("has no growth delta on an unchanged forked file", () => {
    // A read that started at the file's beginning would report the whole copied prefix as growth on
    // the second read, and book it to the child and to every ancestor.
    const seed = readSessionUsage(FORKED(forkedFile));
    expect(readSessionUsage(FORKED(forkedFile), seed.stats).delta).toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 });
  });

  it("reports only what the child appended after the fork as growth", () => {
    const seed = readSessionUsage(FORKED(forkedFile));
    const growth = readSessionUsage(FORKED([...forkedFile, assistant("c2", COPIED_AT + 5000, 7, 3)]), seed.stats);
    expect(growth.delta.input).toBe(7);
    expect(growth.delta.output).toBe(3);
  });

  it("keeps the per-account breakdown of the child's own spend", () => {
    expect(readSessionUsage(FORKED(forkedFile)).stats.byModel)
      .toEqual({ "faux/faux-1": { input: 10, output: 5, cacheWrite: 0, cacheRead: 0, cost: 0 } });
  });
});

describe("ownEntries", () => {
  it("drops exactly the copied prefix", () => {
    expect(ownEntries(header({ parentSession: "/sessions/parent.jsonl" }), [...parentTurns, childTurn])).toEqual([childTurn]);
    // A session of its own keeps everything: the header names no parent.
    expect(ownEntries(header(), [...parentTurns, childTurn])).toHaveLength(3);
  });
});
