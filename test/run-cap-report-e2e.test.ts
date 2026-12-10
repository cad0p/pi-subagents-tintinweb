/**
 * run-cap-report-e2e.test.ts — issue #305, full stack: the run cap steers a report instead of ending the run.
 *
 * A real root session loads this extension (faux model), spawns one child from a project agent file, and the child's
 * own session runs the cap: at the steer offset its turn is told to report with SendMessage, at the interrupt offset the
 * command in flight is cut and the notice that requires the report follows the abort. The child then reports to
 * `@parent`, keeps working, and settles with the status its own end wrote — no time limit anywhere.
 *
 * The cap is 0.05 min (3 s), so the offsets are 1.5 s and 2.25 s: the interval's real timers, no clock is faked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCall, conversationText, type FauxResponder, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 60_000 });

const CHILD = "You are the capped child.";
/** The text the child's report carries, so the parent's transcript can be matched on it. */
const REPORT = "REPORT: the long command was cut, and the short step is next.";
/** The steer's own opening words, mirrored from `CAP_REPORT_STEER`. */
const STEER = "Time cap: send your report to @parent now";
/** The notice's own opening words, mirrored from `CAP_REPORT_NOTICE`. */
const NOTICE = "The time cap interrupted the command you had running";

function mentions(context: Context, text: string): boolean {
  const system = (context as { systemPrompt?: string }).systemPrompt ?? "";
  return system.includes(text) || JSON.stringify(context.messages).includes(text);
}

const bashCall = (command: string) => fauxToolCall("bash", { command });

function writeProject(dir: string): void {
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  // 0.05 min = 3 s: the steer lands at 1.5 s and the interrupt at 2.25 s.
  writeFileSync(join(dir, ".pi", "background-work.json"), JSON.stringify({ maxBackgroundWait: 0.05 }));
  writeFileSync(
    join(dir, ".pi", "agents", "capped.md"),
    `---\ndescription: A child with a long command.\nallowed_subagents: all\ntools: read, bash\n---\n${CHILD}\n`,
  );
}

describe("run cap — a child that reports instead of ending (#305)", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "run-cap-report-e2e-"));
    writeProject(cwd);
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("steers, interrupts the command in flight, then lets the reporting child finish on its own", async () => {
    let parentCalls = 0;
    let reported = false;
    let afterReport = 0;

    const respond: FauxResponder = async (context) => {
      if (mentions(context, CHILD)) {
        // The notice asks for the report after the abort: the child answers it with the nested SendMessage.
        if (mentions(context, NOTICE) && !reported) {
          reported = true;
          return fauxToolCall("SendMessage", { to: "@parent", message: REPORT });
        }
        // The run continues after the report: one more short command, then its own end.
        if (reported) {
          afterReport++;
          return afterReport === 1 ? bashCall("sleep 1") : "child done";
        }
        // The work the interval finds in flight: one command that outlives both offsets.
        return bashCall("sleep 30");
      }
      parentCalls++;
      if (parentCalls === 1) {
        return agentCall({
          description: "capped",
          subagent_type: "capped",
          prompt: "Run one long command, then report and finish.",
        });
      }
      return "orchestrator done";
    };

    run = await runPrintMode({ prompt: "Delegate to the capped child.", cwd, persistSession: true, respond, maxModelCalls: 20, timeoutMs: 45_000 });

    const child = run.subagents.find((r) => r.description === "capped");
    expect(child).toBeDefined();
    // The report reached the owner, the run continued, and its own end is what settled it: no time limit anywhere.
    expect(reported).toBe(true);
    expect(child?.status).toBe("completed");
    expect(child?.limitReason).toBeUndefined();
    expect(child?.timeLimit).toBeUndefined();

    // The owner's transcript holds the child's frame, in the extension's own message type.
    const parentText = conversationText(run.parentSession);
    expect(parentText).toContain("<cross-session-message from-id=");
    expect(parentText).toContain(REPORT);

    // The child's own transcript: the long command, then the steer, then the notice after the abort, then the report.
    const transcript = JSON.stringify(
      SessionManager.open(String(child?.sessionFile)).buildSessionContext().messages,
    );
    expect(transcript).toContain(STEER);
    expect(transcript).toContain(NOTICE);
    expect(transcript.indexOf("sleep 30")).toBeLessThan(transcript.indexOf(NOTICE));
    expect(transcript.indexOf(NOTICE)).toBeLessThan(transcript.indexOf(REPORT));
    // A later command proves the run went on after the interrupt instead of settling.
    expect(transcript.indexOf(REPORT)).toBeLessThan(transcript.indexOf("sleep 1"));
    // No time-limit wording reached the parent's notification for this run.
    expect(parentText).not.toContain("time limit");
  });
});
