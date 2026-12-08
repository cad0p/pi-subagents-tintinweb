/**
 * fork-ledger.test.ts — a fork child's ledger is its own (#267).
 *
 * A fork's file holds its source's prefix, spawn entries included. Replayed raw, a crashed fork child
 * would adopt its parent's sibling runs and book their spend a second time; walked raw, its total
 * would charge the parent's history to it. Both readers go through ownEntries, and the raw replay is
 * the negative control that shows what they would do without it.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEDGER_VERSION, replayLedger, type SpawnedLedgerEntry, spawnsOf } from "../src/ledger.js";
import type { OwnerHost } from "../src/owner-identity.js";
import { ownEntries } from "../src/session-role.js";
import { walkUsageTotals } from "../src/usage-recovery.js";

const COPIED_AT = Date.parse("2026-12-08T10:00:00.000Z");

function header(overrides: Partial<SessionHeader> = {}): SessionHeader {
  return { type: "session", id: "fork", timestamp: new Date(COPIED_AT).toISOString(), cwd: "/work", ...overrides } as SessionHeader;
}

function custom(customType: string, data: unknown, at = COPIED_AT - 1000): SessionEntry {
  return { type: "custom", id: "e-" + Math.random(), parentId: null, timestamp: new Date(at).toISOString(), customType, data } as SessionEntry;
}

function spawn(id: string, sessionFile: string, at = COPIED_AT - 1000): SessionEntry {
  const data: SpawnedLedgerEntry = {
    v: LEDGER_VERSION, id, type: "general-purpose", description: id, sessionFile,
    persistSession: true, spawnedAt: at, ownerPid: 1,
  };
  return custom("subagent-spawned", data, at);
}

function assistant(input: number, at: number): SessionEntry {
  return {
    type: "message",
    id: "m-" + Math.random(),
    parentId: null,
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      content: [],
      provider: "faux",
      model: "faux-1",
      usage: {
        input,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  } as SessionEntry;
}

/** A host on which no pid but this one is alive: the copied spawn's owner reads as dead, so it is a crash. */
const host: OwnerHost = { bootId: undefined, startTime: () => undefined, pidAlive: (pid) => pid === process.pid };

describe("a fork child's replayed ledger", () => {
  let dir: string;
  let childFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-fork-ledger-"));
    childFile = join(dir, "sibling.jsonl");
    writeFileSync(childFile, "");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** The parent's own open run, copied into the fork, and a turn the child wrote itself. */
  const copiedThenOwn = () => [spawn("sibling", childFile), assistant(1000, COPIED_AT - 900), assistant(10, COPIED_AT + 1000)];

  const options = {
    host,
    isLiveHere: () => false,
    lastActivity: () => undefined,
    now: COPIED_AT + 2000,
  };

  it("adopts no run it copied from the source session", () => {
    const entries = copiedThenOwn();
    const forked = header({ parentSession: "/sessions/parent.jsonl" });
    // The raw replay is the negative control: the copied spawn entry is open and its owner is dead, so
    // it reads as a crashed run of THIS session — which is how two parents resume one transcript.
    expect(replayLedger(entries, options).map((record) => record.id)).toEqual(["sibling"]);
    expect(replayLedger(ownEntries(forked, entries), options)).toEqual([]);
  });

  it("walked totals count the child's own entries, and follow no copied spawn", () => {
    const entries = copiedThenOwn();
    const forked = header({ parentSession: "/sessions/parent.jsonl" });
    const read = (file: string) => {
      const found = new Map([[join(dir, "fork.jsonl"), { header: forked, entries }]]).get(file);
      return found;
    };
    const walked = walkUsageTotals(spawnsOf([spawn("fork-child", join(dir, "fork.jsonl"))]), read);
    // Only the child's own turn is booked to it, and the sibling the parent spawned is not walked.
    expect([...walked.keys()]).toEqual(["fork-child"]);
    expect(walked.get("fork-child")?.input).toBe(10);
  });
});
