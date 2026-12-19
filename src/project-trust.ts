/**
 * project-trust.ts — whether a spawn `cwd` is a project pi would trust without asking (#360).
 *
 * A `cwd` child runs as if pi had started in the target, so it loads the target's
 * extensions, settings and MCP servers. It may do that only where pi itself would: this
 * mirrors pi's `resolveProjectTrusted` (`dist/core/project-trust.js`), which pi does not
 * export, step for step from the pieces it does export. The two steps that need a live
 * session are skipped: the `project_trust` extension event and the prompt, so an unsaved
 * decision under `defaultProjectTrust: "ask"` refuses. Read fresh on every check: a
 * `/trust` or a revocation applies to the next spawn and the next reopen.
 */

import { getAgentDir, hasTrustRequiringProjectResources, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";
import { parentExtensionFlags } from "./parent-cli.js";

/** Whether pi would trust `target` without a prompt. Throws what the trust store throws. */
function isTrustedWithoutPrompt(target: string): boolean {
  const override = parentExtensionFlags.projectTrustOverride;
  if (override !== undefined) return override;
  const store = new ProjectTrustStore(getAgentDir());
  if (!hasTrustRequiringProjectResources(target)) return store.get(target) ?? true;
  const decision = store.get(target);
  if (decision !== null) return decision;
  // `defaultProjectTrust` is a global setting: an untrusted manager never reads the project's file.
  return SettingsManager.create(target, getAgentDir(), { projectTrusted: false }).getDefaultProjectTrust() === "always";
}

/** The refusal for a `cwd` pi would not trust, or undefined when it would. */
export function targetTrustRefusal(target: string): string | undefined {
  let trusted: boolean;
  try {
    trusted = isTrustedWithoutPrompt(target);
  } catch (err) {
    return `cwd "${target}" cannot be checked for trust: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (trusted) return undefined;
  return (
    `cwd "${target}" is not a trusted project, so no agent can run there. Either start the agent without cwd and tell it in the prompt to work in that directory, ` +
    "or review the directory's .pi and .agents files (extensions, MCP servers, settings, skills) and ask the user whether to trust it: " +
    "/trust in a pi session there, or /trust here for a parent folder that contains it."
  );
}
