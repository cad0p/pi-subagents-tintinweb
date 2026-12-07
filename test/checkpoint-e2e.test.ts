/**
 * checkpoint-e2e.test.ts — integration test driving the full checkpoint flow
 * end-to-end through the real tool implementations: the parent spawns a
 * background agent via the real `Agent` tool, the child's `checkpoint` tool
 * writes record.lastCheckpoint and appends to .checkpoints.md (twice), the
 * parent's `ListAgents` roster shows the running and the completed record's
 * last report line, and the on-disk .checkpoints.md file is asserted.
 *
 * The tools are the real registered `execute` functions (reached through the
 * extension's pi.registerTool wiring, via the same `makePi` harness the
 * sibling tests use). `runAgent` is mocked to never resolve so the background
 * record stays alive in the "running" state for the mid-run read; the test
 * settles the record manually for the post-completion read. This is the same
 * harness pattern as checkpoint-tool.test.ts / get-subagent-result.test.ts —
 * the print-mode runner can't deliver the extension's `checkpoint` tool to a
 * real child session in the hermetic test environment (the child's loader
 * doesn't load the extension from `additionalExtensionPaths` under global
 * isolation), so the real-pi-session path isn't reachable here. The tool
 * implementations, their composition, and the file format are all exercised
 * for real, and the two-activation `makeRootAndChild` harness mirrors the
 * production topology: the root activation owns the record, the child
 * activation's `checkpoint` tool resolves it via the global registry.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { agentIdOf, childCtx, MANAGER_KEY, makePi, makeRootAndChild, spawnCtx, textOf } from "./helpers/subagents-harness.js";

describe("checkpoint end-to-end (real tools, full flow)", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-ckpt-e2e-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-ckpt-e2e-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    process.chdir(cwd);
    // A never-resolving runAgent keeps the background agent in "running" so the
    // record stays alive for the mid-run get_subagent_result read.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** Spawn a background agent and stamp the fields the renderers read. */
  async function setupAgent(opts: {
    outputFile: string;
    turnCount?: number;
    maxTurns?: number;
  }): Promise<{ root: ReturnType<typeof makePi>; child: ReturnType<typeof makePi>; id: string }> {
    const { root, child } = makeRootAndChild();
    const spawn = await root.tools.get("Agent").execute(
      "spawn-tc",
      { prompt: "go", description: "checkpoint work", subagent_type: "general-purpose" },
      undefined, undefined, spawnCtx(cwd),
    );
    const id = agentIdOf(spawn);
    const handle = (globalThis as Record<symbol, any>)[MANAGER_KEY];
    const record = handle.getRecord(id);
    record.sessionId = "child-session";
    record.turnCount = opts.turnCount ?? 2;
    record.invocation = { ...record.invocation, maxTurns: opts.maxTurns ?? 10 };
    record.effectiveMaxTurns = opts.maxTurns ?? 10;
    record.startedAt = Date.now() - 23_000;
    record.outputFile = opts.outputFile;
    // Create the transcript file on disk so the renderer's existsSync gate
    // surfaces it — production records always point at real files. The
    // .checkpoints.md sibling is created by the checkpoint tool's appendFileSync.
    mkdirSync(dirname(opts.outputFile), { recursive: true });
    writeFileSync(opts.outputFile, "", "utf-8");
    return { root, child, id };
  }

  /** Drive the real `checkpoint` tool (the child's tool) to write a checkpoint. */
  async function checkpoint(tools: Map<string, any>, summary: string, turn: number): Promise<void> {
    const handle = (globalThis as Record<symbol, any>)[MANAGER_KEY];
    const id = handle.listAgents()[0].id;
    handle.getRecord(id).turnCount = turn;
    const res = await tools.get("checkpoint").execute(
      "ckpt-tc", { summary }, undefined, undefined, childCtx("child-session"),
    );
    expect(textOf(res)).toMatch(/^Checkpoint saved/);
  }

  /** Read the parent's real `ListAgents` roster. */
  async function roster(tools: Map<string, any>): Promise<string> {
    const res = await tools.get("ListAgents").execute("roster-tc", {}, undefined, undefined, {} as any);
    return textOf(res);
  }

  /** Force a record into a terminal status with a result. */
  function settleRecord(id: string, over: { status: string; result?: string }): void {
    const handle = (globalThis as Record<symbol, any>)[MANAGER_KEY];
    const record = handle.getRecord(id);
    record.status = over.status;
    if (over.result !== undefined) record.result = over.result;
    record.completedAt = Date.now();
  }

  it("a background subagent's checkpoints surface mid-run and post-completion, and in the .checkpoints.md file", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "pi-ckpt-e2e-out-"));
    const outputFile = join(outputDir, "75616377.output");
    try {
      const { root, child, id } = await setupAgent({ outputFile });

      // The child calls checkpoint twice (turns 2 and 3 of a 10-turn budget).
      await checkpoint(child.tools, "Started reading agent-runner.ts. Looking for the turn-end hook.", 2);
      await checkpoint(child.tools, "Read agent-runner.ts L737. Found turn-limit hook. Writing checkpoint storage next.", 3);

      // ---- Mid-run: the parent's roster shows the child while it is still running ----
      const handle = (globalThis as Record<symbol, any>)[MANAGER_KEY];
      const midRun = await roster(root.tools);
      // The child has written 2 checkpoints; the latest (turn 3) is its last report line.
      expect(midRun).toContain("Name: - |");
      expect(midRun).toContain("| Status: running |");
      expect(midRun).toContain("| Last: Read agent-runner.ts L737. Found turn-limit hook. Writing checkpoint storage next.");
      expect(handle.getRecord(id).lastCheckpoint).toEqual({
        turn: 3,
        summary: "Read agent-runner.ts L737. Found turn-limit hook. Writing checkpoint storage next.",
      });
      // Reading a running agent must not mark the result consumed.
      expect(handle.getRecord(id).resultConsumed).toBeFalsy();

      // ---- The child finishes ----
      settleRecord(id, { status: "completed", result: "Done implementing the subsystem." });

      // ---- Post-completion: the roster shows the run's own last words ----
      const postRun = await roster(root.tools);
      expect(postRun).toContain("| Status: completed |");
      expect(postRun).toContain("| Last: Done implementing the subsystem.");
      expect(handle.getRecord(id).lastCheckpoint?.turn).toBe(3);
      // Nothing read the record: a roster listing is not a result read.
      expect(handle.getRecord(id).resultConsumed).toBeFalsy();

      // ---- The .checkpoints.md file holds both checkpoints in chronological order ----
      const checkpointsPath = `${outputFile}.checkpoints.md`;
      const fileContents = readFileSync(checkpointsPath, "utf-8");
      // Two chronological entries, blank line between them, header format exact.
      // The elapsed seconds are live (Date.now() - startedAt); assert structure,
      // not the exact count, for the two entries.
      expect(fileContents).toMatch(/## Turn 2\/10 — \d+s elapsed\nStarted reading agent-runner\.ts\. Looking for the turn-end hook\.\n\n/);
      expect(fileContents).toMatch(/## Turn 3\/10 — \d+s elapsed\nRead agent-runner\.ts L737\. Found turn-limit hook\. Writing checkpoint storage next\.\n\n/);
      // Chronological order: turn 2 before turn 3.
      expect(fileContents.indexOf("Turn 2/10")).toBeLessThan(fileContents.indexOf("Turn 3/10"));
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("a subagent that never calls checkpoint has no checkpoint, so its description is its last report line", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "pi-ckpt-e2e-none-"));
    const outputFile = join(outputDir, "agent.output");
    try {
      const { root, id } = await setupAgent({ outputFile, turnCount: 1 });
      const handle = (globalThis as Record<symbol, any>)[MANAGER_KEY];

      // Mid-run, no checkpoint yet: the roster falls back to the description.
      expect(handle.getRecord(id).lastCheckpoint).toBeUndefined();
      expect(await roster(root.tools)).toContain("| Last: checkpoint work");

      // Post-completion, still no checkpoint: the result line wins.
      settleRecord(id, { status: "completed", result: "Done." });
      expect(handle.getRecord(id).lastCheckpoint).toBeUndefined();
      expect(await roster(root.tools)).toContain("| Last: Done.");
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
