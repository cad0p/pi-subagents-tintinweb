/**
 * agent-addressing.test.ts — what a caller's `to` resolves to: a name, an id, a
 * unique id prefix, `"@parent"`, `"main"`, or a wildcard.
 *
 * Resolution returns data, never a tool result: each surface renders the same
 * decision its own way (a tool result, an RPC error). The specials are checked
 * first because the name charset makes them unnameable; a name can never shadow
 * an id because an id-shaped name is refused at validation.
 */
import { describe, expect, it } from "vitest";
import { resolveTarget, wildcardTargets } from "../src/agent-access.js";
import { assertAgentName } from "../src/agent-name.js";
import type { AgentRecord } from "../src/types.js";

/** Two ids that share a 5-character prefix, so `065a8` is genuinely ambiguous. */
const A_ID = "065a8d25-aaaa-4aaa-8aaa-000000000001";
const B_ID = "065a8e11-bbbb-4bbb-8bbb-000000000002";
const C_ID = "7f3c21aa-cccc-4ccc-8ccc-000000000003";
const PARENT_ID = "9e8d7c6b-aaaa-4aaa-8aaa-000000000004";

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

const audit = record(A_ID, { name: "audit" });
const other = record(B_ID);
const recon = record(C_ID, { name: "recon", status: "completed" });
const parent = record(PARENT_ID, { name: "lead" });
const records = [audit, other, recon, parent];

describe("resolveTarget", () => {
  it("resolves a name", () => {
    expect(resolveTarget("audit", { records, sender: "main" })).toEqual({ kind: "agent", record: audit });
  });

  it("resolves an exact id", () => {
    expect(resolveTarget(A_ID, { records, sender: "main" })).toEqual({ kind: "agent", record: audit });
  });

  it("resolves a unique 4-character id prefix", () => {
    expect(resolveTarget("7f3c", { records, sender: "main" })).toEqual({ kind: "agent", record: recon });
  });

  it("matches a name case-insensitively", () => {
    expect(resolveTarget("AUDIT", { records, sender: "main" })).toEqual({ kind: "agent", record: audit });
  });

  it("resolves @parent to the sender's parent record", () => {
    const child = record(B_ID, { parentAgentId: PARENT_ID });
    expect(
      resolveTarget("@parent", { records: [parent, child], sender: { agentId: B_ID }, senderRecord: child }),
    ).toEqual({ kind: "agent", record: parent });
  });

  it("refuses @parent from the main session, which has none", () => {
    expect(resolveTarget("@parent", { records, sender: "main" })).toEqual({
      kind: "refused",
      code: "invalid",
      reason: 'The main session has no parent. Address an agent by name or id, or use "*".',
    });
  });

  it("resolves main from a subagent, whose parent is the main session", () => {
    const topLevel = record(B_ID);
    expect(resolveTarget("main", { records: [topLevel], sender: { agentId: B_ID }, senderRecord: topLevel })).toEqual({
      kind: "main",
    });
  });

  it("refuses main from the main session", () => {
    expect(resolveTarget("main", { records, sender: "main" })).toEqual({
      kind: "refused",
      code: "invalid",
      reason: 'You are main; the message was not delivered. Address an agent by name or id, or use "*".',
    });
  });

  it("refuses a message that resolves to its sender", () => {
    expect(resolveTarget("audit", { records, sender: { agentId: A_ID }, senderRecord: audit })).toEqual({
      kind: "refused",
      code: "self",
      reason: '"audit" is you; a message to yourself is not delivered.',
    });
  });

  it("refuses an empty to field", () => {
    expect(resolveTarget("   ", { records, sender: "main" })).toEqual({
      kind: "refused",
      code: "invalid",
      reason: 'The "to" field is empty; name an agent by name, id or wildcard.',
    });
  });

  it("names an ambiguous prefix's candidates, with the one that has a name", () => {
    const target = resolveTarget("065a8", { records, sender: "main" });
    expect(target.kind).toBe("refused");
    if (target.kind !== "refused") throw new Error("expected a refusal");
    expect(target.reason).toContain("matches 2 agents");
    expect(target.reason).toContain("audit (065a8d25)");
  });

  it("keeps the not-found text for a query nothing answers", () => {
    expect(resolveTarget("ghost", { records, sender: "main" })).toEqual({
      kind: "refused",
      code: "not-found",
      reason:
        'No agent "ghost" exists in this process: it was evicted, or the process that owned it exited. Nothing was delivered. Start a new Agent if that work is still needed.',
    });
  });

  it("adds the prefix-length sentence to a miss for a query shorter than an id prefix", () => {
    const short = resolveTarget("gho", { records, sender: "main" });
    expect(short.kind === "refused" && short.reason).toContain(
      'No agent "gho" exists in this process: it was evicted, or the process that owned it exited. An id prefix needs at least 4 characters. Nothing was delivered.',
    );
    // The same miss at the four-character floor carries no length sentence.
    const long = resolveTarget("ghos", { records, sender: "main" });
    expect(long.kind === "refused" && long.reason).not.toContain("An id prefix needs at least");
    // An empty query is refused before the resolver: no id was looked up, so no note.
    const empty = resolveTarget("", { records, sender: "main" });
    expect(empty.kind === "refused" && empty.reason).not.toContain("An id prefix needs at least");
  });

  it("refuses a name that could shadow an id or an id prefix at validation", () => {
    expect(() => assertAgentName("deadbeef", [])).toThrow(/looks like an agent id/);
    expect(() => assertAgentName("1a2b", [])).toThrow(/looks like an agent id/);
  });

  it("returns every refusal as data, with no tool shape in it", () => {
    const refusals = [
      resolveTarget("", { records, sender: "main" }),
      resolveTarget("@parent", { records, sender: "main" }),
      resolveTarget("main", { records, sender: "main" }),
      resolveTarget("audit", { records, sender: { agentId: A_ID }, senderRecord: audit }),
      resolveTarget("065a8", { records, sender: "main" }),
      resolveTarget("ghost", { records, sender: "main" }),
      resolveTarget("@parent", { records, sender: { agentId: B_ID }, senderRecord: record(B_ID, { parentAgentId: "gone-1" }) }),
    ];
    for (const target of refusals) {
      expect(target.kind).toBe("refused");
      if (target.kind !== "refused") continue;
      expect(typeof target.reason).toBe("string");
      expect(target).not.toHaveProperty("content");
      expect(target).not.toHaveProperty("isError");
    }
  });
});

describe("wildcardTargets", () => {
  const settled = record("7f3c21aa-cccc-4ccc-8ccc-000000000003", { name: "recon", status: "completed" });
  const unnamedRunning = record("aaaa1111-1111-1111-1111-000000000001");
  const unnamedQueued = record("aaaa1111-1111-1111-1111-000000000002", { status: "queued" });
  const namedRunning = record("bbbb2222-2222-2222-2222-000000000001", { name: "voice-a" });
  const namedQueued = record("bbbb2222-2222-2222-2222-000000000002", { name: "voice-b", status: "queued" });
  const likeVoice = record("cccc3333-3333-3333-3333-000000000001", { name: "revoice" });
  const all = [settled, unnamedRunning, unnamedQueued, namedRunning, namedQueued, likeVoice];

  it("'*' reaches every running and queued agent, and no settled one", () => {
    expect(wildcardTargets(all, "*")).toEqual([unnamedRunning, unnamedQueued, namedRunning, namedQueued, likeVoice]);
  });

  it("never reaches the sender", () => {
    expect(wildcardTargets(all, "*", namedRunning.id)).toEqual([unnamedRunning, unnamedQueued, namedQueued, likeVoice]);
  });

  it("matches names only, case-insensitively, and never an unnamed record", () => {
    expect(wildcardTargets(all, "VOICE-*")).toEqual([namedRunning, namedQueued]);
  });

  it("treats every character but * as literal", () => {
    expect(wildcardTargets(all, "revo*")).toEqual([likeVoice]);
    expect(wildcardTargets(all, "voice?")).toEqual([]);
  });

  it("reaches nothing when the pattern matches only settled records", () => {
    expect(wildcardTargets(all, "recon")).toEqual([]);
  });

  it("resolves a wildcard as data through resolveTarget", () => {
    expect(resolveTarget("voice-*", { records: all, sender: "main" })).toEqual({
      kind: "wildcard",
      targets: [namedRunning, namedQueued],
    });
    expect(resolveTarget("nobody-*", { records: all, sender: "main" })).toEqual({ kind: "wildcard", targets: [] });
  });
});
