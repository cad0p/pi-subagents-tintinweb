/**
 * agent-file-trust.ts — the shared rule for a project's agent files (`shared/agent-file-trust.ts`) in the pi CLI, on
 * pi's own list of trusted folders. There is no second list.
 *
 * The `Agent` tool of the main session asks the person (`askForAgentFile`). Everywhere else nobody can be asked: an
 * agent's own calls, print mode, a schedule, another extension. There the agent is refused, in words that say why.
 */
import { dirname } from "node:path";
import { type ExtensionContext, getAgentDir, ProjectTrustStore, type ProjectTrustUpdate, SettingsManager } from "@earendil-works/pi-coding-agent";
import { parentExtensionFlags } from "./parent-cli.js";
import { piHost } from "./pi-host.js";
import { type AgentFileCase, type AgentFileQuestion, agentFileQuestion, agentFileRefusalText, agentFileWhy, agentTypeText, folderText, agentFileRefusal as sharedRefusal } from "./shared/agent-file-trust.js";
import { realOrSelf } from "./shared/spawn-cwd.js";
import type { AgentConfig } from "./types.js";

/** The steering extension, by the name of its package. */
export const STEERING = "pi-steering";

/** What outlives a `/reload`, which loads this module anew. */
type Kept = {
  /** Folders trusted for this pi process alone. */
  yes: Set<string>;
  /** A worktree copy, and the folder it was made from. */
  copies: Map<string, string>;
};
const KEPT = Symbol.for("pi-subagents:agent-file-trust");
const kept = (): Kept => {
  const all = globalThis as { [KEPT]?: Kept };
  all[KEPT] ??= { yes: new Set(), copies: new Map() };
  return all[KEPT];
};

/**
 * pi started here and the person trusted this folder for the session. `needsDecision` tells such a yes from a folder pi
 * had nothing to ask about. Only at pi's start: what a folder brings later was not there when the person was asked.
 */
export function noteStartTrust(ctx: ExtensionContext): void {
  try {
    if (ctx.isProjectTrusted() && piHost.trust.needsDecision(ctx.cwd)) kept().yes.add(realOrSelf(ctx.cwd));
  } catch {
    // No yes is noted: the person is asked.
  }
}

/** An isolated agent works in `copy`, made from `from`: its files are that project's. */
export function noteCopy(copy: string, from: string): void {
  kept().copies.set(realOrSelf(copy), from);
}

const caseOf = (type: string, config: AgentConfig | undefined, steering: readonly (readonly string[])[]): AgentFileCase => ({
  type,
  config,
  steering: [[STEERING], ...steering],
  loadsPaths: true,
  copies: kept().copies,
  sessionYes: (folder) => kept().yes.has(realOrSelf(folder)),
});

/** The person's no, for this folder or one above it. */
const saidNo = (folder: string): boolean =>
  parentExtensionFlags.projectTrustOverride === false || new ProjectTrustStore(getAgentDir()).get(folder) === false;

/** What pi does with a folder nobody decided about. */
const byDefault = (folder: string) => SettingsManager.create(folder, getAgentDir(), { projectTrusted: false }).getDefaultProjectTrust();

/** Whether pi would ask about this folder at all. */
const mayAsk = (folder: string): boolean => !saidNo(folder) && byDefault(folder) === "ask";

/** The end of a refusal: who can say yes, and where. */
function howToAllow(folder: string, asked: boolean): string {
  if (asked) return "The user was asked just now and didn't say yes. Call it again only when they ask for that: the question comes back then.";
  if (saidNo(folder)) return "The user said no to it, or to a folder above it. Don't ask again; only they change that, with /trust in a pi session in that folder.";
  if (byDefault(folder) === "never") return 'pi asks about no folder here: its setting defaultProjectTrust is "never". The user allows this one with /trust in a pi session in that folder.';
  return "Nobody can be asked from here. The user allows it with /trust in a pi session in that folder, or by calling this agent from an interactive pi session, which asks.";
}

/**
 * Why this agent may not run, or undefined when it may. `steering`: the names each installed copy of the steering
 * extension answers to, where they are known.
 */
export function agentFileRefusal(type: string, config: AgentConfig | undefined, steering: readonly (readonly string[])[] = []): string | undefined {
  return sharedRefusal(piHost, caseOf(type, config, steering), (folder) => howToAllow(folder, false));
}

/** One open question per folder: agents started side by side wait for the same answer. */
const open = new Map<string, Promise<void>>();

/** pi's own choices for a folder (`getProjectTrustOptions`, which it doesn't export), with what each one saves. */
function choices(folder: string): { label: string; trusted: boolean; updates: ProjectTrustUpdate[] }[] {
  const path = realOrSelf(folder);
  const parent = dirname(path);
  return [
    { label: "Trust", trusted: true, updates: [{ path, decision: true }] },
    ...(parent === path
      ? []
      : [{ label: `Trust parent folder (${folderText(parent)})`, trusted: true, updates: [{ path: parent, decision: true }, { path, decision: null }] }]),
    { label: "Trust (this session only)", trusted: true, updates: [] },
    { label: "Do not trust", trusted: false, updates: [{ path, decision: false }] },
  ];
}

async function ask(ctx: ExtensionContext, { type, file, folder, why }: AgentFileQuestion, signal: AbortSignal | undefined): Promise<void> {
  const options = choices(folder);
  const title =
    `Trust project folder?\n${folderText(folder)}\n\nThe agent "${agentTypeText(type)}" comes from a file of this project${agentFileWhy(why)}:\n${folderText(file)}\n\n` +
    "It runs only in a folder you trust. Your yes covers every agent file there, also ones that come later. Trusting it also allows pi to load .pi settings and resources there, install missing project packages, and execute project extensions.";
  const label = await ctx.ui.select(title, options.map((one) => one.label), { blockedKind: "permission", signal });
  const chosen = options.find((one) => one.label === label);
  if (chosen === undefined) return;
  if (chosen.updates.length > 0) new ProjectTrustStore(getAgentDir()).setMany(chosen.updates);
  else if (chosen.trusted) kept().yes.add(realOrSelf(folder));
}

/** `agentFileRefusal`, after asking the person where there is one and pi would ask them. */
export async function askForAgentFile(
  ctx: ExtensionContext,
  type: string,
  config: AgentConfig | undefined,
  steering: readonly (readonly string[])[],
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const one = caseOf(type, config, steering);
  let failure: string | undefined;
  try {
    const question = agentFileQuestion(piHost, one);
    if (question === undefined) return undefined;
    if (!ctx.hasUI || !mayAsk(question.folder)) return agentFileRefusalText(question, howToAllow(question.folder, false));
    const key = realOrSelf(question.folder);
    let asking = open.get(key);
    if (asking === undefined) {
      asking = ask(ctx, question, signal).finally(() => open.delete(key));
      open.set(key, asking);
    }
    await asking;
  } catch (err) {
    failure = `The user's answer could not be taken: ${err instanceof Error ? err.message : String(err)}.`;
  }
  return sharedRefusal(piHost, one, (folder) => failure ?? howToAllow(folder, true));
}
