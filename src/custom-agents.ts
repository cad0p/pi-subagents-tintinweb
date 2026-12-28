/**
 * custom-agents.ts — the shared agent-file loader (`shared/custom-agents.ts`) in the pi CLI, with the two
 * things this process remembers between loads: the project's `strictAgentFiles` and the warnings already shown.
 */

import { piHost } from "./pi-host.js";
import { loadCustomAgents as loadSharedCustomAgents } from "./shared/custom-agents.js";
import { DEFAULT_SETTINGS } from "./shared/settings.js";
import type { AgentConfig } from "./types.js";

export { removedKeyEntries, removedKeyMessage } from "./shared/custom-agents.js";

/** The fields of an agent file only the CLI has. */
const ownFields = ({ persist_session: persist }: Record<string, unknown>): Pick<AgentConfig, "persistSession"> => ({
  persistSession: persist != null ? persist === true : undefined,
});

/** The shared loader on pi's agent folder. A problem the previous load already reported is not repeated. */
export function loadCustomAgents(
  cwd: string,
  strict = false,
  opts: { refuseRemovedKeys?: boolean } = {},
): Map<string, AgentConfig> {
  const agents = loadSharedCustomAgents({ ...piHost, warn: warnIfNew }, cwd, strict, { ...opts, ownFields });
  warnedLastLoad = warnedThisLoad;
  warnedThisLoad = new Set();
  return agents;
}

/**
 * This project's effective `strictAgentFiles`, for a load that cannot see the
 * settings file the activation read.
 *
 * The nested registry is that caller: its config root is the branch's own, and
 * under worktree isolation that is the copy, where `.pi/subagents.json` is
 * absent — this repo gitignores it and `/agents` writes it, and `git worktree
 * add` writes committed content only — while the checked-in agent file the
 * setting refuses is right there in the copy. Reading the setting from the copy
 * would load that file and hand the branch back the fully-tooled agent the
 * parent refused. The parent's decision is the only honest source, so the
 * activation records it here; one process serves one project, so the value is
 * process-wide (the same shape as `worktreeIsolation` in worktree.ts).
 */
let strictAgentFilesEnabled = DEFAULT_SETTINGS.strictAgentFiles;

export function setStrictAgentFiles(enabled: boolean): void {
  strictAgentFilesEnabled = enabled;
}

export function isStrictAgentFilesEnabled(): boolean {
  return strictAgentFilesEnabled;
}

let warnedLastLoad = new Set<string>();
let warnedThisLoad = new Set<string>();

/**
 * Agents reload on activation and again on every `Agent` call, so an unchanged
 * problem would re-warn all session — over a painted TUI, since pi does not
 * redirect console output. Compare against the previous load rather than every
 * load ever, so a file that is fixed and then broken again still reports.
 */
function warnIfNew(message: string): void {
  warnedThisLoad.add(message);
  if (warnedLastLoad.has(message)) return;
  piHost.warn(message);
}
