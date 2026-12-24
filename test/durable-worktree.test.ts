/**
 * `isolation: "worktree"` on the durable engine: a helper works in its own copy of the repo, its changes come back on a
 * branch its answer names, and a later message finds them. The rules are the CLI's (`shared/worktree.ts`); what is
 * tried here is the outcome on real git, through the machine a host hands in.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersonEnv } from "../src/shared/person-files.js";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench, type Respond } from "./helpers/roam-engine-bench.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

/** The machine doesn't answer. */
let away = false;
/** This computer, as a host hands a conversation's machine to the engine. */
const here = {
  cwd: tmpdir(),
  exec: (command: readonly string[], options: { cwd?: string; onOutput?: (text: string, context: unknown, info: object) => void }) =>
    new Promise((resolve) => {
      const [file, args] = typeof command === "string" ? ["sh", ["-c", command]] : [command[0]!, command.slice(1)];
      execFile(file, args, { cwd: options.cwd }, (error, stdout, stderr) => {
        options.onOutput?.(stdout, undefined, { stream: "stdout" });
        options.onOutput?.(stderr, undefined, { stream: "stderr" });
        resolve({ ok: true, value: { exitCode: error === null ? 0 : Number(error.code) || 1 } });
      });
    }),
  fileInfo: async (path: string) =>
    away ? { ok: false, error: { code: "unknown", message: "no answer" } } : existsSync(path) ? { ok: true, value: { isDirectory: statSync(path).isDirectory() } } : { ok: false, error: { code: "not_found" } },
  canonicalPath: async (path: string) => ({ ok: true, value: realpathSync(path) }),
} as unknown as PersonEnv;

describe('isolation: "worktree" on this engine', () => {
  let dir: string;
  let repo: string;
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pc-durable-worktree-"));
    repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "test@test.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(join(repo, "README.md"), "# Test\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-m", "initial");
  });
  afterEach(async () => {
    away = false;
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A session in `cwd`; its helpers have a tool that writes a file where they work. */
  const open = async (cwd: string, respond: Respond, then: () => void = () => {}) => {
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    const worker = ["---", 'description: "Works."', "prompt_mode: append", "model: faux/helper-model", "---", "Do it."];
    writeFileSync(join(agentDir, "agents", "worker.md"), worker.join("\n") + "\n");
    const place = async (id: unknown) => (await bench!.rows())[String(id)]?.worktree?.path as string;
    bench = await openBench(join(dir, "store"), respond, {
      rules: { host: durableHost({ agentDir, builtinToolNames: ["read"] }), cwd, machine: async () => here },
      extension: {
        name: "test.write",
        tools: [
          {
            name: "write_here",
            description: "Writes a file.",
            parameters: { type: "object", properties: {} },
            execute: async (_args: object, api: { conversationId: unknown }) => {
              writeFileSync(join(await place(api.conversationId), "made.txt"), "made\n");
              then();
              return { output: [{ type: "text", text: "written" }] };
            },
          },
        ],
      },
    } as never);
    return bench;
  };
  const start = call("Agent", { prompt: "make the file", description: "Make a file", subagent_type: "worker", isolation: "worktree" });

  it("keeps the helper's changes on a branch its answer names, and gives them back to the next message", async () => {
    const b = await open(repo, (text) => {
      if (text === "begin") return start;
      if (text === "once more") return call("SendMessage", { to: "worker", message: "look again" });
      if (text.includes("make the file")) return call("write_here", {});
      return "done";
    });
    await b.ask(b.root, "begin");
    expect(await b.quiet()).toBe(true);

    const [row] = Object.values(await b.rows());
    const { path, branch } = row!.worktree!;
    expect((await b.transcript(b.root)).join("\n")).toContain("Changes saved to branch `" + branch + "`. Merge with: `git merge " + branch + "`");
    expect(git(repo, "show", branch + ":made.txt")).toBe("made");
    expect(existsSync(join(repo, "made.txt"))).toBe(false);
    expect(existsSync(path)).toBe(false);

    await b.ask(b.root, "once more");
    expect(await b.quiet()).toBe(true);
    expect((await b.transcript(b.root)).join("\n")).toContain("No new changes; this agent's earlier changes are on branch `" + branch + "`.");
    expect(existsSync(path)).toBe(false);
    expect(b.reports).toEqual([]);
  });

  it("finds the changes again when the clean-up was cut off", async () => {
    const respond: Respond = (text) => {
      if (text === "begin") return start;
      if (text === "once more") return call("SendMessage", { to: "worker", message: "look again" });
      if (text.includes("make the file")) return call("write_here", {});
      return "done";
    };
    // Once the file is written its machine is gone.
    let b = await open(repo, respond, () => { away = true; });
    await b.ask(b.root, "begin");
    expect(await b.quiet()).toBe(true);
    const [row] = Object.values(await b.rows());
    const { path, branch, open: stillOpen } = row!.worktree!;
    expect(stillOpen).toBe(true);
    expect((await b.transcript(b.root)).join("\n")).toContain("could not be saved to a branch (no answer). They are still in its worktree: `" + path + "`.");
    expect(existsSync(join(path, "made.txt"))).toBe(true);

    // What a clean-up does before it writes down that it did: then the server stops.
    await b.close();
    git(path, "add", "-A");
    git(path, "commit", "-m", "saved");
    git(path, "branch", branch);
    git(repo, "worktree", "remove", "--force", path);
    away = false;

    b = await open(repo, respond);
    await b.ask(b.root, "once more");
    expect(await b.quiet()).toBe(true);
    expect((await b.transcript(b.root)).join("\n")).toContain("this agent's earlier changes are on branch `" + branch + "`.");
    expect(git(repo, "show", branch + ":made.txt")).toBe("made");
    expect(existsSync(path)).toBe(false);
  });

  it("starts nobody where there is no repo to copy", async () => {
    const plain = join(dir, "plain");
    mkdirSync(plain);
    const b = await open(plain, (text) => (text === "begin" ? start : "done"));
    await b.ask(b.root, "begin");
    expect((await b.transcript(b.root)).join("\n")).toContain('Cannot run with isolation: "worktree"');
    expect(await b.rows()).toEqual({});
  });
});
