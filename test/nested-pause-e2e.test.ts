/**
 * nested-pause-e2e.test.ts — issue #235, full stack: a lead's own settle pauses its running nested lens, and the
 * lead's completion notification names the paused lens in a section of its own, with the pointer that tells its owner
 * to resume it without asking.
 *
 * Nothing is mocked but the model: real child sessions on the faux provider, and the paused state asserted between the
 * lead's settle and the read of its notification. The lead ends at its turn limit (`max_turns: 2`), which is this
 * scenario's ender: a parent whose nested child still runs parks as waiting, and the turn limit is the one end the
 * finish check settles ahead of pending work. The run cap no longer ends a run and plays no part here. The resume half
 * of the #235 story — the paused note and the continued child — is covered by test/nested-pause.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCall, type FauxResponder, type ManagerHandle, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";
import { MANAGER_KEY } from "./helpers/subagents-harness.js";

// The run's own work is seconds; the paused lens's abort takes tens of seconds on a loaded box.
vi.setConfig({ testTimeout: 150_000 });

/** Whether the call's prompt or transcript names `text`. An agent's body is its system prompt, not a message. */
function mentions(context: Context, text: string): boolean {
  const system = (context as { systemPrompt?: string }).systemPrompt ?? "";
  return system.includes(text) || JSON.stringify(context.messages).includes(text);
}

/** The run's manager, published by the harness on a global. */
function manager(): ManagerHandle | undefined {
  return Reflect.get(globalThis, MANAGER_KEY) as ManagerHandle | undefined;
}

/** The live manager record with this description. */
function liveRecord(description: string) {
  return manager()?.listAgents().find((r) => r.description === description);
}

/** A bash tool call, scripted the way the faux provider emits one. */
const bashCall = (command: string) => fauxToolCall("bash", { command });

const LEAD = "You are the lead.";
const LENS = "You are the lens.";

function writeAgents(dir: string): void {
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  writeFileSync(
    join(dir, ".pi", "agents", "lead.md"),
    `---\ndescription: Leads a nested run.\nallowed_subagents: all\ntools: read, bash\nmax_turns: 2\n---\n${LEAD}\n`,
  );
  writeFileSync(
    join(dir, ".pi", "agents", "lens.md"),
    `---\ndescription: Looks at one thing.\ntools: read, bash\n---\n${LENS}\n`,
  );
}

describe("nested pause — full stack (#235)", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "nested-pause-e2e-"));
    writeAgents(cwd);
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("the lead's own settle pauses the lens, and the notification carries the pointer", async () => {
    let orchestratorCalls = 0;
    let lensSpawned = false;

    const respond: FauxResponder = async (context) => {
      if (mentions(context, LENS)) {
        // The lens is inside a command when the lead's own end arrives, so the settle has a running child to pause.
        return bashCall("sleep 20");
      }
      if (mentions(context, LEAD)) {
        if (!lensSpawned) {
          lensSpawned = true;
          return agentCall({
            description: "lens",
            subagent_type: "lens",
            prompt: 'Step 1 is to run bash -c "sleep 20" and wait for it to finish; then end your turn.',
          });
        }
        // The lead's second turn ends its run, which is also its second and last budgeted turn.
        return "lead done";
      }
      orchestratorCalls++;
      if (orchestratorCalls === 1) {
        return agentCall({
          description: "lead",
          subagent_type: "lead",
          prompt: "Spawn one nested lens agent and wait for its result.",
        });
      }
      // The hold loop prompts the orchestrator once the lead has settled. Assert the paused state here, in the window
      // between the lead's settle and the resume a user would send: `settled` flips after afterRun paused the
      // children, while `status` is already set by finalize.
      await vi.waitFor(() => expect(liveRecord("lead")?.settled).toBe(true), { timeout: 90_000 });
      // The pause writes the child's status and cause first; its own settle tail may still be reaping the cut command.
      await vi.waitFor(() => expect(liveRecord("lens")?.status).toBe("stopped"), { timeout: 30_000 });
      const lens = liveRecord("lens");
      expect(lens?.status).toBe("stopped");
      expect(lens?.endedBy).toBe("pause");
      expect(lens?.resultDelivered).toBeFalsy();
      expect(lens?.ownerAborted).toBeUndefined();
      return "orchestrator done";
    };

    run = await runPrintMode({
      prompt: "Delegate to the lead.",
      cwd,
      persistSession: true,
      respond,
      maxModelCalls: 20,
      timeoutMs: 120_000,
    });

    const lead = run.subagents.find((r) => r.description === "lead");
    const lens = run.subagents.find((r) => r.description === "lens");
    // The lead ends at its turn limit: no cap ends it, and no time limit is written on it.
    expect(lead?.status).toBe("steered");
    expect(lead?.limitReason).toBeUndefined();
    expect(lens?.status).toBe("stopped");

    // The main session's notification for the lead carries the paused pointer in a section of its own, and the
    // pointer is not part of the lead's result.
    const leadId = String(lead?.id ?? "");
    const lensId = String(lens?.id ?? "");
    const notices = run.parentSession.messages
      .filter((message) => (message as { customType?: string }).customType === "subagent-notification")
      .map((message) => String((message as { content?: unknown }).content));
    // The lead settled on its own, not stopped by the user: the pointer tells its owner to resume it without asking.
    expect(notices.some((notice) => notice.includes(`Resume ${leadId} now: SendMessage({ to: "${leadId}", message: "continue" }) without asking the user.`))).toBe(true);
    expect(notices.some((notice) => notice.includes(`1 nested child was paused when ${leadId} (lead) ended: ${lensId} "lens"`))).toBe(true);
    expect(String(lead?.result ?? "")).not.toContain("paused with parent:");
  });
});
