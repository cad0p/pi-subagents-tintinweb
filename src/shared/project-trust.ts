/**
 * project-trust.ts — whether a spawn `cwd` is a project the user trusts without being asked (#360).
 *
 * A `cwd` child runs as if the host had started in the target, so it loads the target's extensions, settings and
 * MCP servers. It may do that only where the user already said yes. The order below is pi's own
 * `resolveProjectTrusted` (`dist/core/project-trust.js`, not exported) without the two steps that need a live
 * session: the `project_trust` extension event and the prompt. So a folder that would need the prompt is refused.
 * Read fresh on every check: a decision or a revocation applies to the next spawn and the next reopen.
 */

import type { Host, TrustStore } from "./host.js";

/** What this rule needs of a host: the trust facts, and nothing else. */
export type TrustHost = Pick<Host, "trust" | "files">;

/** Whether `target` is trusted without a prompt. Throws what the trust store throws. */
function isTrustedWithoutPrompt(host: TrustHost, target: string): boolean {
  const override = host.trust.override();
  if (override !== undefined) return override;
  if (!host.trust.needsDecision(target)) return host.trust.decision(target) ?? true;
  return host.trust.decision(target) ?? host.trust.trustedByDefault(target);
}

/** The refusal for a `cwd` the user has not trusted, or undefined when they have. */
export function targetTrustRefusal(host: TrustHost, target: string): string | undefined {
  let trusted: boolean;
  try {
    trusted = isTrustedWithoutPrompt(host, target);
  } catch (err) {
    return `cwd "${target}" cannot be checked for trust: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (trusted) return undefined;
  const trust: TrustStore = host.trust;
  if (trust.refusal !== undefined) return trust.refusal(target);
  const howToTrust = typeof trust.howToTrust === "function" ? trust.howToTrust(target) : trust.howToTrust;
  return (
    `cwd "${target}" is not a trusted project, so no agent can run there. Either start the agent without cwd and tell it in the prompt to work in that directory, ` +
    "or review the directory's .pi and .agents files (extensions, MCP servers, settings, skills) and ask the user whether to trust it: " +
    howToTrust
  );
}
