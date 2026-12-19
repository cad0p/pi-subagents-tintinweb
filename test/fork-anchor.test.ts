/**
 * fork-anchor.test.ts — the Agent tool captures the fork point before it awaits anything (#267 D2, #331 F7).
 *
 * pi persists the assistant message carrying the Agent call at `message_end`, before it runs that
 * message's tools, so by the time a child's fork is projected the parent's leaf may already be the
 * call's own tool result. The anchor pairs the leaf read at the call with the call id, which is what
 * lets `forkPointOf` cut at the message before the call instead of at its own result.
 *
 * The row runs the REAL Agent tool against a ctx whose leaf is that tool result, and reads the anchor
 * the manager hands `runAgent`: a later refactor that read the leaf after an await, or paired it with
 * a different call, would move the cut and pass every hand-built anchor in the e2e suites.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { MANAGER_KEY, makePi, pendingRun, spawnCtx } from "./helpers/subagents-harness.js";

let cwd: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  prevCwd = process.cwd();
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  cwd = mkdtempSync(join(tmpdir(), "fork-anchor-"));
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  // A plain file, for the negative control: a non-fork spawn of it carries no anchor.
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

/** The extension, booted in the temp project, and the tools it registered. */
function boot() {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  const made = makePi();
  subagentsExtension(made.pi);
  return made;
}

/** The parent ctx whose leaf is already this call's own tool result, as pi would have written it. */
function ctxAtToolResult() {
  const base = spawnCtx(cwd);
  return { ...base, sessionManager: { ...base.sessionManager, getLeafId: vi.fn(() => "entry-tool-result") } };
}

describe("the Agent tool captures the fork point (#267 F7)", () => {
  it("anchors at the ctx leaf and this call's id, even when the leaf is the call's own tool result", async () => {
    const { tools } = boot();
    // A background spawn: the run itself is never reached in this row, only the options it is handed.
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));

    await tools.get("Agent").execute(
      "toolu_01fork",
      { prompt: "go", description: "fork", subagent_type: "fork" },
      undefined,
      undefined,
      ctxAtToolResult(),
    );

    expect(vi.mocked(runAgent).mock.lastCall?.[3]?.forkAnchor).toEqual({ leafId: "entry-tool-result", toolCallId: "toolu_01fork" });
    // #366: the type IS the opt-in — the tool spawns the reserved fork with the runner's fork flag.
    expect(vi.mocked(runAgent).mock.lastCall?.[1]).toBe("fork");
    expect(vi.mocked(runAgent).mock.lastCall?.[3]?.inheritContext).toBe(true);
  });

  it("carries no anchor for a spawn that does not inherit", async () => {
    const { tools } = boot();
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => pendingRun(opts));

    await tools.get("Agent").execute(
      "toolu_02plain",
      { prompt: "go", description: "plain", subagent_type: "forker" },
      undefined,
      undefined,
      ctxAtToolResult(),
    );

    expect(vi.mocked(runAgent).mock.lastCall?.[3]?.forkAnchor).toBeUndefined();
  });
});
