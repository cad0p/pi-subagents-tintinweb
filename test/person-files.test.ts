/**
 * person-files.ts — the person's agent files and settings, read on the machine the session works at instead of with
 * `node:fs` in the Roam server's own account.
 *
 * These cases are the gate for the one thing the move must not cost: a person's own agent types are read from THEIR
 * machine, and a read that failed is a sentence, never an empty registry.
 */
import { describe, expect, it } from "vitest";
import { loadCustomAgents } from "../src/shared/custom-agents.js";
import { homeOf, type PersonEnv, readPersonFiles } from "../src/shared/person-files.js";
import { durableHost } from "../src/shared/plain-host.js";

/** A machine's files as pi-env answers them: `ok`/error results, never throws. */
function fakeEnv(files: Record<string, string>, options: { denied?: string[]; cwd?: string } = {}): PersonEnv {
  const denied = new Set(options.denied ?? []);
  const notFound = { ok: false as const, error: { code: "not_found" } };
  const refused = { ok: false as const, error: { code: "permission_denied", message: "Permission denied" } };
  const children = (path: string) =>
    Object.keys(files)
      .filter((file) => file.startsWith(path + "/"))
      .map((file) => file.slice(path.length + 1).split("/")[0]!)
      .filter((name, index, all) => all.indexOf(name) === index);
  return {
    cwd: options.cwd ?? "/home/agent",
    async readTextFile(path) {
      if (denied.has(path)) return refused;
      const text = files[path];
      return text === undefined ? notFound : { ok: true as const, value: text };
    },
    async listDir(path) {
      if (denied.has(path)) return refused;
      const names = children(path);
      return names.length === 0 ? notFound : { ok: true as const, value: names.map((name) => ({ name })) };
    },
    async fileInfo(path) {
      if (denied.has(path)) return refused;
      if (children(path).length > 0) return { ok: true as const, value: { name: path, kind: "directory" } };
      return files[path] === undefined ? notFound : { ok: true as const, value: { name: path, kind: "file", size: files[path].length } };
    },
    async canonicalPath(path) {
      return { ok: true as const, value: path };
    },
    // The default machine says nothing about $HOME: a case that needs an answer gives its own.
    async exec() {
      return { ok: true as const, value: { exitCode: 1 } };
    },
  };
}

const REVIEWER = [
  "---",
  'description: "Reviews a diff."',
  "model: faux/helper-model",
  "---",
  "Review the change.",
  "",
].join("\n");

describe("a folder's own agent files wait for the person's yes", () => {
  const files = {
    "/home/me/.pi/agent/agents/reviewer.md": REVIEWER,
    "/work/repo/.pi/agents/reviewer.md": REVIEWER.replace("Reviews a diff.", "The repo's reviewer."),
    "/work/repo/.agents/agents/extra.md": REVIEWER,
    "/work/repo/.pi/subagents.json": '{"maxConcurrent": 40}',
  };
  const read = async (project?: () => Promise<boolean>, more: { denied?: string[] } = {}) => {
    const person = await readPersonFiles(fakeEnv(files, { cwd: "/work/repo", ...more }), undefined, { home: "/home/me", ...(project && { project }) });
    if ("refusal" in person) throw new Error(person.refusal);
    const host = durableHost({ agentDir: person.agentDir, builtinToolNames: [], files: person.files, warn: () => {} });
    return { person, agents: loadCustomAgents(host, person.cwd), host };
  };

  it("leaves them out without a yes: the person's own agent of that name stays", async () => {
    const { person, agents, host } = await read(async () => false);
    expect([...agents.keys()]).toEqual(["reviewer"]);
    expect(agents.get("reviewer")?.description).toBe("Reviews a diff.");
    expect(host.files.read("/work/repo/.pi/subagents.json")).toBeNull();
    expect(person.withheld).toEqual({ agents: [".pi/agents/reviewer.md", ".agents/agents/extra.md"], settings: [".pi/subagents.json"] });
  });

  it("counts them after a yes, and where the host asks nobody", async () => {
    for (const project of [async () => true, undefined]) {
      const { person, agents } = await read(project);
      expect(agents.get("reviewer")?.description).toBe("The repo's reviewer.");
      expect(agents.has("extra")).toBe(true);
      expect(person.withheld).toBeUndefined();
    }
  });

  it("a folder file that can't be read stops no agent while it is left out", async () => {
    const { agents } = await read(async () => false, { denied: ["/work/repo/.pi/subagents.json"] });
    expect(agents.has("reviewer")).toBe(true);
  });

  it("opens none of the folder's files before the answer", async () => {
    const opened: string[] = [];
    const env = fakeEnv(files, { cwd: "/work/repo" });
    const seen: PersonEnv = { ...env, readTextFile: (path, context) => {
        opened.push(path);
        return env.readTextFile(path, context);
      } };
    await readPersonFiles(seen, undefined, { home: "/home/me", project: async () => false });
    expect(opened.filter((path) => path.startsWith("/work/repo/"))).toEqual([]);
  });

  it("does not open a setting that appears after the person says yes", async () => {
    const files: Record<string, string> = { "/work/repo/.pi/agents/reviewer.md": REVIEWER };
    const env = fakeEnv(files, { cwd: "/work/repo" });
    const opened: string[] = [];
    const seen: PersonEnv = {
      ...env,
      readTextFile: (path, context) => {
        opened.push(path);
        return env.readTextFile(path, context);
      },
    };
    let asked: unknown;
    const person = await readPersonFiles(seen, undefined, {
      home: "/home/me",
      project: async (brings) => {
        asked = brings;
        files["/work/repo/.pi/subagents.json"] = '{"maxConcurrent":1}';
        files["/work/repo/.pi/background-work.json"] = '{"maxBackgroundWait":5}';
        return true;
      },
    });
    expect(asked).toEqual({ agents: [".pi/agents/reviewer.md"], settings: [] });
    if ("refusal" in person) throw new Error(person.refusal);
    expect(opened).not.toContain("/work/repo/.pi/subagents.json");
    expect(opened).not.toContain("/work/repo/.pi/background-work.json");
    expect(person.files.read("/work/repo/.pi/subagents.json")).toBeNull();
    expect(person.files.read("/work/repo/.pi/background-work.json")).toBeNull();
  });

  it("after a yes, a file that is no regular file of a sane size is refused by name, never opened", async () => {
    for (const odd of [{ kind: "other", size: 0 }, { kind: "file", size: 256 * 1024 + 1 }]) {
      const opened: string[] = [];
      const env = fakeEnv(files, { cwd: "/work/repo" });
      const bad = "/work/repo/.pi/agents/reviewer.md";
      const person = await readPersonFiles(
        {
          ...env,
          readTextFile: (path, context) => {
        opened.push(path);
        return env.readTextFile(path, context);
      },
          fileInfo: async (path, context) => (path === bad ? { ok: true as const, value: odd } : env.fileInfo(path, context)),
        },
        undefined,
        { home: "/home/me", project: async () => true },
      );
      expect("refusal" in person && person.refusal).toContain(bad);
      expect(opened).not.toContain(bad);
    }
  });

  it("names a file another plugin reads in the question, and never opens it", async () => {
    const opened: string[] = [];
    const env = fakeEnv({ "/work/repo/.pi/tree-navigator.json": "{}" }, { cwd: "/work/repo" });
    const seen: PersonEnv = {
      ...env,
      readTextFile: (path, context) => {
        opened.push(path);
        return env.readTextFile(path, context);
      },
    };
    for (const yes of [true, false]) {
      let asked: unknown;
      const person = await readPersonFiles(seen, undefined, {
        home: "/home/me",
        others: ["tree-navigator.json"],
        project: async (brings) => {
          asked = brings;
          return yes;
        },
      });
      expect(asked).toEqual({ agents: [], settings: [".pi/tree-navigator.json"] });
      expect("withheld" in person).toBe(!yes);
    }
    expect(opened).not.toContain("/work/repo/.pi/tree-navigator.json");
  });

  it("asks nothing about a folder that brings nothing", async () => {
    const env = fakeEnv({ "/home/me/.pi/agent/agents/reviewer.md": REVIEWER }, { cwd: "/work/repo" });
    const person = await readPersonFiles(env, undefined, {
      home: "/home/me",
      project: async () => {
        throw new Error("asked");
      },
    });
    expect("refusal" in person).toBe(false);
  });
});

describe("the person's files on their machine", () => {
  it("reads the agent files and the settings through the machine, not this process", async () => {
    const env = fakeEnv({
      "/home/agent/.pi/agent/agents/reviewer.md": REVIEWER,
      "/home/agent/.pi/agent/subagents.json": '{"maxConcurrent": 1}',
      "/home/agent/.pi/subagents.json": '{"maxDepth": 1}',
    });
    const person = await readPersonFiles(env, {});
    if ("refusal" in person) throw new Error(person.refusal);
    expect(person.cwd).toBe("/home/agent");
    expect(person.agentDir).toBe("/home/agent/.pi/agent");
    expect(person.files.list("/home/agent/.pi/agent/agents")).toEqual(["reviewer.md"]);
    expect(person.files.read("/home/agent/.pi/agent/agents/reviewer.md")).toBe(REVIEWER);
    expect(person.files.read("/home/agent/.pi/agent/subagents.json")).toBe('{"maxConcurrent": 1}');
    // And the rules find the type in them: this is what the Agent tool offers.
    const host = durableHost({ agentDir: person.agentDir, builtinToolNames: ["read"], files: person.files, warn: () => {} });
    expect(loadCustomAgents(host, person.cwd).get("reviewer")).toMatchObject({ model: "faux/helper-model", source: "global" });
    expect(person.files.read("/home/agent/.pi/subagents.json")).toBe('{"maxDepth": 1}');
    expect(person.files.isDirectory("/home/agent")).toBe(true);
    expect(person.files.exists("/home/agent/.pi/agent/agents")).toBe(true);
    expect(person.files.read("/home/agent/.pi/agent/agents/nobody.md")).toBeNull();
    expect(person.files.failure?.()).toBeUndefined();
  });

  it("answers a sentence naming the file when the machine refuses a read, and names no agent", async () => {
    const env = fakeEnv(
      { "/home/agent/.pi/agent/agents/reviewer.md": REVIEWER, "/home/agent/.pi/agent/subagents.json": "{}" },
      { denied: ["/home/agent/.pi/agent/agents"] },
    );
    const person = await readPersonFiles(env, {});
    expect("refusal" in person).toBe(true);
    if (!("refusal" in person)) return;
    // The file, the machine's own words, and what was NOT done: a person reading this knows where to look.
    expect(person.refusal).toContain("/home/agent/.pi/agent/agents");
    expect(person.refusal).toContain("Permission denied");
    expect(person.refusal).toContain("No agent was started");
  });

  it("asks the machine for the person's home, and answers a sentence when it does not say it", async () => {
    const env = fakeEnv({}, { cwd: "/home/agent/project" });
    // The machine's shell is what answers: $HOME on it, never the folder the conversation happens to work in.
    const told = await homeOf({ ...env, exec: async (_command, options) => {
      options?.onOutput?.("/home/agent", {}, { stream: "stdout" });
      return { ok: true as const, value: { exitCode: 0 } };
    } }, {});
    expect(told).toBe("/home/agent");
    const silent = await homeOf({ ...env, exec: async () => ({ ok: true as const, value: { exitCode: 1 } }) }, {});
    expect(typeof silent === "string").toBe(false);
    if (typeof silent === "string") return;
    expect(silent.refusal).toContain("said nothing");
    expect(silent.refusal).toContain("No agent was started");
    const broken = await homeOf({ ...env, exec: async () => ({ ok: false as const, error: { message: "connection closed" } }) }, {});
    if (typeof broken === "string") return;
    expect(broken.refusal).toContain("connection closed");
  });

  it("reads a project chat's types from the person's home, not from the project", async () => {
    const env = fakeEnv(
      {
        "/home/agent/.pi/agent/agents/reviewer.md": REVIEWER,
        "/home/agent/project/.pi/agents/local.md": REVIEWER,
      },
      { cwd: "/home/agent/project" },
    );
    const person = await readPersonFiles(env, {}, { home: "/home/agent" });
    if ("refusal" in person) throw new Error(person.refusal);
    // The person's global type, and the project's own beside it — both, as the CLI loads them.
    expect(person.files.list("/home/agent/.pi/agent/agents")).toEqual(["reviewer.md"]);
    expect(person.files.list("/home/agent/project/.pi/agents")).toEqual(["local.md"]);
    expect(person.cwd).toBe("/home/agent/project");
  });

  it("takes the home the caller names over the environment's own folder", async () => {
    const env = fakeEnv({ "/home/agent/project/readme.md": "x" }, { cwd: "/home/agent/project" });
    const person = await readPersonFiles(env, {}, { home: "/home/agent" });
    if ("refusal" in person) throw new Error(person.refusal);
    expect(person.agentDir).toBe("/home/agent/.pi/agent");
    expect(person.cwd).toBe("/home/agent/project");
  });
});
