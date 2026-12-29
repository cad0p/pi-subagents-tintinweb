/**
 * agent-file-trust.test.ts — a project's agent file that replaces the instructions, leaves steering out or loads code
 * of its own runs only in a folder the person trusts, on pi's own list.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionContext, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const parentFlags = vi.hoisted(() => ({ projectTrustOverride: undefined as boolean | undefined }));
vi.mock("../src/parent-cli.js", () => ({ parentExtensionFlags: parentFlags }));

import { agentFileRefusal, askForAgentFile, noteCopy } from "../src/agent-file-trust.js";
import type { AgentConfig } from "../src/types.js";

describe("a project's agent file and the folder's trust", () => {
  let scratch: string;
  let agentDir: string;
  let project: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-agent-file-trust-")));
    agentDir = join(scratch, "agent");
    project = join(scratch, "project");
    mkdirSync(agentDir);
    mkdirSync(join(project, ".pi", "agents"), { recursive: true });
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    parentFlags.projectTrustOverride = undefined;
  });
  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(scratch, { recursive: true, force: true });
  });

  const file = (more: Partial<AgentConfig> = {}): AgentConfig => ({
    name: "reviewer",
    description: "x",
    extensions: true,
    skills: true,
    systemPrompt: "",
    promptMode: "append",
    source: "project",
    sourcePath: join(project, ".pi", "agents", "reviewer.md"),
    ...more,
  });
  const why = (more: Partial<AgentConfig>, steering: string[][] = []) => agentFileRefusal("reviewer", file(more), steering);
  const choosing = (label: string | undefined, hasUI = true) => {
    const select = vi.fn(async (_title: string, options: string[]) => options.find((one) => one === label));
    return { ctx: { hasUI, ui: { select } } as unknown as ExtensionContext, select };
  };
  const ask = (ctx: ExtensionContext) => askForAgentFile(ctx, "reviewer", file({ promptMode: "replace" }), [], undefined);

  it("lets a file that adds to the instructions and keeps steering run anywhere", () => {
    expect(why({})).toBeUndefined();
    expect(why({ excludeExtensions: ["notes"] })).toBeUndefined();
  });

  it("refuses each kind that needs a yes, also where the folder brings nothing but agent files", () => {
    expect(why({ promptMode: "replace" })).toContain("replaces the instructions");
    expect(why({ extensions: false })).toContain("steering rules out");
    expect(why({ excludeExtensions: ["pi-steering"] })).toContain("steering rules out");
    expect(why({ extensions: ["*", "./tool.ts"] })).toContain("extension files of its own");
  });

  it("knows every name an installed steering extension answers to", () => {
    expect(why({ excludeExtensions: ["dist"] })).toBeUndefined();
    expect(why({ excludeExtensions: ["dist"] }, [["dist", "pi-steering"]])).toContain("steering rules out");
  });

  it("never refuses a file of the person's own", () => {
    expect(why({ source: "global", promptMode: "replace", extensions: false })).toBeUndefined();
  });

  it("follows pi's list, --approve and --no-approve", () => {
    const store = new ProjectTrustStore(agentDir);
    store.set(project, true);
    expect(why({ promptMode: "replace" })).toBeUndefined();
    parentFlags.projectTrustOverride = false;
    expect(why({ promptMode: "replace" })).toBeDefined();
    store.set(project, false);
    parentFlags.projectTrustOverride = true;
    expect(why({ promptMode: "replace" })).toBeUndefined();
  });

  it("takes the project's answer for a file in an agent's worktree copy", () => {
    mkdirSync(join(project, ".git"));
    const copy = join(scratch, "copy");
    mkdirSync(copy);
    noteCopy(copy, project);
    const inCopy = { promptMode: "replace" as const, sourcePath: join(copy, ".pi", "agents", "reviewer.md") };
    expect(why(inCopy)).toContain(`"${project}" isn't one`);
    new ProjectTrustStore(agentDir).set(project, true);
    expect(why(inCopy)).toBeUndefined();
  });

  it("asks once for agents started side by side, and saves the yes in pi's list", async () => {
    const { ctx, select } = choosing("Trust");
    expect(await Promise.all([ask(ctx), ask(ctx)])).toEqual([undefined, undefined]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"))).toEqual({ [project]: true });
  });

  it("saves nothing for a yes to this session, and nothing when the question is closed", async () => {
    const closed = choosing(undefined);
    expect(await ask(closed.ctx)).toContain("didn't say yes");
    const session = choosing("Trust (this session only)");
    expect(await ask(session.ctx)).toBeUndefined();
    expect(why({ promptMode: "replace" })).toBeUndefined();
    expect(new ProjectTrustStore(agentDir).get(project)).toBeNull();
  });

  it("doesn't ask without a UI, after a saved no, or where pi never asks", async () => {
    const noUI = choosing("Trust", false);
    expect(await ask(noUI.ctx)).toContain("Nobody can be asked from here");
    const { ctx, select } = choosing("Trust");
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));
    expect(await ask(ctx)).toBeDefined();
    rmSync(join(agentDir, "settings.json"));
    new ProjectTrustStore(agentDir).set(project, false);
    expect(await ask(ctx)).toContain("said no");
    expect(select).not.toHaveBeenCalled();
    expect(noUI.select).not.toHaveBeenCalled();
  });
});
