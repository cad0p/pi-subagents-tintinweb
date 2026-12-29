/**
 * subagent-role-e2e.test.ts — #310 over REAL child sessions: a spawned child records one `subagents:role`
 * entry in its own session, a child extension reads it from `session_start`, a resume adds no second copy,
 * and the entry never reaches the child's request.
 *
 * Only the model is scripted (faux provider). Every child runs through the real runAgent/resumeAgent path
 * and writes its own session file, so the assertions read pi's entries, not a fake session's methods.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/folder-trusted.js";
import {
  agentCall,
  type FauxResponder,
  type ManagerHandle,
  type PrintModeRun,
  runPrintMode,
  sendMessageCall,
} from "./helpers/print-mode-runner.js";
import { MANAGER_KEY } from "./helpers/subagents-harness.js";

vi.setConfig({ testTimeout: 90_000 });

/** The child-only extension that reports the role entries its own session holds at `session_start`. */
const PROBE = fileURLToPath(new URL("./fixtures/e2e-role-probe-ext.mjs", import.meta.url));
/** Where the probe collects one record per `session_start`. */
const ROLES = Symbol.for("pi-subagents.test:session-roles");

type ProbeRecord = { sessionId: string; file?: string; roles: Array<Record<string, unknown>> };

function probeRecords(): ProbeRecord[] {
  return (Reflect.get(globalThis, ROLES) as ProbeRecord[] | undefined) ?? [];
}

/** The probe's record for a session file — the child's, or the parent's for the file it opened. */
function probeRecordFor(file: string): ProbeRecord | undefined {
  return probeRecords().find((record) => record.file === file);
}

/** The run's manager, published by the extension on a global. */
function manager(): ManagerHandle | undefined {
  return Reflect.get(globalThis, MANAGER_KEY) as ManagerHandle | undefined;
}

/** The live manager record with this description. */
function liveRecord(description: string): (Record<string, unknown> & { settled?: boolean }) | undefined {
  return manager()?.listAgents().find((record) => record.description === description);
}

/** The text a model call sees: its system prompt and every message block's text, unescaped. */
function sawText(context: Context): string {
  const parts: string[] = [(context as { systemPrompt?: string }).systemPrompt ?? ""];
  for (const message of context.messages) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && "text" in block) parts.push(String(block.text));
      }
    }
  }
  return parts.join("\n");
}

function mentions(context: Context, text: string): boolean {
  return sawText(context).includes(text);
}

type Entry = { type: string; customType?: string; data?: unknown };

const entriesOf = (file: string): Entry[] => SessionManager.open(file).getEntries() as unknown as Entry[];
const roleEntriesOf = (file: string): Entry[] =>
  entriesOf(file).filter((entry) => entry.type === "custom" && entry.customType === "subagents:role");

/** Writes one frontmatter agent under the run's cwd; `extensions` loads the probe into that child only. */
function writeAgent(cwd: string, name: string, frontmatter: string, body: string): void {
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), `---
${frontmatter}---
${body}
`);
}

describe("the subagents:role entry — real child sessions (faux provider)", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "subagent-role-e2e-"));
    Reflect.deleteProperty(globalThis, ROLES);
    writeAgent(cwd, "probe", `description: Records its own role.
extensions: ${PROBE}
tools: read
`, "You probe.");
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    Reflect.deleteProperty(globalThis, ROLES);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("marks the child's session, readable from session_start, and leaves the request untouched", async () => {
    const childRequests: string[] = [];
    const prompt = "Work.";
    let parentCalls = 0;

    const respond: FauxResponder = async (context) => {
      const isParent = (context.tools ?? []).some((tool) => tool.name === "Agent");
      if (!isParent) {
        childRequests.push(sawText(context));
        return mentions(context, "Again.") ? "again done" : "child done";
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({
          description: "probe",
          name: "probe-role",
          subagent_type: "probe",
          prompt,
        });
      }
      if (parentCalls === 2) {
        const record = liveRecord("probe");
        await vi.waitFor(() => expect(record?.settled).toBe(true), { timeout: 60_000 });
        return sendMessageCall({ to: String(record?.id), message: "Again." });
      }
      return "done";
    };

    // The host loads the probe too, so its own session_start reports the absence the child's report is judged against.
    run = await runPrintMode({
      prompt: "Delegate to the probe.",
      cwd,
      persistSession: true,
      additionalExtensionPaths: [PROBE],
      respond,
      maxModelCalls: 20,
    });

    const record = run.subagents.find((entry) => entry.description === "probe");
    expect(record?.status).toBe("completed");
    const file = String(record?.sessionFile);
    const parentFile = run.parentSession.sessionManager.getSessionFile()!;

    // (a) the file: one entry, first after the header, naming the live record.
    const roles = roleEntriesOf(file);
    expect(roles).toHaveLength(1);
    expect(entriesOf(file)[0].customType).toBe("subagents:role");
    expect(roles[0].data).toEqual({
      v: 1,
      role: "subagent",
      id: record?.id,
      name: "probe-role",
      type: "probe",
      depth: 1,
    });
    expect(roleEntriesOf(parentFile)).toEqual([]);

    // (b) the ordering guarantee: the child's extension already saw it in its own session_start.
    const child = probeRecordFor(file);
    expect(child?.roles).toHaveLength(1);
    expect(child?.roles[0]).toMatchObject({ id: record?.id, name: "probe-role", type: "probe", depth: 1 });
    expect(probeRecordFor(parentFile)?.roles).toEqual([]);

    // (c) neither the prompt nor the request carries the entry.
    expect(childRequests).toHaveLength(2);
    for (const request of childRequests) {
      expect(request).not.toContain("subagents:role");
      expect(request).not.toContain('"role":"subagent"');
      expect(request).toContain(prompt);
    }

    // (d) the resume reopened the file and added no second entry.
    expect(childRequests.at(-1)).toContain("Again.");
    expect(roleEntriesOf(file)).toHaveLength(1);
    expect(probeRecordFor(file)?.roles).toHaveLength(1);
  });

  it("records a nested child's own depth and its spawner, leaving the parent's entry alone", async () => {
    const lead = "You are the lead.";
    writeAgent(cwd, "lead", `description: Leads a nested run.
allowed_subagents: all
tools: read
`, lead);
    let leadSpawned = false;
    let parentCalls = 0;

    const respond: FauxResponder = async (context) => {
      if (mentions(context, "Say HI")) return "HI";
      if (mentions(context, lead)) {
        if (leadSpawned) return "lead done";
        leadSpawned = true;
        return agentCall({ description: "helper", subagent_type: "general-purpose", prompt: "Say HI" });
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({ description: "lead", name: "lead-role", subagent_type: "lead", prompt: "Spawn a helper and report." });
      }
      return "done";
    };

    run = await runPrintMode({ prompt: "Delegate to the lead.", cwd, persistSession: true, respond, maxModelCalls: 30 });

    const leadRecord = run.subagents.find((entry) => entry.description === "lead");
    const helperRecord = run.subagents.find((entry) => entry.description === "helper");
    expect(helperRecord?.status).toBe("completed");

    // (e) the nested child records depth 2 and its spawning agent's id.
    const helperRoles = roleEntriesOf(String(helperRecord?.sessionFile));
    expect(helperRoles).toHaveLength(1);
    expect(helperRoles[0].data).toEqual({
      v: 1,
      role: "subagent",
      id: helperRecord?.id,
      type: "general-purpose",
      depth: 2,
      parentAgentId: leadRecord?.id,
    });

    // The parent's own entry is untouched: depth 1, no spawning agent.
    const leadRoles = roleEntriesOf(String(leadRecord?.sessionFile));
    expect(leadRoles).toHaveLength(1);
    expect(leadRoles[0].data).toEqual({
      v: 1,
      role: "subagent",
      id: leadRecord?.id,
      name: "lead-role",
      type: "lead",
      depth: 1,
    });
  });
});
