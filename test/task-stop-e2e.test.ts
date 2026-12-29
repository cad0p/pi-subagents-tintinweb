/**
 * task-stop-e2e.test.ts — `TaskStop` through REAL sessions.
 *
 * The faux model drives a real parent and a real child session: the parent stops
 * the child it spawned, the result says the stop was accepted, and a second call on
 * the settled record answers with its status instead. The stop itself is
 * `AgentManager.abort`, whose state machine and cascade are covered by
 * test/agent-manager.test.ts.
 */
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, assistantText, type PrintModeRun, runPrintMode, taskStopCall } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 40_000 });

const isParent = (ctx: Context) => (ctx.tools ?? []).some((t) => t.name === "Agent");
const toolResults = (ctx: Context, name: string) =>
  ctx.messages.filter((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === name);
const textOf = (m: { content?: unknown }) =>
  (m.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("");

describe("TaskStop (faux provider, real sessions)", () => {
  let run: PrintModeRun | undefined;
  afterEach(async () => {
    await run?.dispose();
    run = undefined;
  });

  it("stops a child by id, then answers the not-running line by name", async () => {
    run = await runPrintMode({
      persistSession: true,
      prompt: "Spawn a child, then stop it.",
      respond: (ctx) => {
        if (!isParent(ctx)) {
          // The child keeps a command in flight, so the parent's stop is not racing its own finish.
          return toolResults(ctx, "bash").length === 0
            ? fauxToolCall("bash", { command: "sleep 20" })
            : "DONE";
        }
        const agentResults = toolResults(ctx, "Agent");
        if (agentResults.length === 0) {
          return agentCall({ name: "worker", description: "stop proof", prompt: "Run sleep 20 with the bash tool, then reply DONE." });
        }
        const id = /Agent ID: (\S+)/.exec(textOf(agentResults[0]))?.[1];
        const stops = toolResults(ctx, "TaskStop");
        if (stops.length === 0) return taskStopCall({ task_id: String(id) });
        if (stops.length === 1) return taskStopCall({ task_id: "worker" });
        return "done";
      },
    });

    const stops = toolResults(run.parentSession, "TaskStop").map(textOf);
    expect(stops[0]).toContain("the stop was accepted");
    expect(stops[0]).toContain("its owner, main, is notified");
    expect(stops[1]).toContain("is not running (status:");
    expect(stops[1]).toContain("Nothing was stopped.");
    expect(assistantText(run.parentSession)).toContain("done");
  });
});
