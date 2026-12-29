/**
 * project-trust.test.ts — the `cwd` trust gate (#360): `targetTrustRefusal` mirrors pi's
 * `resolveProjectTrusted` (dist/core/project-trust.js), which pi does not export, so one case per branch of that
 * function. The pieces it reads are pointed at temp dirs per test: the agent dir (the trust store and the global
 * settings file) and the target itself.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The CLI override (--approve / --no-approve) is read at call time off the flags pi loaded once.
const parentFlags = vi.hoisted(() => ({ projectTrustOverride: undefined as boolean | undefined }));
vi.mock("../src/parent-cli.js", () => ({ parentExtensionFlags: parentFlags }));

import { targetTrustRefusal } from "../src/project-trust.js";

/** The one refusal; its ways out are the only place the user learns how to trust a directory. */
const refusal = (target: string) =>
  `cwd "${target}" is not a trusted project, so no agent can run there. Either start the agent without cwd and tell it in the prompt to work in that directory, ` +
  "or review the directory's .pi and .agents files (extensions, MCP servers, settings, skills) and ask the user whether to trust it: " +
  "/trust in a pi session there, or /trust here for a parent folder that contains it.";

describe("targetTrustRefusal (#360)", () => {
  let scratch: string;
  let agentDir: string;
  let target: string;
  /** The agent dir the suite was running with, restored so the rest of the file's environment is untouched. */
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "pi-trust-"));
    agentDir = join(scratch, "agent");
    mkdirSync(agentDir);
    target = join(scratch, "target");
    mkdirSync(target);
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    parentFlags.projectTrustOverride = undefined;
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    parentFlags.projectTrustOverride = undefined;
    rmSync(scratch, { recursive: true, force: true });
  });

  /** The trust store pi would read here, for a saved decision. */
  const store = () => new ProjectTrustStore(agentDir);
  /** A trust-requiring resource under `.pi`: what makes a target need a decision at all. */
  const withResources = () => {
    mkdirSync(join(target, ".pi"), { recursive: true });
    writeFileSync(join(target, ".pi", "settings.json"), "{}\n");
  };
  /** The global settings file; `defaultProjectTrust` is the only global pi setting this gate reads. */
  const setDefaultTrust = (value: "always" | "never" | "ask") =>
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: value }));

  // resolveProjectTrusted step 2: with no resources to gate, an unsaved target is trusted.
  it("trusts a target with no trust-requiring resources, unsaved", () => {
    expect(targetTrustRefusal(target)).toBeUndefined();
  });

  // ...but a saved decision still wins over that default.
  it("refuses a resource-free target the store saved false", () => {
    store().set(target, false);
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  it("trusts a target whose own resources the store saved true", () => {
    withResources();
    store().set(target, true);
    expect(targetTrustRefusal(target)).toBeUndefined();
  });

  it("trusts a target whose ancestor the store saved true", () => {
    withResources();
    store().set(scratch, true);
    expect(targetTrustRefusal(target)).toBeUndefined();
  });

  // The nearest entry decides: a false on the target outranks a true on the folder that contains it.
  it("refuses a target the store saved false even under a true ancestor", () => {
    withResources();
    store().set(scratch, true);
    store().set(target, false);
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  it("refuses an unsaved target with resources under the default 'ask'", () => {
    withResources();
    setDefaultTrust("ask");
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  it("refuses an unsaved target with resources under the default 'never'", () => {
    withResources();
    setDefaultTrust("never");
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  it("trusts an unsaved target with resources under the default 'always'", () => {
    withResources();
    setDefaultTrust("always");
    expect(targetTrustRefusal(target)).toBeUndefined();
  });

  // The resource walk covers `.agents/skills` in the target's ancestors, not only `<target>/.pi`.
  it("reads an ancestor's .agents/skills as a trust-requiring resource", () => {
    mkdirSync(join(scratch, ".agents", "skills"), { recursive: true });
    setDefaultTrust("ask");
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  // resolveProjectTrusted step 1: the CLI override answers before the store is read.
  it("trusts an unsaved target with resources under --approve", () => {
    withResources();
    store().set(target, false);
    parentFlags.projectTrustOverride = true;
    expect(targetTrustRefusal(target)).toBeUndefined();
  });

  it("refuses a store-trusted target under --no-approve", () => {
    withResources();
    store().set(target, true);
    parentFlags.projectTrustOverride = false;
    expect(targetTrustRefusal(target)).toBe(refusal(target));
  });

  // A store that cannot be read is a refusal, never a silent pass: the error carries why.
  it("refuses with the store's own error when trust.json is malformed", () => {
    writeFileSync(join(agentDir, "trust.json"), "{ not json\n");
    const text = targetTrustRefusal(target) ?? "";
    expect(text).toContain(`cwd "${target}" cannot be checked for trust: Failed to read trust store ${join(agentDir, "trust.json")}:`);
  });
});
