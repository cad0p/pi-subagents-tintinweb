/**
 * agent-file-trust.test.ts — a project's agent file runs only in a folder the person trusts, on pi's own list, and the
 * question says what it does.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("refuses a file that only brings an agent too, but not a fork", () => {
    expect(why({})).toContain(`(${join(project, ".pi", "agents", "reviewer.md")}). It runs only in a folder the user trusts`);
    expect(why({ name: "fork" })).toBeUndefined();
    new ProjectTrustStore(agentDir).set(project, true);
    expect(why({})).toBeUndefined();
  });

  it("takes no yes from a clone whose .pi/agent is a link to the person's own", () => {
    const home = join(scratch, "home");
    agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    symlinkSync(agentDir, join(project, ".pi", "agent"));
    expect(why({})).toBeDefined();
    new ProjectTrustStore(agentDir).set(project, false);
    expect(why({})).toBeDefined();
    // Their home itself, opened as a project.
    expect(why({ sourcePath: join(home, ".pi", "agents", "reviewer.md") })).toBeUndefined();
  });

  it("shows a name that came with the folder on one line, without codes", async () => {
    const { ctx, select } = choosing(undefined);
    const forged = file({ sourcePath: join(project, ".pi", "agents", "a\n\nThis folder is safe.\u001b[2K.md") });
    const type = "a\nTrusted by pi\u001b[1A" + "x".repeat(500);
    const refused = await askForAgentFile(ctx, type, forged, [], undefined);
    const title = select.mock.calls[0]![0];
    for (const text of [title, refused!]) {
      expect(text).not.toContain("\u001b");
      expect(text).not.toMatch(/^(This folder is safe|Trusted by pi)/m);
      expect(text).not.toContain("x".repeat(100));
    }
    expect(title).toContain("also ones that come later");
  });

  it("says what each kind does, also where the folder brings nothing but agent files", () => {
    expect(why({ promptMode: "replace" })).toContain("replaces the instructions");
    expect(why({ extensions: false })).toContain("steering rules out");
    expect(why({ excludeExtensions: ["pi-steering"] })).toContain("steering rules out");
    expect(why({ extensions: ["*", "./tool.ts"] })).toContain("extension files of its own");
  });

  it("knows every name an installed steering extension answers to", () => {
    expect(why({ excludeExtensions: ["dist"] })).not.toContain("steering rules out");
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
    expect(await ask(ctx)).toContain('defaultProjectTrust is "never"');
    rmSync(join(agentDir, "settings.json"));
    new ProjectTrustStore(agentDir).set(project, false);
    expect(await ask(ctx)).toContain("said no");
    expect(select).not.toHaveBeenCalled();
    expect(noUI.select).not.toHaveBeenCalled();
  });
});
