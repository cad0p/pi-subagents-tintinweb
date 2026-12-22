/**
 * host.ts — what the shared rules need from the program they run in.
 *
 * The modules in this folder decide things: which agents exist, what a setting means, whether a folder may be
 * used, what the `Agent` tool says. They import no host. Whatever only the host knows comes in as this one object,
 * passed as the first argument, so a host that lacks a member fails to compile rather than at the first spawn.
 * `src/pi-host.ts` is the pi CLI's.
 *
 * The functions keep no state between calls: a registry, a switch or a list of warnings already shown is the
 * host's to hold, because one pi process serves one project and a daemon serves many at once.
 */

export interface Host {
  /** The folder that holds the user's `agents/` and `subagents.json`. Called on every read, so it may change. */
  agentDir(): string;
  /** Split a markdown file into its YAML frontmatter and its body. Throws on frontmatter that does not parse. */
  parseFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string };
  /** The names of the host's built-in tools: what an agent file that names no tools, or `*`, gets. */
  readonly builtinToolNames: string[];
  /** The model patterns the user enabled, for a session in `cwd`. Undefined when they set no list. */
  enabledModels(cwd: string): string[] | undefined;
  /** Which folders the user trusts. */
  readonly trust: TrustStore;
  /** Report a problem in a file the user wrote. The run goes on. */
  warn(message: string): void;
}

/** The facts behind the folder-trust rule. The order they are asked in is the rule's (`project-trust.ts`). */
export interface TrustStore {
  /** A decision for this whole process that beats every other, such as a command-line flag. Undefined when none was made. */
  override(): boolean | undefined;
  /** The user's saved decision for `dir` or a folder above it, null when there is none. May throw when it cannot be read. */
  decision(dir: string): boolean | null;
  /** Whether `dir` holds files that would run or configure something in an agent started there. */
  needsDecision(dir: string): boolean;
  /** Whether a folder that needs a decision and has none is trusted without asking. */
  trustedByDefault(dir: string): boolean;
  /**
   * How the user trusts a folder in this host, as the end of the refusal's sentence. A host whose rule is
   * per-folder (a slice's home rule, which says why THIS folder is not one) answers a function of the folder.
   */
  readonly howToTrust: string | ((dir: string) => string);
}
