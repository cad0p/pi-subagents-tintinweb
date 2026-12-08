/**
 * fork-warning-wiring.test.ts — a fork's pre-flight warning reaches the owner (#331 F1).
 *
 * The warning exists for one case: an unpinned fork pi could not keep on the model its copied prefix
 * ran. A cache is keyed per model, so that prefix can never hit — and the spawn already returned an
 * id, so no tool text can carry the news. It has to be a notification, the way pi's own "Could not
 * restore model" is on a reopen (#264), and that is the wiring this row pins: the pre-flight's sink
 * on the spawn path, through the manager, to `ctx.ui.notify(…, "warning")`.
 *
 * The run is stood in for: `runAgent` is the producer of the warning, and what is under test is that
 * the manager hands it a sink and that the sink reaches the UI.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { IMPL_KEY } from "../src/impl-route.js";
import subagentsExtension from "../src/index.js";
import { agentIdOf, MANAGER_KEY, makePi, spawnCtx } from "./helpers/subagents-harness.js";

/** The pre-flight's own text for an unpinned fork that landed on another model, as `forkPreflight` builds it. */
const WARNING =
  "inherit_context: the child runs faux/m2, not faux/m1, the model its copied prefix ran, so the provider cannot reuse that prefix's cache; the copied messages are still the fork's.";

let cwd: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  prevCwd = process.cwd();
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  cwd = mkdtempSync(join(tmpdir(), "fork-warning-"));
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  // A forkable agent: no tools:, no body — exactly what the static gate admits, so the spawn reaches the run.
  writeFileSync(join(cwd, ".pi", "agents", "forker.md"), "---\ndescription: forks\n---\n");
  process.chdir(cwd);
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  vi.mocked(runAgent).mockReset();
  process.chdir(prevCwd);
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(cwd, { recursive: true, force: true });
});

function ctx() {
  const base = spawnCtx(cwd);
  return {
    ...base,
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    sessionManager: {
      ...base.sessionManager,
      // A real id: the output transcript's path is built from it (and the scheduler's store, in the temp cwd).
      getSessionId: vi.fn(() => "parent-session"),
      // What the Agent tool reads to pin a fork's cut before it awaits (D2).
      getLeafId: vi.fn(() => "entry-leaf"),
    },
  } as unknown as ExtensionContext;
}

/** The extension, with the ctx its warning sink reads captured by the first session_start (#264). */
async function boot() {
  const made = makePi();
  subagentsExtension(made.pi);
  const bindCtx = ctx();
  await made.lifecycle.get("session_start")({}, bindCtx);
  return { ...made, ui: (bindCtx as { ui: { notify: ReturnType<typeof vi.fn> } }).ui };
}

describe("a fork's pre-flight warning reaches the owner (#331 F1)", () => {
  it("shows it as a warning notification at spawn, naming the agent and both models", async () => {
    const { tools, ui } = await boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onModelFallback?.(WARNING);
      // A background spawn never settles within this row: the notification is the whole subject.
      return new Promise<never>(() => {});
    });

    const spawn = await tools.get("Agent").execute(
      "toolu_fork_warning",
      { prompt: "go", description: "fork warning", subagent_type: "forker", inherit_context: true },
      undefined,
      undefined,
      ctx(),
    );

    const id = agentIdOf(spawn);
    expect(vi.mocked(ui.notify).mock.calls).toContainEqual([`Agent ${id}: ${WARNING}`, "warning"]);
  });

  it("leaves pi's own reopen-only buffer alone: a spawn warning is not a later SendMessage's text", async () => {
    // `modelFallbackOf` is the one-shot the SendMessage result reports. A spawn warning shown now must not
    // be read back by an unrelated later resume, which never saw this run's fork.
    const { tools, ui } = await boot();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
      options.onModelFallback?.(WARNING);
      return new Promise<never>(() => {});
    });

    const spawn = await tools.get("Agent").execute(
      "toolu_fork_warning_b",
      { prompt: "go", description: "fork warning b", subagent_type: "forker", inherit_context: true },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(ui.notify).mock.calls.length).toBeGreaterThan(0);
    const impl = (globalThis as Record<symbol, { root(): { manager: { modelFallbackOf(id: string): string | undefined } } }>)[IMPL_KEY];
    expect(impl.root().manager.modelFallbackOf(agentIdOf(spawn))).toBeUndefined();
  });
});
