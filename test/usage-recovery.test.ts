/**
 * usage-recovery.test.ts — what a startup recovers from a session file: the walk that supplies each
 * surviving child's total, the stamp that marks a file as this build's, and the v2 seeds a legacy
 * file needs.
 *
 * Every row names the guard it pins. A recovery that books zero when it should book (or the reverse)
 * is silent: the parent's totals just stay wrong, which is exactly what #215 was filed for. The
 * subtraction itself (a walked total minus the spend a file already booked) lives in usage.test.ts
 * and usage-accounted.test.ts; this file is the raw material.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACCOUNTED_ENTRY, ACCOUNTED_VERSION, type AccountedTotal, LEDGER_VERSION, readAccounted, type SpawnedLedgerEntry, spawnsOf } from "../src/ledger.js";
import { type LifetimeUsage, sessionFileUsage } from "../src/usage.js";
import { type ChildEntriesReader, isLegacyUsageFile, legacySeeds, walkUsageTotals } from "../src/usage-recovery.js";

const totals = (input: number, output = 0): LifetimeUsage => ({ input, output, cacheWrite: 0, cacheRead: 0, cost: 0 });

/** The five accumulated fields, for a row whose subject is the totals rather than the #247 breakdown. */
const flat = ({ byModel: _byModel, ...rest }: LifetimeUsage): LifetimeUsage => rest;

/** The same totals, split across accounts: the breakdown a #247 file or seed carries. */
const split = (input: number, account: string): LifetimeUsage => ({
  ...totals(input),
  byModel: { [account]: { ...totals(input) } },
});

/** A custom ledger entry the way pi persists one. */
function custom(customType: string, data: unknown): SessionEntry {
  return { type: "custom", id: `e-${Math.random()}`, parentId: null, timestamp: new Date().toISOString(), customType, data } as SessionEntry;
}

/** A spawn entry: the walk's only input about which children exist. */
function spawn(id: string, sessionFile: string, parentId?: string): SessionEntry {
  const data: SpawnedLedgerEntry = {
    v: LEDGER_VERSION, id, type: "general-purpose", description: id, sessionFile, parentId,
    persistSession: true, spawnedAt: 1, ownerPid: 1,
  };
  return custom("subagent-spawned", data);
}

/** An assistant message carrying usage: one bucket of the file total. */
function assistant(usage: { input: number; output: number }): SessionEntry {
  return {
    type: "message", id: `m-${Math.random()}`, parentId: null, timestamp: new Date().toISOString(),
    message: {
      role: "assistant", content: [], provider: "faux", model: "faux-1", usage: {
        input: usage.input, output: usage.output, cacheRead: 0, cacheWrite: 0, totalTokens: usage.input + usage.output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  } as SessionEntry;
}

function accounted(claims: Record<string, AccountedTotal>, v = ACCOUNTED_VERSION): SessionEntry {
  return custom(ACCOUNTED_ENTRY, { v, agents: claims });
}

/** A reader over in-memory entries: a file the map does not hold reads as missing. */
function reader(files: Map<string, SessionEntry[]>): ChildEntriesReader {
  return (file) => {
    const entries = files.get(file);
    return entries ? { header: null, entries } : undefined;
  };
}

describe("usage recovery", () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pi-usage-recovery-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  describe("walkUsageTotals", () => {
    it("reads a surviving child's whole-file total from its own entries", () => {
      // Catches a recovery that books nothing for a settled run whose file is still on disk: the
      // measured half of #215.
      const childFile = join(dir, "child.jsonl");
      writeFileSync(childFile, "");
      const entries = new Map([[childFile, [assistant({ input: 100, output: 50 })]]]);

      const walked = walkUsageTotals(spawnsOf([spawn("a", childFile)]), reader(entries));

      expect(flat(walked.get("a")!)).toEqual(totals(100, 50));
      // The walk carries the per-account split of that same file (#247), so recovery books the gap
      // under the accounts the child spent on.
      expect(walked.get("a")?.byModel).toEqual({ "faux/faux-1": totals(100, 50) });
    });

    it("recurses into a child's own spawn entries", () => {
      // A nested child's spend lives in another file: a walk that stops at the top level loses it.
      const parentFile = join(dir, "parent.jsonl");
      const childFile = join(dir, "nested.jsonl");
      writeFileSync(parentFile, "");
      writeFileSync(childFile, "");
      const entries = new Map<string, SessionEntry[]>([
        [parentFile, [assistant({ input: 10, output: 0 }), spawn("nested", childFile, "outer")]],
        [childFile, [assistant({ input: 5, output: 0 })]],
      ]);

      const walked = walkUsageTotals(spawnsOf([spawn("outer", parentFile)]), reader(entries));

      expect(walked.get("outer")?.input).toBe(10);
      expect(walked.get("nested")?.input).toBe(5);
    });

    it("seeds a three-level legacy tree even when each child is found through its parent's file", () => {
      // Nested spawn entries live in their parent's session file. The walk must recurse, keep each
      // node's own total, and legacySeeds must stamp all three so a quit before the next read cannot
      // make the next startup book their lifetimes.
      const aFile = join(dir, "a.jsonl");
      const bFile = join(dir, "b.jsonl");
      const cFile = join(dir, "c.jsonl");
      for (const file of [aFile, bFile, cFile]) writeFileSync(file, "");
      const entries = new Map<string, SessionEntry[]>([
        [aFile, [assistant({ input: 30, output: 3 }), spawn("b", bFile, "a")]],
        [bFile, [assistant({ input: 20, output: 2 }), spawn("c", cFile, "b")]],
        [cFile, [assistant({ input: 10, output: 1 })]],
      ]);

      const walked = walkUsageTotals(spawnsOf([spawn("a", aFile)]), reader(entries));
      const seeds = legacySeeds(walked);

      expect([...walked.keys()]).toEqual(["a", "b", "c"]);
      expect(Object.keys(seeds)).toEqual(["a", "b", "c"]);
      expect(flat(walked.get("c")!)).toEqual(totals(10, 1));
    });

    it("skips a child whose file is gone", () => {
      // A removed child's file is unlinked only after its spend was booked at read time, so a
      // missing file has nothing left to recover. The row must not invent a total.
      const walked = walkUsageTotals(spawnsOf([spawn("a", join(dir, "missing.jsonl"))]), () => undefined);

      expect(walked.has("a")).toBe(false);
    });
  });

  describe("isLegacyUsageFile", () => {
    it("treats a file with spawns and no stamp as legacy", () => {
      expect(isLegacyUsageFile(new Map([["a", {}]]), false)).toBe(true);
    });

    it("does not treat a stamped file as legacy, even when it claims nothing", () => {
      // The discriminator is the stamp, not a claim: a this-build file whose children have no seed yet
      // (an empty stamp on every start) must book its real gap instead of seeding it.
      expect(isLegacyUsageFile(new Map([["a", {}]]), true)).toBe(false);
    });

    it("does not treat an empty file as legacy", () => {
      expect(isLegacyUsageFile(new Map(), false)).toBe(false);
    });
  });

  describe("legacySeeds", () => {
    it("stamps every walked total, and nothing else", () => {
      // Every claim is a seed now (#272): spend is booked at read time, so the entry carries no
      // "book this later" flag for recovery to trip over.
      const seeds = legacySeeds(new Map([["a", totals(100)], ["b", totals(5)]]));

      expect(seeds).toEqual({ a: { total: totals(100) }, b: { total: totals(5) } });
    });
  });

  describe("readAccounted", () => {
    it("keeps the latest v2 entry per id", () => {
      const entries = [accounted({ a: { total: totals(10) } }), accounted({ a: { total: totals(20) } })];

      expect(readAccounted(entries).claims.get("a")).toEqual({ total: totals(20) });
    });

    it("round-trips a seed's breakdown", () => {
      // A legacy seed is a child's total at the stamp: its split is the way recovery books that
      // total's accounts without re-opening the child's file.
      const { claims } = readAccounted([accounted({ a: { total: split(50, "p/m") } })]);

      expect(claims.get("a")?.total.byModel).toEqual({ "p/m": totals(50) });
    });

    it("ignores a v1 entry entirely: neither a claim nor a stamp", () => {
      // A v1 entry is a marker-era claim or removal claim. Its totals were not booked at read time,
      // but they are not this build's grammar either: reading one as a seed would skip spend, and
      // reading it as a stamp would turn the legacy rule off for the very files that need it.
      const v1 = accounted({ a: { total: totals(10), booked: false } as AccountedTotal }, LEDGER_VERSION);

      expect(readAccounted([v1])).toEqual({ claims: new Map(), stamped: false });
    });

    it("ignores a later version's entry", () => {
      // A downgrade must not misread a shape it does not know: ignoring it books nothing extra.
      const later = accounted({ a: { total: totals(10) } }, ACCOUNTED_VERSION + 1);

      expect(readAccounted([later]).claims.size).toBe(0);
      expect(readAccounted([later]).stamped).toBe(false);
    });

    it("ignores a malformed total but still reports the stamp", () => {
      // The stamp and the claims answer different questions: a bad claim costs its own total, while the
      // file is still this build's and must not be read as pre-stamp.
      const entries = [accounted({ a: { total: { input: "x" } as unknown as LifetimeUsage } }), accounted({})];

      expect(readAccounted(entries)).toMatchObject({ stamped: true });
      expect(readAccounted(entries).claims.size).toBe(0);
    });

    it("stamps a file whose only account entry is the empty format stamp", () => {
      // The exact shape every root start writes: no claim, but a stamp. Reading this as "no account"
      // is what made every stamped file legacy and lost a settled child's spend at the next resume.
      expect(readAccounted([accounted({})])).toEqual({ claims: new Map(), stamped: true });
    });

    it("does not stamp a file with no accounted entry at all", () => {
      expect(readAccounted([])).toEqual({ claims: new Map(), stamped: false });
    });
  });

  describe("sessionFileUsage", () => {
    it("sums the buckets pi sums and none of its own", () => {
      // The walk must mirror getSessionStats() bucket for bucket, and must ignore custom entries — an
      // accounted entry counted here would add the parent's bookkeeping to a child's spend.
      const entries = [
        assistant({ input: 10, output: 5 }),
        { type: "usage", id: "u", parentId: null, timestamp: new Date().toISOString(), kind: "cache_warm", provider: "p", model: "m", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 2, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } } } as SessionEntry,
        accounted({ x: { total: totals(1000) } }),
      ];

      const total = sessionFileUsage(entries);

      expect(flat(total)).toEqual({ input: 11, output: 5, cacheWrite: 2, cacheRead: 0, cost: 0.5 });
      // The same walk splits it: the assistant message on its account, the cache warm on its own.
      expect(total.byModel).toEqual({ "faux/faux-1": { input: 10, output: 5, cacheWrite: 0, cacheRead: 0, cost: 0 }, "p/m": { input: 1, output: 0, cacheWrite: 2, cacheRead: 0, cost: 0.5 } });
    });
  });
});
