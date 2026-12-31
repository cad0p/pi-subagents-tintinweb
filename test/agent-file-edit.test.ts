import { parseFrontmatter as piParse } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { agentFields, agentFolders, agentNameProblem, agentPlace, agentTextProblem, ejectedAgentText, findAgentFile, newAgentText, withAgentFields } from "../src/shared/agent-file-edit.js";
import { DEFAULT_AGENTS } from "../src/shared/default-agents.js";
import { parseFrontmatter as plainParse } from "../src/shared/plain-host.js";
import type { AgentConfig } from "../src/shared/types.js";

const cli = (text: string) => piParse<Record<string, unknown>>(text);
/** The CLI's reader and Pi Roam's: a file made for one must say the same to the other. */
const READERS = [["pi", cli], ["Pi Roam", plainParse]] as const;

const FILE = [
  "---",
  "# mine, keep",
  "my_key: 1 # what is this",
  "model: anthropic/claude-opus-4-6 # the big one",
  "description: Looks at code",
  "skills:",
  "  - notes",
  "  - tests",
  "tools: read, bash",
  "",
  "prompt_mode: replace",
  "---",
  "",
  "You look at code.",
  "",
  "---",
  "",
  "Be kind.",
  "",
].join("\n");

describe.each(READERS)("changing the fields of an agent file, read by %s", (_who, parse) => {
  it("changes that line and no other byte", () => {
    expect(withAgentFields(FILE, { model: "openai/gpt-6" }, parse)).toBe(FILE.replace("anthropic/claude-opus-4-6", "openai/gpt-6"));
    expect(withAgentFields(FILE, { description: "It's new: #1" }, parse)).toBe(FILE.replace("Looks at code", "'It''s new: #1'"));
  });

  it("gives back the same text when nothing changed, with every field sent", () => {
    expect(withAgentFields(FILE, agentFields(FILE, parse), parse)).toBe(FILE);
    expect(withAgentFields(FILE, {}, parse)).toBe(FILE);
  });

  it("puts a new field after the ones it follows, and takes an empty one out with its comment kept", () => {
    expect(withAgentFields(FILE, { thinking: "high" }, parse)).toBe(FILE.replace("tools: read, bash\n", "tools: read, bash\nthinking: high\n"));
    expect(withAgentFields(FILE, { model: "" }, parse)).toBe(FILE.replace("model: anthropic/claude-opus-4-6 # the big one", "# the big one"));
  });

  it("changes the instructions and keeps the space around them", () => {
    expect(withAgentFields(FILE, { instructions: "Now this." }, parse)).toBe(FILE.slice(0, FILE.indexOf("You look")) + "Now this.\n");
  });

  it("keeps a file's Windows line ends", () => {
    const windows = FILE.replaceAll("\n", "\r\n");
    expect(withAgentFields(windows, { thinking: "low", instructions: "One\nTwo" }, parse)).toBe(
      (FILE.slice(0, FILE.indexOf("You look")) + "One\nTwo\n").replace("tools: read, bash\n", "tools: read, bash\nthinking: low\n").replaceAll("\n", "\r\n"),
    );
    expect(withAgentFields(windows, agentFields(windows, parse), parse)).toBe(windows);
  });

  it("replaces a list of lines by one line", () => {
    const list = "---\ntools:\n  - read\n  - bash\nmodel: a/b\n---\n\nHi\n";
    expect(agentFields(list, parse).tools).toBe("read, bash");
    expect(withAgentFields(list, { tools: "read" }, parse)).toBe("---\ntools: read\nmodel: a/b\n---\n\nHi\n");
  });

  it("gives fields to a file that has none", () => {
    expect(withAgentFields("Just words.\n", { model: "a/b" }, parse)).toBe("---\nmodel: a/b\n---\n\nJust words.\n");
    expect(withAgentFields("---\nmodel: a/b\n---", { instructions: "Hi" }, parse)).toBe("---\nmodel: a/b\n---\n\nHi\n");
  });

  it.each(["3", "true", "- a", "a: b", "a #b", "'q'", '"q"', "it's", "back\\slash", "*", "null", "[x]", "@me", "end:", "a\\' # b", "é 日本"])("a description of %s comes back as written", (words) => {
    expect(agentFields(newAgentText({ description: words, instructions: "x" }), parse).description).toBe(words);
    expect(agentFields(withAgentFields(FILE, { description: words }, parse), parse).description).toBe(words);
  });

  it("a built-in type as a file says what the built-in does", () => {
    for (const config of DEFAULT_AGENTS.values()) {
      const { description, instructions } = agentFields(ejectedAgentText(config), parse);
      expect({ description, instructions }).toEqual({ description: config.description, instructions: config.systemPrompt.trim() });
    }
  });
});

describe("a file whose fields can't be changed one by one", () => {
  it("is refused rather than changed elsewhere", () => {
    const anchored = "---\nmodel: &m a/b\ndescription: *m\n---\n\nHi\n";
    expect(() => withAgentFields(anchored, { model: "c/d" }, cli)).toThrow();
    const flow = "---\n{ model: a/b, description: x }\n---\n\nHi\n";
    expect(() => withAgentFields(flow, { model: "c/d" }, cli)).toThrow();
  });

  it("a block of text is one field, where the CLI reads one", () => {
    expect(withAgentFields("---\ndescription: >\n  one\n\n  two\nmodel: a/b\n---\n\nHi\n", { description: "three" }, cli)).toBe("---\ndescription: three\nmodel: a/b\n---\n\nHi\n");
  });
});

describe("a new agent", () => {
  it("is the file the wizard always wrote", () => {
    expect(newAgentText({ description: "Reviews code", tools: "read, bash", model: "a/b", thinking: "high", instructions: "Look." })).toBe(
      "---\ndescription: Reviews code\ntools: read, bash\nmodel: a/b\nthinking: high\nprompt_mode: replace\n---\n\nLook.\n",
    );
  });

  it.each(["../x", "a/b", "a\\b", ".hidden", "..", "a b", "", "fork", "Fork", "default", "-x", "a\u0000", "a\nb", "x".repeat(201), "con:x"])("can't be called %j", (name) => {
    expect(agentNameProblem(name)).toBeTypeOf("string");
  });

  it.each(["reviewer", "Explore", "code-reviewer_2", "v1.2", "prüfer"])("can be called %s", (name) => {
    expect(agentNameProblem(name)).toBeUndefined();
  });
});

it("says what is wrong with a text", () => {
  expect(agentTextProblem(FILE, plainParse)).toBeUndefined();
  expect(agentTextProblem("---\nmodel: a/b\n", plainParse)).toContain("---");
  expect(agentTextProblem("---\nthinking: loud\n---\n", plainParse)).toContain("loud");
  expect(agentTextProblem("---\n- x\n---\n", plainParse)).toBeTypeOf("string");
});

it("finds the file that counts, and says where a type comes from", () => {
  const folders = agentFolders("/home/me/.pi/agent", "/work");
  const there = new Set(["/work/.agents/agents/a.md", "/home/me/.pi/agent/agents/a.md"]);
  expect(findAgentFile({ exists: (path) => there.has(path) }, folders, "a")).toEqual({ path: "/work/.agents/agents/a.md", location: "workspace" });
  expect(findAgentFile({ exists: () => false }, folders, "a")).toBeUndefined();
  const from = (source: "project" | "global" | "default", sourcePath?: string) => agentPlace({ source, sourcePath } as AgentConfig);
  expect([from("project", "/work/.agents/agents/a.md"), from("project", "/work/.pi/agents/a.md"), from("global", "/home/me/.pi/agent/agents/a.md"), from("default")]).toEqual(["workspace", "project", "personal", "built-in"]);
});
