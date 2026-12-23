/**
 * pi-host.ts — the pi CLI as a `Host` for the shared rules: pi's agent folder, frontmatter parser, tool names,
 * settings and trust store. The one place that hands pi to `src/shared`.
 */

import type { ThinkingLevel as PiThinkingLevel } from "@earendil-works/pi-ai";
import {
  createCodingTools,
  createReadOnlyTools,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  parseFrontmatter,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { readEnabledModels } from "./enabled-models.js";
import { parentExtensionFlags } from "./parent-cli.js";
import type { Host } from "./shared/host.js";
import { nodeFiles } from "./shared/node-files.js";
import type { ThinkingLevel } from "./shared/types.js";

/** Fails the typecheck when pi's thinking levels and the shared list differ, in either direction. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const THINKING_LEVELS_MATCH: Same<PiThinkingLevel, ThinkingLevel> = true;
void THINKING_LEVELS_MATCH;

/**
 * All known built-in tool names, derived from pi's own tool factories rather
 * than hardcoded so the set tracks pi-mono if it adds/renames a built-in.
 * `createCodingTools` → read/bash/edit/write; `createReadOnlyTools` →
 * read/grep/find/ls; their de-duplicated union is the 7 built-ins
 * (read, bash, edit, write, grep, find, ls). The `cwd` only binds tool
 * operations we never invoke here — we read each tool's `.name` and discard it.
 */
let builtinToolNames: string[] | undefined;

export const piHost: Host = {
  agentDir: () => getAgentDir(),
  files: nodeFiles,
  parseFrontmatter: (text) => parseFrontmatter<Record<string, unknown>>(text),
  get builtinToolNames() {
    builtinToolNames ??= [...new Set([...createCodingTools("."), ...createReadOnlyTools(".")].map((t) => t.name))];
    return builtinToolNames;
  },
  enabledModels: readEnabledModels,
  trust: {
    override: () => parentExtensionFlags.projectTrustOverride,
    decision: (dir) => new ProjectTrustStore(getAgentDir()).get(dir),
    needsDecision: (dir) => hasTrustRequiringProjectResources(dir),
    // `defaultProjectTrust` is a global setting: an untrusted manager never reads the project's file.
    trustedByDefault: (dir) =>
      SettingsManager.create(dir, getAgentDir(), { projectTrusted: false }).getDefaultProjectTrust() === "always",
    howToTrust: "/trust in a pi session there, or /trust here for a parent folder that contains it.",
  },
  warn: (message) => console.warn(`[pi-subagents] ${message}`),
};
