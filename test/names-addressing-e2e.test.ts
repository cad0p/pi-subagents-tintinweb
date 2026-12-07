/**
 * names-addressing-e2e.test.ts — a name through REAL sessions.
 *
 * The faux model drives a real parent and a real child session: the name
 * reaches the child's pi session file and the roster, and a second spawn under
 * the same name is refused with the holder named.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, assistantText, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

const isParent = (ctx: Context) => (ctx.tools ?? []).some((t) => t.name === "Agent");
const toolResults = (ctx: Context, name: string) =>
  ctx.messages.filter((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === name);

describe("names and addressing (faux provider, real sessions)", () => {
  let run: PrintModeRun | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("names the child's session, lists it in the roster and refuses a second holder", async () => {
    run = await runPrintMode({
      persistSession: true,
      prompt: "Spawn two agents named audit, then list them.",
      respond: (ctx) => {
        if (!isParent(ctx)) return "DONE";
        const agentResults = toolResults(ctx, "Agent").length;
        if (agentResults === 0) return agentCall({ name: "audit", description: "audit run", prompt: "Reply DONE." });
        // A second spawn under the same name: refused, with the holder named.
        if (agentResults === 1) return agentCall({ name: "audit", description: "second audit", prompt: "Reply DONE." });
        if (toolResults(ctx, "ListAgents").length === 0) return fauxToolCall("ListAgents", {});
        return "done";
      },
    });

    const textOf = (m: { content?: unknown }) =>
      (m.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("");
    const results = toolResults(run.parentSession, "Agent").map(textOf);
    expect(results[0]).toContain("Agent started in background");
    expect(results[1]).toContain('Agent name "audit" is already used by agent audit (Agent)');

    const roster = toolResults(run.parentSession, "ListAgents").map(textOf).join("");
    expect(roster).toContain("Name: audit");
    expect(roster).toContain("Owner: main");

    const records = (run.manager?.listAgents() ?? []) as Array<{ name?: string; sessionFile?: string }>;
    const record = records.find((r) => r.name === "audit");
    expect(record?.name).toBe("audit");
    const file = record?.sessionFile;
    expect(typeof file).toBe("string");
    const entries = readFileSync(String(file), "utf-8").trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line));
    expect(entries.some((entry) => entry.type === "session_info" && entry.name === "audit")).toBe(true);
    expect(assistantText(run.parentSession)).toContain("done");
  });
});
