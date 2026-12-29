/**
 * shared-boundary.test.ts — `src/shared` is the part other hosts run, so it may import only itself, node's
 * builtins and the packages listed here. One host import would make every other host install pi.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { agentToolParameters } from "../src/agent-tools-text.js";
import { piHost } from "../src/pi-host.js";
import { agentToolSchema } from "../src/shared/agent-tool.js";
import type { Host } from "../src/shared/host.js";
import { targetTrustRefusal } from "../src/shared/project-trust.js";

const SHARED = fileURLToPath(new URL("../src/shared", import.meta.url));

/** Small, pure packages a shared module may import. Adding one makes every host install it. */
const ALLOWED_PACKAGES: ReadonlySet<string> = new Set(["croner"]);

const scratch: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagents-shared-"));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(".ts")).map((file) => join(dir, file));
}

/** Every import in `dir` that leaves it: types, re-exports and dynamic imports included. */
function importsLeaving(dir: string): string[] {
  const leaving: string[] = [];
  for (const file of sources(dir)) {
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf-8"), true, true).importedFiles) {
      const allowed = fileName.startsWith(".")
        ? resolve(dirname(file), fileName).startsWith(dir + sep)
        : fileName.startsWith("node:") || builtinModules.includes(fileName) || ALLOWED_PACKAGES.has(fileName);
      if (!allowed) leaving.push(`${basename(file)}: ${fileName}`);
    }
  }
  return leaving;
}

describe("src/shared boundary", () => {
  it("imports no host", () => {
    expect(sources(SHARED).length).toBeGreaterThan(10);
    expect(importsLeaving(SHARED)).toEqual([]);
  });

  it("is caught by every way to import one", () => {
    const dir = scratchDir();
    writeFileSync(join(dir, "ok.ts"), 'import { join } from "node:path";\nimport { a } from "./a.js";\n');
    writeFileSync(join(dir, "value.ts"), 'import { getAgentDir } from "@earendil-works/pi-coding-agent";\n');
    writeFileSync(join(dir, "type.ts"), 'import type { KeyId } from "@earendil-works/pi-tui";\n');
    writeFileSync(join(dir, "reexport.ts"), 'export * from "../index.js";\n');
    writeFileSync(join(dir, "dynamic.ts"), 'const pi = await import("@earendil-works/pi-ai");\n');
    expect(importsLeaving(dir).sort()).toEqual([
      "dynamic.ts: @earendil-works/pi-ai",
      "reexport.ts: ../index.js",
      "type.ts: @earendil-works/pi-tui",
      "value.ts: @earendil-works/pi-coding-agent",
    ]);
  });

  // The real thing: the compiled folder alone, in a process that has no pi package to find, running a host's first
  // steps — read the settings and the agent files, pick a type, build the tool.
  it("runs in a process without pi", () => {
    const dir = scratchDir();
    const lib = join(dir, "shared");
    mkdirSync(lib);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    for (const file of sources(SHARED)) {
      const { outputText } = ts.transpileModule(readFileSync(file, "utf-8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
      });
      writeFileSync(join(lib, basename(file).replace(/\.ts$/, ".js")), outputText);
    }
    const agentDir = join(dir, "home");
    const project = join(dir, "project");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "helper.md"), "---\ndescription: Helps\nmodel: some/model\n---\nHelp.\n");
    writeFileSync(join(agentDir, "subagents.json"), '{ "maxConcurrent": 24, "disableDefaultAgents": true }');
    writeFileSync(join(project, ".pi", "subagents.json"), '{ "maxConcurrent": 6 }');
    writeFileSync(
      join(dir, "host.js"),
      `import * as rules from "./shared/index.js";
import { nodeFiles } from "./shared/node-files.js";
const [agentDir, project] = process.argv.slice(2);
const pi = await import("@earendil-works/pi-coding-agent").then(() => "found", (err) => err.code);
const host = {
  agentDir: () => agentDir,
  files: nodeFiles,
  parseFrontmatter: (text) => {
    const [, head, body] = text.split(/^---$/m);
    return { frontmatter: Object.fromEntries(head.trim().split("\\n").map((line) => line.split(": "))), body };
  },
  builtinToolNames: ["read", "bash"],
  enabledModels: () => undefined,
  trust: { override: () => undefined, decision: () => null, needsDecision: () => true, trustedByDefault: () => false, howToTrust: "HOW" },
  warn: (message) => { throw new Error(message); },
};
const settings = { ...rules.DEFAULT_SETTINGS, ...rules.loadSettings(host, project) };
const registry = rules.buildAgentRegistry(rules.loadCustomAgents(host, project), { disableDefaults: settings.disableDefaultAgents });
const types = rules.getAvailableTypesIn(registry);
let refusal;
try {
  rules.normalizeSpawnCwd(host, project, { baseCwd: agentDir, isolation: undefined, fileIsolation: undefined, type: "helper", fork: false, worktreeIsolation: false });
} catch (err) { refusal = err.message; }
console.log(JSON.stringify({
  pi,
  maxConcurrent: settings.maxConcurrent,
  graceTurns: settings.graceTurns,
  types,
  resolved: rules.resolveSpawnTypeIn(registry, "HELPER", settings.fallbackSubagent),
  list: rules.buildTypeListText(host, types, (name) => rules.getAgentConfigIn(registry, name)),
  fields: Object.keys(rules.agentToolSchema(host, { isolation: false, schedule: false }).properties),
  refusal,
}));
`,
    );

    const { refusal, list, ...rest } = JSON.parse(
      execFileSync(process.execPath, ["host.js", agentDir, project], { cwd: dir, encoding: "utf-8", env: { PATH: process.env.PATH } }),
    );
    expect(rest).toEqual({
      pi: "ERR_MODULE_NOT_FOUND",
      maxConcurrent: 6,
      graceTurns: 5,
      types: ["helper", "fork"],
      resolved: { ok: true, type: "helper" },
      fields: ["prompt", "description", "name", "subagent_type", "max_turns", "cwd"],
    });
    expect(list).toContain("- helper: Helps (model) (Tools: *)");
    expect(refusal).toMatch(/is not a trusted project.*HOW$/);
  });
});

describe("Agent tool fields", () => {
  it.each([
    { isolation: true, schedule: true },
    { isolation: false, schedule: false },
  ])("are the same in the CLI's TypeBox and the shared JSON Schema (%o)", (gates) => {
    const shared = agentToolSchema(piHost, gates);
    const cli = JSON.parse(JSON.stringify(agentToolParameters(gates)));
    expect(cli).toEqual(shared);
    expect(Object.keys(cli.properties)).toEqual(Object.keys(shared.properties));
  });
});

describe("folder trust, in the order pi asks", () => {
  const trust = (facts: { override?: boolean; decision?: boolean; needs?: boolean; byDefault?: boolean }): Host => ({
    ...piHost,
    trust: {
      override: () => facts.override,
      decision: () => facts.decision ?? null,
      needsDecision: () => facts.needs ?? false,
      trustedByDefault: () => facts.byDefault ?? false,
      howToTrust: "HOW",
    },
  });

  it.each([
    { why: "nothing to trust, no decision", facts: {}, trusted: true },
    { why: "nothing to trust, but refused before", facts: { decision: false }, trusted: false },
    { why: "needs a decision, none saved", facts: { needs: true }, trusted: false },
    { why: "needs a decision, saved", facts: { needs: true, decision: true }, trusted: true },
    { why: "a saved refusal beats the default", facts: { needs: true, decision: false, byDefault: true }, trusted: false },
    { why: "the default", facts: { needs: true, byDefault: true }, trusted: true },
    { why: "the override beats a saved decision", facts: { needs: true, decision: true, override: false }, trusted: false },
  ])("$why: $trusted", ({ facts, trusted }) => {
    expect(targetTrustRefusal(trust(facts), "/some/dir") === undefined).toBe(trusted);
  });
});
