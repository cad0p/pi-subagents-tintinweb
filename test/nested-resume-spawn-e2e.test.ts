/**
 * nested-resume-spawn-e2e.test.ts — a resumed subagent must be able to spawn a NEW nested child,
 * even when its run ends right after the spawn.
 *
 * Incident (pi 1.8.0): a long-lived subagent hit its time limit, the parent resumed it with
 * SendMessage, and the resumed lead's nested Agent calls started ("started in background", ids
 * returned, transcript files created) and then failed at 0.0 s with pi's
 *
 *   This extension ctx is stale after session replacement or reload. ...
 *
 * The nested Agent tool hands the manager the parent's per-call ExtensionContext and then reads it
 * again from `onSessionCreated`, which pi calls only once the nested child's session exists — tens
 * or hundreds of milliseconds later. pi's ctx getters assert liveness, and a settled parent's
 * session is torn down in that window (the run ends right after spawning), so the deferred read
 * throws and takes the already-started nested run down with it.
 *
 * Nothing is mocked but the model: real orchestrator/lead/lens sessions on the faux provider, the
 * real Agent and nested Agent tools, the real settle-and-reopen path behind SendMessage.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  return manager()?.listAgents().find((r) => r.description === description) as
    | (Record<string, unknown> & { id?: string; settled?: boolean; status?: string; error?: string })
    | undefined;
}

const LEAD = "You are the lead.";
const LENS = "You are the lens.";

function writeAgents(dir: string): void {
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  // max_turns: 1 — the lead spawns and finishes its turn in one turn, so its session is torn down
  // while the nested child it just started is still building its own session.
  writeFileSync(
    join(dir, ".pi", "agents", "lead.md"),
    `---\ndescription: Leads a nested run.\nallowed_subagents: all\ntools: read, bash\nmax_turns: 1\n---\n${LEAD}\n`,
  );
  writeFileSync(
    join(dir, ".pi", "agents", "lens.md"),
    `---\ndescription: Looks at one thing.\ntools: read, bash\n---\n${LENS}\n`,
  );
}

describe("a resumed subagent spawns a nested child", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "nested-resume-spawn-e2e-"));
    writeAgents(cwd);
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("starts a nested child spawned in the resumed run's last turn", async () => {
    let orchestratorCalls = 0;
    let leadSpawned = false;

    const respond: FauxResponder = async (context) => {
      if (mentions(context, LENS)) return "LENS_OK";
      if (mentions(context, LEAD)) {
        if (mentions(context, "Spawn one more nested lens") && !leadSpawned) {
          leadSpawned = true;
          return agentCall({ description: "lens", subagent_type: "lens", prompt: "Look at one thing." });
        }
        return "lead done";
      }
      orchestratorCalls++;
      if (orchestratorCalls === 1) {
        return agentCall({ description: "lead", subagent_type: "lead", prompt: "Say something, then wait." });
      }
      if (orchestratorCalls === 2) {
        // The parent's send must reach a settled record, or it is parked and delivered later: the
        // resume is the point of this test, so wait for the settle the same way a human would.
        await vi.waitFor(() => expect(liveRecord("lead")?.settled).toBe(true), { timeout: 60_000 });
        return sendMessageCall({ to: String(liveRecord("lead")?.id ?? ""), message: "Spawn one more nested lens and report." });
      }
      return "orchestrator done";
    };

    run = await runPrintMode({
      prompt: "Delegate to the lead.",
      cwd,
      persistSession: true,
      respond,
      maxModelCalls: 40,
      timeoutMs: 80_000,
    });

    expect(leadSpawned).toBe(true);
    const lead = liveRecord("lead");
    expect(lead?.status).toBe("completed");
    // The nested child the resumed run spawned must have run: before the fix it was settled as
    // "stopped" with pi's stale-ctx message at 0.0 s.
    const lens = run.subagents.find((r) => r.description === "lens") as
      | (Record<string, unknown> & { status?: string; error?: string; endedBy?: string })
      | undefined;
    expect(lens).toBeDefined();
    // The failure this test pins: the nested run died at 0.0 s on the parent's disposed ctx, even
    // though the spawn itself had succeeded.
    expect(String(lens?.error ?? "")).not.toContain("stale after session replacement");
    // The lead's own run ended in the same turn it spawned, so the child it started is paused, the
    // #235 behaviour — not an error, and proof its session was built and bound.
    expect(lens?.status).toBe("stopped");
    expect(lens?.endedBy).toBe("pause");
  });
});
