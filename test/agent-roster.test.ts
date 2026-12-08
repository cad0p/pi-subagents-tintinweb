/**
 * agent-roster.test.ts — the ListAgents tool: eight fields per agent, one line
 * each, and the last-report line's fallback order.
 *
 * The roster is a snapshot of every record the manager holds, nested children
 * included, so any-to-any addressing is usable: a caller can see its peers and
 * which agent owns each one.
 */
import { describe, expect, it } from "vitest";
import { createListAgentsTool, lastReportLine, renderRoster } from "../src/agent-roster.js";
import { EXCLUDED_TOOL_NAMES } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentRecord } from "../src/types.js";
import { formatMs } from "../src/ui/agent-display.js";

const A_ID = "1a2b3c4d-5e6f-789a-bcde-000000000001";
const P_ID = "9e8d7c6b-aaaa-4aaa-8aaa-000000000004";

function record(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    type: "Explore",
    description: "audit the docs",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  };
}

describe("renderRoster", () => {
  it("prints one line per record with all eight fields", () => {
    const parent = record(P_ID, { name: "recon", type: "Plan", description: "lead the audit" });
    const child = record(A_ID, {
      name: "audit",
      parentAgentId: P_ID,
      startedAt: 1_000,
      completedAt: 3_500,
      status: "completed",
      toolUses: 3,
      currentTool: "grep",
      result: "the docs agree",
    });
    const lines = renderRoster([child, parent]).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `Name: audit | Id: ${A_ID} | Owner: recon | Type: Explore | Status: completed | Elapsed: ${formatMs(2_500)} | Tool: grep | Last: the docs agree`,
    );
    expect(lines[1]).toContain("Name: recon | Id: " + P_ID + " | Owner: main");
  });

  it("prints the type id a caller passes back as subagent_type, not its display name", () => {
    // The general-purpose agent's display name is "Agent": a roster printing it names no type at all.
    expect(renderRoster([record(A_ID, { type: "general-purpose" })])).toContain("Type: general-purpose |");
  });

  it("prints a custom agent's type id, not its display_name", () => {
    registerAgents(new Map([["escalation", {
      name: "escalation",
      displayName: "Design | Escalation",
      description: "design work",
      extensions: true,
      skills: true,
    }]]));
    try {
      const line = renderRoster([record(A_ID, { type: "escalation" })]);
      expect(line).toContain("Type: escalation |");
      expect(line).not.toContain("Design");
    } finally {
      registerAgents(new Map());
    }
  });

  it("prints a dash for an unnamed agent's name and for no current tool", () => {
    const line = renderRoster([record(A_ID, { status: "queued", startedAt: Date.now() - 5_000 })]);
    expect(line).toContain("Name: - ");
    expect(line).toContain("Tool: -");
  });

  it("names an owner by its address, falling back to the raw id when the parent record is gone", () => {
    const named = record(P_ID, { name: "recon" });
    expect(renderRoster([record(A_ID, { parentAgentId: P_ID }), named])).toContain("Owner: recon");
    const orphan = record(A_ID, { parentAgentId: P_ID });
    expect(renderRoster([orphan])).toContain("Owner: " + P_ID);
  });

  it("counts a running run up, a settled one start-to-end, and a queued one from spawn", () => {
    const running = renderRoster([record(A_ID, { startedAt: Date.now() - 1_000 })]);
    expect(running).toContain("(running)");
    const settled = renderRoster([record(A_ID, { startedAt: 1_000, completedAt: 3_500, status: "completed" })]);
    expect(settled).toContain("Elapsed: " + formatMs(2_500) + " |");
    const queued = renderRoster([record(A_ID, { startedAt: Date.now() - 5_000, status: "queued" })]);
    expect(queued).not.toContain("(running)");
    expect(queued).toMatch(/Elapsed: \d+\.\ds \|/);
  });

  it("reads an empty roster as a sentence, not an error", () => {
    expect(renderRoster([])).toBe("No agents in this process.");
  });
});

describe("lastReportLine", () => {
  it("is the last non-empty line of the result", () => {
    expect(lastReportLine(record(A_ID, { result: "first line\n\nlast line\n" }))).toBe("last line");
  });

  it("strips the worktree tail the extension appends", () => {
    const result = "done: two files touched\n\n---\nChanges saved to branch `pi-agent-1a2b3c4d`. Merge with: `git merge pi-agent-1a2b3c4d`";
    expect(lastReportLine(record(A_ID, { result }))).toBe("done: two files touched");
    const noChange = "done\n\n---\nNo new changes; this agent's earlier changes are on branch `pi-agent-x`.";
    expect(lastReportLine(record(A_ID, { result: noChange }))).toBe("done");
  });

  it("falls back to the error when there is no result", () => {
    expect(lastReportLine(record(A_ID, { status: "error", error: "provider failed\nretry later" }))).toBe("retry later");
  });

  it("prefers the result over the error, as the notification does", () => {
    expect(lastReportLine(record(A_ID, { status: "error", result: "partial answer", error: "cut" }))).toBe("partial answer");
  });

  it("falls back to the latest checkpoint, then the description", () => {
    expect(lastReportLine(record(A_ID, { lastCheckpoint: { turn: 2, summary: "halfway there" } }))).toBe("halfway there");
    expect(lastReportLine(record(A_ID, { description: "audit the docs" }))).toBe("audit the docs");
  });

  it("is one line and at most 160 characters", () => {
    const line = lastReportLine(record(A_ID, { result: "a".repeat(200) + "\nsecond" }));
    expect(line).toBe("second");
    expect(lastReportLine(record(A_ID, { result: "b".repeat(200) })).length).toBe(160);
    expect(lastReportLine(record(A_ID, { result: "tab\there" }))).toBe("tab here");
  });
});

describe("createListAgentsTool", () => {
  it("registers under the name the child exclusion list holds", () => {
    // One source for the name: a rename in the roster would otherwise stop excluding the tool from a child that
    // did not opt into nesting.
    expect(EXCLUDED_TOOL_NAMES).toContain(createListAgentsTool(() => []).name);
  });

  it("takes no parameters and reads the list per call", async () => {
    const records: AgentRecord[] = [];
    const tool = createListAgentsTool(() => records);
    const schema = tool.parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual([]);
    const empty = await tool.execute("call-1", {}, undefined, undefined, undefined as never);
    expect(empty.content[0]).toEqual({ type: "text", text: "No agents in this process." });
    records.push(record(A_ID, { name: "audit" }));
    const listed = await tool.execute("call-2", {}, undefined, undefined, undefined as never);
    const text = listed.content[0]?.type === "text" ? listed.content[0].text : "";
    expect(text).toContain("Name: audit");
  });
});
