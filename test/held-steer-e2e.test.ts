/**
 * held-steer-e2e.test.ts — issue #308, full stack: a message sent into a run that is still streaming steers into it.
 *
 * A child-only fixture holds its `agent_before_settle` boundary open — the hook a fallback provider answers with
 * `continue: true` — so the run continues in place after an `agent_end` the manager already saw. The test sends
 * twice: once during the hold (the gap between attempts) and once in the continued turn, while its `bash` call runs
 * (the incident's own moment). Both must be steered in, framed, and neither may become a `pi-subagents-wake` batch
 * flushed when the run settles.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IMPL_KEY, type ImplV1, type RootRoute } from "../src/impl-route.js";
import {
  agentCall,
  type FauxReply,
  type ManagerHandle,
  type PrintModeRun,
  routeBySession,
  runPrintMode,
} from "./helpers/print-mode-runner.js";
import { MANAGER_KEY } from "./helpers/subagents-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const FIXTURE = fileURLToPath(new URL("./fixtures/e2e-before-settle-ext.mjs", import.meta.url));
/** Must match the key the fixture writes. */
const HOOK = Symbol.for("pi-subagents.test:beforesettle");

/** What the fixture publishes: the held boundary, its release, the continued turn's tool, and what the child received. */
interface BeforeSettleHook {
  holding: boolean;
  release: (() => void) | undefined;
  toolStarted: boolean;
  customs: Array<{ customType: string; content: unknown }>;
}

function hook(): BeforeSettleHook | undefined {
  return Reflect.get(globalThis, HOOK) as BeforeSettleHook | undefined;
}

function manager(): ManagerHandle | undefined {
  return Reflect.get(globalThis, MANAGER_KEY) as ManagerHandle | undefined;
}

/** The root activation's route: its manager, which owns deliver. */
function rootRoute(): RootRoute | undefined {
  const published = Reflect.get(globalThis, IMPL_KEY) as ImplV1 | undefined;
  return published?.root();
}

/** The live manager record with this description. */
function liveRecord(description: string) {
  return manager()?.listAgents().find((r) => r.description === description);
}

/** The framed steer a sender's text renders as, as the child's request carries it (JSON-escaped). */
function framed(text: string): string {
  return JSON.stringify(`<cross-session-message from="main">\n${text}\n</cross-session-message>`).slice(1, -1);
}

/**
 * The child's first turn answers FIRST; the continued turn, which now carries a framed steer, parks in a slow `bash`
 * call; the turn after the tool result answers DONE. Every child context is recorded into `seen`.
 */
function continuedChild(seen: string[]): (context: Context) => FauxReply {
  return (context) => {
    seen.push(JSON.stringify(context.messages));
    if (context.messages.some((m) => m.role === "toolResult")) return "DONE";
    if (JSON.stringify(context.messages).includes("cross-session-message")) {
      return fauxToolCall("bash", { command: "sleep 1" });
    }
    return "FIRST";
  };
}

describe("held steer — full stack (#308)", () => {
  let run: PrintModeRun | undefined;
  let cwd: string;

  beforeEach(() => {
    Reflect.deleteProperty(globalThis, HOOK);
    cwd = mkdtempSync(join(tmpdir(), "held-steer-e2e-"));
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "held.md"),
      `---\ndescription: Holds its run open at the settle boundary.\nextensions: ${FIXTURE}\ntools: bash, read\n---\nYou work.\n`,
    );
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("steers a message sent during the boundary hold and one sent in the continued turn", async () => {
    const seen: string[] = [];
    const pending = runPrintMode({
      prompt: "Delegate.",
      cwd,
      persistSession: true,
      respond: routeBySession({
        parentInitial: agentCall({ description: "held", prompt: "Work.", subagent_type: "held" }),
        parentFinal: "parent done",
        subagent: continuedChild(seen),
      }),
    });
    try {
      await vi.waitFor(() => expect(hook()?.holding).toBe(true), { timeout: 15_000 });
      const record = liveRecord("held");
      const owner = rootRoute()?.manager;
      if (!record || !owner) throw new Error("no live record for the held child");
      // The hold is the gap between two attempts of one run: `agent_end` already set the flag, the run still streams.
      expect(await owner.deliver(String(record.id), "ACK one", { from: "main" })).toBe("delivered");

      hook()?.release?.();
      await vi.waitFor(() => expect(hook()?.toolStarted).toBe(true), { timeout: 15_000 });
      expect(await owner.deliver(String(record.id), "ACK two", { from: "main" })).toBe("delivered");
    } catch (e) {
      // Release what the fixture holds, or the child never settles and the run times out instead of reporting.
      hook()?.release?.();
      throw e;
    } finally {
      run = await pending;
    }

    // Each send reached the child's next request as the framed custom message, never as a flushed wake.
    expect(seen.some((c) => c.includes(framed("ACK one")))).toBe(true);
    expect(seen.some((c) => c.includes(framed("ACK two")))).toBe(true);
    expect(hook()?.customs.filter((message) => message.customType === "pi-subagents-wake")).toEqual([]);
    expect(JSON.stringify(run?.parentSession.messages)).not.toContain("Input not delivered");
  });
});
