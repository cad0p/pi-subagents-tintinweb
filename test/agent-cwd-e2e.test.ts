/**
 * agent-cwd-e2e.test.ts — issue #360, full stack: a spawn with a cwd into a trusted target runs as if
 * pi had started there.
 *
 * A real parent session (scripted faux model) calls the Agent tool with a cwd pointing at a second temp
 * project. That project is trusted through pi's own store (trust.json in the isolated agent dir), it
 * carries a .pi/extensions entry only it has, and its marker.txt is readable only from its own directory.
 * The child's real read and bash tools then prove where it is: bash writes its pwd into that project,
 * read returns the marker, and the target's extension reports the cwd its session was given.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentCall,
  conversationText,
  type FauxReply,
  type PrintModeRun,
  routeBySession,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

/**
 * The target project's own extension. A session_start handler is enough: it only has to record that a
 * session booted with this project as its config root, and which cwd that session reports.
 */
const CWD_PROBE_EXTENSION = [
  'import { appendFileSync } from "node:fs";',
  "",
  "export default function (pi) {",
  '  pi.on("session_start", (_event, ctx) => {',
  "    const marker = process.env.PI_E2E_CWD_EXT_MARKER;",
  '    if (marker) appendFileSync(marker, ctx.cwd + "\\n");',
  "  });",
  "}",
  "",
].join("\n");

/** The marker text only the target's marker.txt holds. */
const MARKER = "CWD_MARKER_OK";

/** The child's scripted turns: use its tools, then report what they returned. */
function childTurns(): (context: Context) => FauxReply {
  return (context) => {
    const results = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
    if (results.length === 0) {
      // Both paths are relative to the child's cwd, which is the target.
      return [fauxToolCall("read", { path: "marker.txt" }), fauxToolCall("bash", { command: "pwd > cwd-seen.txt" })];
    }
    const text = results.flatMap((r) => r.content.map((block) => (block.type === "text" ? block.text : ""))).join(" | ");
    return "CHILD_RESULT " + text;
  };
}

describe.skipIf(/^(1|true|yes)$/i.test(process.env.PI_E2E_LIVE ?? ""))("a cwd spawn into a trusted target (#360)", () => {
  let run: PrintModeRun | undefined;
  let parentDir: string;
  let projectDir: string;
  let extensionMarker: string;
  let prevExtensionMarker: string | undefined;

  beforeEach(() => {
    parentDir = mkdtempSync(join(tmpdir(), "agent-cwd-parent-"));
    projectDir = mkdtempSync(join(tmpdir(), "agent-cwd-target-"));
    extensionMarker = join(projectDir, ".extension-saw-cwd");
    prevExtensionMarker = process.env.PI_E2E_CWD_EXT_MARKER;
    process.env.PI_E2E_CWD_EXT_MARKER = extensionMarker;

    // The caller's project: it defines the agent type, and has no extension of its own.
    mkdirSync(join(parentDir, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(parentDir, ".pi", "agents", "probe.md"),
      "---\ndescription: Reads and runs commands where it was sent.\ntools: bash, read\n---\nYou work where you are.\n",
    );

    // The target: its own .pi/extensions entry and a marker only it holds.
    mkdirSync(join(projectDir, ".pi", "extensions"), { recursive: true });
    // .ts: pi discovers project extensions as .ts/.js only, and a bare .js in a temp dir has no
    // package.json to make it a module.
    writeFileSync(join(projectDir, ".pi", "extensions", "cwd-probe.ts"), CWD_PROBE_EXTENSION);
    writeFileSync(join(projectDir, "marker.txt"), MARKER + "\n");
  });

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    if (prevExtensionMarker === undefined) delete process.env.PI_E2E_CWD_EXT_MARKER;
    else process.env.PI_E2E_CWD_EXT_MARKER = prevExtensionMarker;
    rmSync(parentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("runs its tools in the target and loads the target's extension", async () => {
    run = await runPrintMode({
      prompt: "Delegate the probe.",
      cwd: parentDir,
      beforeRun: () => {
        // pi's own trust store, in the run's isolated agent dir: the target is trusted, which is the gate
        // normalizeSpawnCwd reads at the spawn (#360 D11).
        const agentDir = process.env.PI_CODING_AGENT_DIR;
        if (!agentDir) throw new Error("runPrintMode did not isolate PI_CODING_AGENT_DIR");
        writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(parentDir)]: true, [realpathSync(projectDir)]: true }));
      },
      respond: routeBySession({
        parentInitial: agentCall({
          subagent_type: "probe",
          description: "cwd probe",
          prompt: "Read marker.txt and report your directory.",
          cwd: projectDir,
        }),
        parentFinal: "parent done",
        subagent: childTurns(),
      }),
    });

    // The spawn was accepted: a refused cwd is a failed tool result, so a run that completes proves it passed.
    expect(run.subagents).toHaveLength(1);
    expect(run.subagents[0]).toMatchObject({ type: "probe" });
    await vi.waitFor(() => expect(run?.responseText).toBe("parent done"));

    // The child's bash ran in the target, and not in the parent's directory.
    const seenPath = readFileSync(join(projectDir, "cwd-seen.txt"), "utf8").trim();
    expect(realpathSync(seenPath)).toBe(realpathSync(projectDir));
    expect(existsSync(join(parentDir, "cwd-seen.txt"))).toBe(false);

    // Its read resolved the relative marker there too: the text came back through the child's own tools.
    await vi.waitFor(() => expect(conversationText(run!.parentSession)).toContain(MARKER));
    expect(conversationText(run.parentSession)).toContain("CHILD_RESULT");

    // The target's own .pi extension loaded, and booted its session on the target.
    const sawCwd = readFileSync(extensionMarker, "utf8").trim().split("\n");
    expect(sawCwd.map((path) => realpathSync(path))).toEqual([realpathSync(projectDir)]);
  });
});
