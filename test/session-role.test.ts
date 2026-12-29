import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { FORK_ENTRY_TYPE, ROLE_ENTRY_TYPE, readForkEntry, type SessionRole, writeRoleEntry } from "../src/session-role.js";

const role = (over: Partial<SessionRole> = {}): SessionRole => ({
  id: "a1b2c3d4e5f6",
  name: "probe",
  type: "Explore",
  depth: 1,
  ...over,
});

/** A real in-memory session: `getEntries` and `appendCustomEntry` are pi's, not a fake. */
const sessionManagerOf = () => SessionManager.inMemory("/tmp");

const roleEntries = (sessionManager: SessionManager) =>
  sessionManager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === ROLE_ENTRY_TYPE);

describe("the subagents:fork marker (#267)", () => {
  it("reads the boundary a fork recorded", () => {
    const sessionManager = sessionManagerOf();
    sessionManager.appendCustomEntry(FORK_ENTRY_TYPE, { v: 1, parentSession: "/sessions/parent.jsonl", forkPointId: "entry-7" });

    expect(readForkEntry(sessionManager.getEntries())).toEqual({
      parentSession: "/sessions/parent.jsonl",
      forkPointId: "entry-7",
    });
  });

  it("returns the last well-formed marker, skipping a malformed one instead of hiding the fork", () => {
    const sessionManager = sessionManagerOf();
    // A fork of a fork copies its parent's marker and appends its own; one bad payload must not turn
    // the reopen back into append mode.
    sessionManager.appendCustomEntry(FORK_ENTRY_TYPE, { v: 1, parentSession: "/sessions/grandparent.jsonl", forkPointId: "entry-3" });
    sessionManager.appendCustomEntry(FORK_ENTRY_TYPE, { v: 2, parentSession: 7 });

    expect(readForkEntry(sessionManager.getEntries())).toEqual({
      parentSession: "/sessions/grandparent.jsonl",
      forkPointId: "entry-3",
    });
  });

  it("returns undefined for a session that was not forked from another", () => {
    const sessionManager = sessionManagerOf();
    sessionManager.appendCustomEntry(ROLE_ENTRY_TYPE, { v: 1, role: "subagent", type: "Explore" });

    expect(readForkEntry(sessionManager.getEntries())).toBeUndefined();
  });
});

describe("the subagents:role entry (#310)", () => {
  it("records the child's role as its first entry, with every field it has", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role({ parentAgentId: "parent-uuid-0001", depth: 2 }));

    expect(sessionManager.getEntries()).toEqual([
      expect.objectContaining({
        type: "custom",
        customType: "subagents:role",
        data: { v: 1, role: "subagent", id: "a1b2c3d4e5f6", name: "probe", type: "Explore", depth: 2, parentAgentId: "parent-uuid-0001" },
      }),
    ]);
  });

  it("adds no message, so it never reaches the model's context", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role());

    expect(sessionManager.buildSessionContext().messages).toEqual([]);
    expect(roleEntries(sessionManager)).toHaveLength(1);
  });

  it("omits the keys the agent has no value for", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role({ id: undefined, name: undefined }));

    expect(Object.keys((roleEntries(sessionManager)[0] as { data: object }).data)).toEqual(["v", "role", "type", "depth"]);
  });

  it("reads an absent depth as top level, and writes nothing it does not know for a nested one", () => {
    const topLevel = sessionManagerOf();
    const nested = sessionManagerOf();

    writeRoleEntry(topLevel, role({ depth: undefined }));
    writeRoleEntry(nested, role({ depth: undefined, parentAgentId: "parent-uuid-0001" }));

    const dataOf = (sessionManager: SessionManager) => (roleEntries(sessionManager)[0] as { data: Record<string, unknown> }).data;
    expect(dataOf(topLevel).depth).toBe(1);
    // Nested, but no depth was recorded: the entry says nothing rather than contradict its own spawner.
    expect(dataOf(nested)).toEqual({ v: 1, role: "subagent", id: "a1b2c3d4e5f6", name: "probe", type: "Explore", parentAgentId: "parent-uuid-0001" });
  });

  it("appends once per agent id, so a resume cannot write a second copy", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role());
    writeRoleEntry(sessionManager, role());

    expect(roleEntries(sessionManager)).toHaveLength(1);
  });

  it("finds this agent's entry anywhere in the file, not only as the last entry", () => {
    const sessionManager = sessionManagerOf();
    writeRoleEntry(sessionManager, role());
    sessionManager.appendCustomEntry("someone-else", { note: "after it" });
    sessionManager.appendSessionInfo("named after it");

    writeRoleEntry(sessionManager, role());

    expect(roleEntries(sessionManager)).toHaveLength(1);
  });

  it("does not re-append for a changed name: the name is what the spawn recorded", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role({ name: "probe" }));
    writeRoleEntry(sessionManager, role({ name: "renamed" }));

    expect(roleEntries(sessionManager)).toHaveLength(1);
    expect((roleEntries(sessionManager)[0] as { data: { name: string } }).data.name).toBe("probe");
  });

  it("appends for a different id, which is what a fork's copied parent entry needs", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role({ id: "parent-uuid-0001" }));
    writeRoleEntry(sessionManager, role({ id: "child-uuid-00001", parentAgentId: "parent-uuid-0001" }));

    expect(roleEntries(sessionManager).map((entry) => (entry as { data: { id: string } }).data.id)).toEqual([
      "parent-uuid-0001",
      "child-uuid-00001",
    ]);
  });

  it("appends an id-less entry on a fresh manager", () => {
    const sessionManager = sessionManagerOf();

    writeRoleEntry(sessionManager, role({ id: undefined }));

    expect(roleEntries(sessionManager)).toHaveLength(1);
  });

  it("skips malformed entries instead of throwing on them", () => {
    const sessionManager = sessionManagerOf();
    sessionManager.appendCustomEntry(ROLE_ENTRY_TYPE);
    sessionManager.appendCustomEntry(ROLE_ENTRY_TYPE, { id: 7 });
    sessionManager.appendCustomEntry("someone-else", { id: "a1b2c3d4e5f6" });

    writeRoleEntry(sessionManager, role());

    expect(roleEntries(sessionManager)).toHaveLength(3);
    expect((roleEntries(sessionManager).at(-1) as { data: unknown }).data).toEqual({
      v: 1,
      role: "subagent",
      id: "a1b2c3d4e5f6",
      name: "probe",
      type: "Explore",
      depth: 1,
    });
  });
});
