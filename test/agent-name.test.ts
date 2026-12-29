/**
 * agent-name.test.ts — a readable agent name: what one may be, who holds it, and
 * when it is free again.
 *
 * The rules are the plan's: 1-64 characters of [A-Za-z0-9_-], trimmed, not a
 * reserved word, not id-shaped, and unique case-insensitively over every record
 * the manager holds, draining pools included. The name is reserved when the spawn
 * is accepted (queued or not) and freed when the record is evicted.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { agentLabel, assertAgentName, freeName } from "../src/agent-name.js";
import type { DrainingPool } from "../src/reload-handover.js";
import type { AgentRecord } from "../src/types.js";

const A_ID = "1a2b3c4d-5e6f-789a-bcde-000000000001";
const B_ID = "7f3c21aa-cccc-4ccc-8ccc-000000000002";

function record(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    type: "Explore",
    description: `agent ${id}`,
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  };
}

function draining(records: AgentRecord[]): DrainingPool {
  return { runningCount: () => 0, abortAll: () => 0, dispose: () => {}, ownAgents: () => records };
}

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "p302-name-"));
  dirs.push(dir);
  const file = join(dir, "session.jsonl");
  writeFileSync(file, "{}\n");
  return file;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("assertAgentName validation", () => {
  const refused = [
    ["", "an empty name"],
    ["a".repeat(65), "65 characters"],
    ["a b", "a space"],
    ["audit/docs", "a slash"],
    ["@audit", "an at sign"],
    ["main", "main"],
    ["USER", "user, in another case"],
    ["system", "system"],
    ["team-lead", "team-lead"],
    ["deadbeef", "8 hex characters, an id prefix"],
    ["deadbeef-12", "8 hex plus a dash and hex, an id prefix"],
    ["1a2b3c4d-5e6f-789", "a full 17-character id"],
    ["1a2b", "the 4-character shortest id lookup"],
  ];

  it.each(refused)("refuses %j (%s)", (name) => {
    expect(() => assertAgentName(name, [])).toThrow(/is not valid|looks like an agent id/);
  });

  it("states the rule once, for a character the name grammar refuses", () => {
    expect(() => assertAgentName("a b", [])).toThrow(
      'Agent name "a b" is not valid: use 1-64 letters, digits, "_" or "-", and not "main", "user", "system" or "team-lead".',
    );
  });

  it("says why an id-shaped name is refused", () => {
    expect(() => assertAgentName("deadbeef", [])).toThrow(
      'Agent name "deadbeef" looks like an agent id. Pick a name a human can read.',
    );
  });

  it.each(["abc", "dead-beef", "AUDIT_1", "voice-a", "a".repeat(64)])("accepts %j", (name) => {
    expect(assertAgentName(name, [])).toBe(name);
  });

  it("returns the trimmed form", () => {
    expect(assertAgentName("  audit  ", [])).toBe("audit");
  });
});

describe("agentLabel", () => {
  it("names the type by the id subagent_type takes, not its display name", () => {
    const labelled = agentLabel(record(A_ID, { name: "audit", type: "general-purpose" }));
    expect(labelled).toBe("audit (general-purpose)");
  });

  it("is the bare type id for an unnamed record", () => {
    expect(agentLabel(record(A_ID, { type: "general-purpose" }))).toBe("general-purpose");
  });
});

describe("name uniqueness", () => {
  it("refuses a name a nested record holds, in any case, naming the holder", () => {
    const holder = record(A_ID, { name: "Audit", type: "Explore", description: "audit the docs" });
    expect(() => assertAgentName("audit", [record(B_ID), holder])).toThrow(
      'Agent name "audit" is already used by agent Audit (Explore) — id 1a2b3c4d, "audit the docs". Pick another name, or stop that agent first.',
    );
  });

  it("sees a record a draining activation still holds", () => {
    const manager = new AgentManager();
    const holder = record(A_ID, { name: "audit", description: "audit run" });
    manager.setDrainingPools([draining([holder])]);
    expect(manager.listAgents()).toContain(holder);
    expect(() => assertAgentName("audit", manager.listAgents())).toThrow(/already used by agent audit/);
  });

  it("does not count the spawn's own fixed id as a holder", () => {
    const records = [record(A_ID, { name: "audit" })];
    expect(assertAgentName("audit", records, A_ID)).toBe("audit");
  });

  it("frees the name when clearCompleted removes the record, keeping the session file", () => {
    const file = tempFile();
    const manager = new AgentManager();
    manager.adoptInterrupted([
      record(A_ID, { name: "audit", status: "completed", completedAt: Date.now(), settled: true, persistSession: true, sessionFile: file }),
    ]);
    expect(freeName("audit", manager.listAgents())).toBe(false);
    manager.clearCompleted();
    expect(freeName("audit", manager.listAgents())).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it("frees the name when the eviction timer removes the record, keeping the session file", () => {
    vi.useFakeTimers();
    const file = tempFile();
    const manager = new AgentManager();
    manager.setEvictAfterMinutes(1);
    manager.adoptInterrupted([
      record(A_ID, {
        name: "audit",
        status: "completed",
        completedAt: Date.now() - 61_000,
        settled: true,
        resultDelivered: true,
        persistSession: true,
        sessionFile: file,
      }),
    ]);
    expect(freeName("audit", manager.listAgents())).toBe(false);
    // An adopted record's window starts at the adoption, not at the end its ledger recorded: the first tick, one
    // evictAfterMinutes after the adoption, must still find it.
    vi.advanceTimersByTime(60_000);
    expect(freeName("audit", manager.listAgents())).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(freeName("audit", manager.listAgents())).toBe(true);
    expect(existsSync(file)).toBe(true);
  });
});

describe("freeName", () => {
  const cases: { name: string; records: AgentRecord[] }[] = [
    { name: "audit", records: [] },
    { name: "audit", records: [record(A_ID, { name: "audit" })] },
    { name: "AUDIT", records: [record(A_ID, { name: "audit" })] },
    { name: "audit", records: [record(A_ID, { name: "recon" })] },
    { name: "dead-beef", records: [record(A_ID, { name: "dead-beef" })] },
    { name: "abc", records: [record(A_ID), record(B_ID)] },
  ];

  it.each(cases)("agrees with assertAgentName for $name", ({ name, records }) => {
    let thrown = false;
    try {
      assertAgentName(name, records);
    } catch {
      thrown = true;
    }
    expect(freeName(name, records)).toBe(!thrown);
  });
});
