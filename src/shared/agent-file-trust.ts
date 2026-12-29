/**
 * agent-file-trust.ts — which agent files are the person's to allow before an agent runs with them, and whether the
 * folder a project's file lies in has their yes. One rule for the pi CLI and for Pi Roam.
 *
 * A repository somebody else wrote can bring `.pi/agents` or `.agents/agents`. A file there that takes the place of
 * the person's instructions, or leaves their steering rules out, runs only in a folder the person trusts. pi's own
 * check for what a folder needs a yes for doesn't name agent files, so here a folder without any decision has no yes,
 * also when it brings nothing else.
 */
import { dirname, join } from "node:path";
import { FORK_TYPE } from "./default-agents.js";
import { extensionScope } from "./extension-scope.js";
import type { TrustHost } from "./project-trust.js";
import type { AgentConfig } from "./types.js";

/** What a file does to the person's rules: it replaces the whole prompt, or it runs without their steering rules. */
export type OwnReason = "prompt" | "steering";

/**
 * Why a file is the person's to allow. The file's own word decides, never what is installed. `steering` are the names
 * the steering extension answers to on this host: one list per copy of it.
 *
 * A fork is its caller: nothing of a file is added to it, so it asks nothing of its own.
 */
export function ownReasons(config: AgentConfig, steering: readonly (readonly string[])[]): OwnReason[] {
  if (config.name === FORK_TYPE) return [];
  const scope = extensionScope(config, "/");
  return [
    ...(config.promptMode === "replace" ? (["prompt"] as const) : []),
    ...(steering.every((names) => scope.keeps(names)) ? [] : (["steering"] as const)),
  ];
}

/** `<folder>` of a project's agent file: `<folder>/.pi/agents/x.md` or `<folder>/.agents/agents/x.md`. */
export const projectOfAgentFile = (file: string): string | undefined =>
  /^(.*)[\\/]\.(?:pi|agents)[\\/]agents[\\/][^\\/]+$/s.exec(file)?.[1];

/** A project's agent file that needs the folder's yes. */
export type AgentFileQuestion = {
  readonly type: string;
  readonly file: string;
  /** The folder the yes is for. */
  readonly folder: string;
  readonly why: readonly (OwnReason | "code")[];
};

/** What this rule reads of an agent's config, and where the host stands on it. */
export type AgentFileCase = {
  readonly type: string;
  readonly config: AgentConfig | undefined;
  readonly steering: readonly (readonly string[])[];
  /** Whether this host loads the extension files `extensions:` names by path: code of the folder, then. */
  readonly loadsPaths?: boolean;
  /** Each isolated agent's worktree copy, and the folder it was made from: a file in a copy is that project's. */
  readonly copies?: Iterable<readonly [copy: string, from: string]>;
  /** Whether the person said yes to the folder for this session alone. */
  readonly sessionYes?: (folder: string) => boolean;
};

type FileHost = TrustHost & { agentDir(): string };

/** The project a folder stands for: a copy is the checkout its `from` lies in, also through a copy of a copy. */
function projectFolder({ files }: TrustHost, folder: string, copies: AgentFileCase["copies"]): string {
  const all = [...(copies ?? [])].map(([copy, from]) => [files.real(copy), from] as const);
  let at = folder;
  for (let hops = 0; hops <= all.length; hops++) {
    const real = files.real(at);
    const made = all.find(([copy]) => real === copy);
    if (made === undefined) return at;
    // A worktree is always the whole checkout, wherever in it the agent was started.
    let root = made[1];
    while (!files.exists(join(root, ".git")) && dirname(root) !== root) root = dirname(root);
    at = files.exists(join(root, ".git")) ? root : made[1];
  }
  return at;
}

/** The folder whose yes this project's agent file still needs, or undefined when it has it. */
export function folderWithoutYes(host: FileHost, file: string, one: Pick<AgentFileCase, "copies" | "sessionYes">): string | undefined {
  const at = projectOfAgentFile(file);
  if (at === undefined) return file;
  const folder = projectFolder(host, at, one.copies);
  // The person's own home, opened as a project.
  if (host.files.real(join(folder, ".pi", "agent")) === host.files.real(host.agentDir())) return undefined;
  const { trust } = host;
  // No decision at all is no yes, whatever the folder brings.
  const yes = trust.override() ?? trust.decision(folder) ?? (one.sessionYes?.(folder) === true || trust.trustedByDefault(folder));
  return yes ? undefined : folder;
}

/** The folder's yes this agent still needs, or undefined when it may run. Throws what the trust store throws. */
export function agentFileQuestion(host: FileHost, one: AgentFileCase): AgentFileQuestion | undefined {
  const { type, config } = one;
  if (config?.source !== "project" || config.sourcePath === undefined) return undefined;
  const why: AgentFileQuestion["why"] = [
    ...ownReasons(config, one.steering),
    ...(one.loadsPaths === true && extensionScope(config, "/").paths.length > 0 ? (["code"] as const) : []),
  ];
  if (why.length === 0) return undefined;
  const folder = folderWithoutYes(host, config.sourcePath, one);
  return folder === undefined ? undefined : { type, file: config.sourcePath, folder, why };
}

const WHY_WORDS: Readonly<Record<AgentFileQuestion["why"][number], string>> = {
  prompt: "replaces the instructions agents work by",
  steering: "leaves the user's steering rules out",
  code: "loads extension files of its own",
};

/** What the file does, in words: "replaces ... and leaves ... out". */
export const agentFileWhy = (why: AgentFileQuestion["why"]): string => why.map((one) => WHY_WORDS[one]).join(" and ");

/** The refusal of an agent whose folder has no yes. `how` is the host's: who can say it, and where. */
export const agentFileRefusalText = ({ type, file, folder, why }: AgentFileQuestion, how: string): string =>
  `Agent type "${type}" comes from a file of this project (${file}) that ${agentFileWhy(why)}. It runs only in a folder the user ` +
  `trusts, and "${folder}" isn't one, so no agent was started. ${how} Without that, use another type or do the work yourself.`;

/** `agentFileQuestion` as a refusal, for a place that can't ask. A list that can't be read is a refusal too. */
export function agentFileRefusal(
  host: FileHost,
  one: AgentFileCase,
  how: (folder: string) => string,
): string | undefined {
  try {
    const question = agentFileQuestion(host, one);
    return question === undefined ? undefined : agentFileRefusalText(question, how(question.folder));
  } catch (err) {
    return `Agent type "${one.type}" comes from a file of this project (${one.config?.sourcePath}), and whether the user trusts its folder cannot be checked: ${err instanceof Error ? err.message : String(err)}`;
  }
}
