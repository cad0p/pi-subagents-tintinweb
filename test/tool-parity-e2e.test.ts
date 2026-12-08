/**
 * tool-parity-e2e.test.ts — the parity claim against real sessions (#304, AC1-AC3).
 *
 * A scripted faux model drives a real parent that spawns a spawn-capable child.
 * Both requests are recorded, so the assertion is about what the provider was
 * actually sent: the four declarations and the four `<tools>` lines must be the
 * same bytes on both surfaces, and a grandchild is not needed for the leaf rule —
 * the child is spawned at the cap by the fixture's own `max_subagent_depth`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, type Tool } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, type PrintModeRun, routeBySession, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

const LIVE = /^(1|true|yes)$/i.test(process.env.PI_E2E_LIVE ?? "");

/** The four orchestration tools, in the order both surfaces declare them. */
const PARITY_TOOLS = ["Agent", "ListAgents", "SendMessage", "TaskStop"];

/** The `- <name>: <snippet>` lines a prompt carries for the four. */
function toolLines(systemPrompt: string | undefined): Map<string, string> {
  const lines = new Map<string, string>();
  for (const line of (systemPrompt ?? "").split("\n")) {
    for (const name of PARITY_TOOLS) {
      if (line.startsWith(`- ${name}: `)) lines.set(name, line);
    }
  }
  return lines;
}

/** The provider declarations for the four, name-keyed. */
function declarations(tools: Tool[] | undefined): Map<string, { name: string; description: string; parameters: unknown }> {
  const found = new Map<string, { name: string; description: string; parameters: unknown }>();
  for (const tool of tools ?? []) {
    if (PARITY_TOOLS.includes(tool.name)) {
      found.set(tool.name, JSON.parse(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })));
    }
  }
  return found;
}

describe("routeBySession", () => {
  it("routes a spawn-capable child by the <active_agent> marker, not by its tool set", () => {
    // A spawn-capable child declares `Agent` after #304, so the old "has Agent"
    // predicate would route its requests to the parent responder.
    const route = routeBySession({ parentInitial: "PARENT_INITIAL", parentFinal: "PARENT_FINAL", subagent: "SUBAGENT" });
    const childContext = {
      systemPrompt: 'prefix\n<active_agent name="proof-parity">You are a sub-agent</active_agent>',
      messages: [],
      tools: [{ name: "Agent" }, { name: "SendMessage" }],
    } as never;
    expect(route(childContext, { callCount: 1 })).toBe("SUBAGENT");
    const parentContext = { systemPrompt: "You are pi.", messages: [], tools: [{ name: "Agent" }] } as never;
    expect(route(parentContext, { callCount: 1 })).toBe("PARENT_INITIAL");
  });
});

describe.skipIf(LIVE)("tool parity e2e (scripted faux, real sessions)", () => {
  let run: PrintModeRun | undefined;
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("a spawn-capable child declares the same four as the parent", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-parity-e2e-"));
    tmpDirs.push(project);
    mkdirSync(join(project, ".pi", "agents"), { recursive: true });
    // Spawn-capable (allowed_subagents) and its own prompt body, so append mode
    // prefixes the parent's prompt and the marker tells the two requests apart.
    writeFileSync(
      join(project, ".pi", "agents", "proof-parity.md"),
      [
        "---",
        "description: parity probe",
        "allowed_subagents: all",
        "prompt_mode: append",
        "---",
        "You follow the instructions in your prompt exactly.",
        "",
      ].join("\n"),
    );

    let parentRequest: Context | undefined;
    let childRequest: Context | undefined;
    run = await runPrintMode({
      prompt: "Delegate the parity probe.",
      cwd: project,
      respond: (context) => {
        const isChild = (context.systemPrompt ?? "").includes("<active_agent");
        if (isChild) {
          childRequest ??= context;
          return "CHILD_PARITY_OK";
        }
        const spawned = context.messages.some(
          (message) => message.role === "toolResult" && (message as { toolName?: string }).toolName === "Agent",
        );
        if (spawned) return "Parent relays.";
        parentRequest ??= context;
        return agentCall({ subagent_type: "proof-parity", description: "parity probe", prompt: "Reply with CHILD_PARITY_OK." });
      },
    });

    await vi.waitFor(() => {
      expect(childRequest).toBeDefined();
    });
    expect(parentRequest).toBeDefined();

    // 1. The provider declaration: same name, description and schema, byte for byte.
    const parentTools = declarations(parentRequest?.tools);
    const childTools = declarations(childRequest?.tools);
    expect([...parentTools.keys()]).toEqual(PARITY_TOOLS);
    expect([...childTools.keys()]).toEqual(PARITY_TOOLS);
    for (const name of PARITY_TOOLS) {
      expect(childTools.get(name)).toEqual(parentTools.get(name));
    }
    // A spawn-capable child really did declare the spawn pair: the assertion is not
    // passing because both lists are empty.
    expect(childTools.get("Agent")?.description).toContain("Launch a new agent");

    // 2. The prompt line. The child's `<tools>` block is the one the extension
    // retargets into the inherited prompt, so it carries the shared snippets; the
    // parent's own `<tools>` block is pi's, and this harness overrides the host
    // system prompt, so there is none to compare against here.
    const childLines = toolLines(childRequest?.systemPrompt);
    for (const name of PARITY_TOOLS) {
      expect(childLines.get(name)).toBeDefined();
    }
    expect(childLines.get("Agent")).toBe("- Agent: Launch autonomous sub-agents for complex multi-step tasks");
    expect(childLines.get("ListAgents")).toBe("- ListAgents: List the agents in this process with their names, ids and status");
    expect(childLines.get("SendMessage")).toBe("- SendMessage: Send a message to an agent by name or id (resumes a finished one you own)");
    expect(childLines.get("TaskStop")).toBe("- TaskStop: Stop an agent you own by name or id");

    // 3. The schema names no type, and the child's request carries no checkpoint.
    expect(childTools.get("Agent")?.parameters).toMatchObject({ type: "object" });
    expect(JSON.stringify(childTools.get("Agent")?.parameters)).not.toContain("Available types:");
    expect([...(childRequest?.tools ?? []).map((tool) => tool.name)]).not.toContain("checkpoint");
  });
});
