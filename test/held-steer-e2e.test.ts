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
import "./helpers/folder-trusted.js";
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

/** One thing the child's session started, in arrival order. */
interface ChildEvent {
  kind: string;
  customType?: string;
  content?: unknown;
  toolName?: string;
}

/** What the fixture publishes: the held boundary, its release, the continued turn's tool, and what the child started. */
interface BeforeSettleHook {
  holding: boolean;
  release: (() => void) | undefined;
  toolStarted: boolean;
  events: ChildEvent[];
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

/** The framed steer a sender's text renders as, as the child's session carries it. */
function framed(text: string): string {
  return `<cross-session-message from="main">\n${text}\n</cross-session-message>`;
}

/**
 * The child's first turn answers FIRST; the continued turn, which now carries a framed steer, parks in a slow `bash`
 * call; the turn after the tool result answers DONE.
 */
function continuedChild(): (context: Context) => FauxReply {
  return (context) => {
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
    const pending = runPrintMode({
      prompt: "Delegate.",
      cwd,
      persistSession: true,
      respond: routeBySession({
        parentInitial: agentCall({ description: "held", prompt: "Work.", subagent_type: "held" }),
        parentFinal: "parent done",
        subagent: continuedChild(),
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

    // Each send became one framed custom message the child started, inside the run: a settle-time flush would name the
    // same text as another `pi-subagents-message` (`flushHeld` renders a framed item the same way) and land after the
    // run's last turn, so counting the entries and their positions is what tells a steer from a flush.
    const events = hook()?.events ?? [];
    const framedAt = (text: string) =>
      events.findIndex(
        (event) =>
          event.kind === "custom" &&
          event.customType === "pi-subagents-message" &&
          String(event.content).includes(framed(text)),
      );
    expect(events.filter((event) => event.kind === "custom" && event.customType === "pi-subagents-message")).toHaveLength(2);
    expect(framedAt("ACK one")).toBeGreaterThan(-1);
    expect(framedAt("ACK two")).toBeGreaterThan(-1);
    const toolEnd = events.findIndex((event) => event.kind === "tool_end");
    expect(toolEnd).toBeGreaterThan(-1);
    const afterTool = events.findIndex((event, index) => index > toolEnd && event.kind === "assistant");
    expect(afterTool).toBeGreaterThan(toolEnd);
    // The first frame opened the continued turn, before its bash call; the second was read in the turn after that
    // call's result — sent while the call ran, started at the next turn, which is what a steer is.
    expect(framedAt("ACK one")).toBeLessThan(toolEnd);
    expect(framedAt("ACK two")).toBeGreaterThan(toolEnd);
    expect(framedAt("ACK two")).toBeLessThan(afterTool);
    // The first frame was read inside the run that was streaming when it was sent: the run's own settle comes later.
    const settledAt = events.findIndex((event) => event.kind === "settled");
    expect(settledAt).toBeGreaterThan(-1);
    expect(framedAt("ACK one")).toBeLessThan(settledAt);
    expect(events.slice(afterTool).filter((event) => event.kind === "custom")).toEqual([]);
    expect(JSON.stringify(run?.parentSession.messages)).not.toContain("Input not delivered");
  });
});
