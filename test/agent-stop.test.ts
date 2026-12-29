/**
 * agent-stop.test.ts — `TaskStop`'s resolution, its refusals and its two results (#303).
 *
 * The subtree walk is private, so every branch — child, grandchild, sibling, parent
 * and a missing chain link — is asserted through `resolveStopTarget`. The tool's
 * execute body is five lines over these texts, so the two results are pinned byte for
 * byte here.
 */
import { describe, expect, it, vi } from "vitest";
import { createTaskStopTool, resolveStopTarget } from "../src/agent-stop.js";
import { getStatusNote } from "../src/status-note.js";
import type { AgentRecord } from "../src/types.js";

function record(overrides: Partial<AgentRecord> & { id: string }): AgentRecord {
  return {
    type: "general-purpose",
    description: "d",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    turnCount: 0,
    ...overrides,
  } as AgentRecord;
}

const lead = record({ id: "22222222-lead", name: "lead", type: "scout" });
const leaf = record({ id: "33333333-leaf", name: "leaf", parentAgentId: lead.id });
const grandchild = record({ id: "12121212-grand", name: "grandchild", status: "queued", parentAgentId: leaf.id });
const sibling = record({ id: "44444444-sib", name: "sibling" });
const twinA = record({ id: "abcdef01-a" });
const twinB = record({ id: "abcdef02-b" });
const settled = record({ id: "55555555-done", name: "done", status: "completed", completedAt: Date.now() });
const paused = record({ id: "88888888-paused", name: "paused", status: "stopped", endedBy: "pause", parentAgentId: lead.id, completedAt: Date.now() });
const orphan = record({ id: "66666666-orphan", name: "orphan", parentAgentId: "gone-parent" });

const records = [lead, leaf, grandchild, sibling, twinA, twinB, settled, paused, orphan];
const noAdopting = () => [];

describe("resolveStopTarget", () => {
  it("resolves one agent by name, exact id and a four-character prefix", () => {
    expect(resolveStopTarget("lead", records, "main", noAdopting)).toEqual({ kind: "stop", record: lead });
    expect(resolveStopTarget(lead.id, records, "main", noAdopting)).toEqual({ kind: "stop", record: lead });
    expect(resolveStopTarget("2222", records, "main", noAdopting)).toEqual({ kind: "stop", record: lead });
  });

  it("refuses an empty task_id", () => {
    expect(resolveStopTarget("  ", records, "main", noAdopting)).toEqual({
      kind: "refused",
      reason: 'The "task_id" field is empty; name an agent by name or id.',
    });
  });

  it("refuses a wildcard, main and @parent before the resolver", () => {
    for (const query of ["*", "voice-*"]) {
      expect(resolveStopTarget(query, records, "main", noAdopting)).toEqual({
        kind: "refused",
        reason:
          "A wildcard does not stop anything: name one agent by name or id, or call TaskStop once per agent. Nothing was stopped.",
      });
    }
    for (const query of ["main", "MAIN", "@parent"]) {
      expect(resolveStopTarget(query, records, "main", noAdopting)).toEqual({
        kind: "refused",
        reason: `"${query}" names no agent you can stop: TaskStop takes one agent in your subtree, by name or id. Nothing was stopped.`,
      });
    }
  });

  it("refuses an ambiguous prefix with the ambiguous-agent text", () => {
    const resolved = resolveStopTarget("abcdef", records, "main", noAdopting);
    expect(resolved.kind).toBe("refused");
    expect(resolved.kind === "refused" && resolved.reason).toContain('Agent id "abcdef" matches 2 agents');
  });

  it("refuses the caller itself", () => {
    expect(resolveStopTarget("lead", records, { agentId: lead.id }, noAdopting)).toEqual({
      kind: "refused",
      reason: '"lead" is you; TaskStop does not stop the caller. Nothing was stopped.',
    });
  });

  it("accepts a direct child and a grandchild, and refuses a sibling naming its owner", () => {
    const asLead = { agentId: lead.id };
    expect(resolveStopTarget("leaf", records, asLead, noAdopting)).toEqual({ kind: "stop", record: leaf });
    expect(resolveStopTarget("grandchild", records, asLead, noAdopting)).toEqual({ kind: "stop", record: grandchild });
    expect(resolveStopTarget("sibling", records, asLead, noAdopting)).toEqual({
      kind: "refused",
      reason:
        'Agent "sibling (general-purpose)" (id 44444444-sib) is not in your subtree: its owner is main. Nothing was stopped. Stop an agent you spawned, or one of its descendants.',
    });
  });

  it("lets main stop every record, including a nested grandchild", () => {
    for (const target of [lead, leaf, grandchild, sibling, twinA, settled]) {
      expect(resolveStopTarget(target.id, records, "main", noAdopting)).toEqual({ kind: "stop", record: target });
    }
  });

  it("names a gone parent by its raw id when the chain link is missing", () => {
    expect(resolveStopTarget("orphan", records, { agentId: lead.id }, noAdopting)).toEqual({
      kind: "refused",
      reason:
        'Agent "orphan (general-purpose)" (id 66666666-orphan) is not in your subtree: its owner is gone-parent. Nothing was stopped. Stop an agent you spawned, or one of its descendants.',
    });
  });

  it("answers the hand-over text for one id and for a prefix that matches two", () => {
    const adopting = () => ["77777777-hand", "77777788-hand"];
    expect(resolveStopTarget("7777", records, "main", adopting)).toEqual({
      kind: "refused",
      reason:
        'Agent id "7777" is handing over after a reload and has no record to stop yet: try again in a moment. Nothing was stopped.',
    });
  });

  it("notes a query too short to be an id prefix, and only then", () => {
    const miss = (query: string) => {
      const refused = resolveStopTarget(query, records, "main", noAdopting);
      return refused.kind === "refused" ? refused.reason : "";
    };
    expect(miss("abc")).toContain(" An id prefix needs at least 4 characters.");
    expect(miss("abc")).toContain('No agent "abc" exists in this process');
    // A four-character query is a legal prefix; a miss for one names nothing about length.
    expect(miss("zzzz")).not.toContain("An id prefix needs at least");
    // An empty query is refused before the resolver, so there is no id to report on.
    expect(miss("")).toBe('The "task_id" field is empty; name an agent by name or id.');
    expect(miss("  ")).not.toContain("An id prefix needs at least");
  });

  it("lists the caller's running, queued and paused subtree on a miss, and never another settled record or the caller", () => {
    const miss = resolveStopTarget("nope", records, { agentId: lead.id }, noAdopting);
    expect(miss.kind === "refused" && miss.reason).toBe(
      'No agent "nope" exists in this process: it was evicted, or the process that owned it exited. Nothing was stopped. Agents you can stop: leaf, grandchild, paused.',
    );
    const empty = resolveStopTarget("nope", records, { agentId: grandchild.id }, noAdopting);
    expect(empty.kind === "refused" && empty.reason).toContain("Nothing in your subtree is running, queued or paused.");
    const settledIsNotListed = resolveStopTarget("nope", records, "main", noAdopting);
    expect(settledIsNotListed.kind === "refused" && settledIsNotListed.reason).not.toContain("done");
  });
});

function toolWith(overrides: { stop?: (id: string, by: "main" | { agentId: string }) => boolean; caller?: () => "main" | { agentId: string } }) {
  return createTaskStopTool({
    records: () => records,
    caller: overrides.caller ?? (() => "main"),
    adopting: noAdopting,
    stop: overrides.stop ?? (() => true),
  });
}

describe("TaskStop tool", () => {
  it("stops the resolved id and reports the stop as accepted, naming the owner", async () => {
    const stop = vi.fn(() => true);
    const tool = toolWith({ stop, caller: () => ({ agentId: lead.id }) });
    const result = await tool.execute("tc", { task_id: "leaf" }, undefined, undefined, undefined as never);

    expect(stop).toHaveBeenCalledWith(leaf.id, { agentId: lead.id });
    expect(result.content[0]).toEqual({
      type: "text",
      text: 'Stopped "leaf (general-purpose)" (id 33333333-leaf): the stop was accepted; it unwinds now and its owner, lead, is notified.',
    });
    expect(result.isError).toBeFalsy();
  });

  it("takes a paused child, and says the pause is cleared rather than that a run unwinds", async () => {
    // The record a stop takes is read before the stop, which clears it: the answer describes the pause, not the stop.
    const stop = vi.fn(() => {
      paused.endedBy = "stop";
      return true;
    });
    const tool = toolWith({ stop });
    const result = await tool.execute("tc", { task_id: "paused" }, undefined, undefined, undefined as never);

    expect(stop).toHaveBeenCalledWith(paused.id, "main");
    expect(result.content[0]).toEqual({
      type: "text",
      text: 'Stopped "paused (general-purpose)" (id 88888888-paused): its pause is cleared, so lead is no longer told to continue it; its result stays in the record until it is evicted.',
    });
    expect(result.isError).toBeFalsy();
    paused.endedBy = "pause";
  });

  it("answers the not-running line when abort did not take the stop, as a FAILED result", async () => {
    const tool = toolWith({ stop: () => false });
    const result = await tool.execute("tc", { task_id: "done" }, undefined, undefined, undefined as never);

    expect(result.content[0]).toEqual({
      type: "text",
      text: 'Agent "done (general-purpose)" (id 55555555-done) is not running (status: completed). Nothing was stopped.',
    });
    expect(result.isError).toBe(true);
  });

  it("returns a refusal as a FAILED result, so codemode cannot read it as success", async () => {
    const tool = toolWith({});
    const result = await tool.execute("tc", { task_id: "*" }, undefined, undefined, undefined as never);

    expect((result.content[0] as { text: string }).text).toContain("A wildcard does not stop anything");
    expect(result.isError).toBe(true);
  });

  it("carries the shared definition", () => {
    const tool = toolWith({});
    expect(tool.name).toBe("TaskStop");
    expect(tool.label).toBe("TaskStop");
    expect(tool.parameters).toBeDefined();
  });
});

describe("a stopped run's status note names who stopped it", () => {
  const stopped = (stoppedBy: AgentRecord["stoppedBy"], parentAgentId?: string) => getStatusNote({ status: "stopped", endedBy: "stop", stoppedBy, parentAgentId });

  it("the user, when no model or extension stopped it", () => {
    expect(stopped(undefined)).toContain("(STOPPED BY THE USER before completion");
  });

  it("main, when main's model called TaskStop", () => {
    expect(stopped("main", lead.id)).toContain("(STOPPED BY main WITH TaskStop before completion");
  });

  it("YOU, when main stopped its own child", () => {
    expect(stopped("main")).toContain("(STOPPED BY YOU WITH TaskStop before completion");
  });

  it("the owner itself as YOU, when the agent reading the note called TaskStop", () => {
    expect(stopped({ agentId: lead.id }, lead.id)).toContain("(STOPPED BY YOU WITH TaskStop before completion");
  });

  it("an ancestor agent by id, when it stopped a grandchild", () => {
    expect(stopped({ agentId: lead.id }, leaf.id)).toContain(`(STOPPED BY AGENT ${lead.id} WITH TaskStop before completion`);
  });

  it("another extension, when the stop came over subagents:rpc:stop", () => {
    expect(stopped("rpc")).toContain("(STOPPED BY ANOTHER EXTENSION (subagents:rpc:stop) before completion");
  });

  it("never names THE USER for a model's or an extension's stop", () => {
    for (const by of ["main", "rpc", { agentId: lead.id }] as const) expect(stopped(by, leaf.id)).not.toContain("THE USER");
  });
});
