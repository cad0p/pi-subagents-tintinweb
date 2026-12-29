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

/**
 * The person's own files as the host sees them: `agents/`, `subagents.json`, the project's `.pi`, a `cwd`.
 *
 * SYNC ON PURPOSE, and a VIEW rather than a handle. The rules below are synchronous and run inside a tool call
 * (`loadCustomAgents`, `loadSettings`), while the files they read may live on another machine whose reads are async
 * (`ExecutionEnv`). A host whose files are remote reads the few paths it needs BEFORE the rules run and hands them in
 * as this view; a host whose files are this process's own passes `nodeFiles` (`shared/node-files.ts`) and pays
 * nothing. What the rules must never do is guess: an absent file is `null`, and a file that could not be read is a
 * sentence the tool answers, not an empty list (see `HostFiles.failure`).
 */
export interface HostFiles {
  /** The text of `path`, or `null` when there is no such file. */
  read(path: string): string | null;
  /** The names of the entries in `path` that are files, or `[]` when there is no such folder. */
  list(path: string): string[];
  /** Is there anything at `path`? */
  exists(path: string): boolean;
  /** Is there a folder at `path`? */
  isDirectory(path: string): boolean;
  /** `path` resolved through links, or `path` itself when it cannot be resolved. */
  real(path: string): string;
  /**
   * Why the person's files could not be read, as one sentence for the model, or `undefined` when they were read.
   *
   * A host that CANNOT read them must not answer `[]`: a run with the person's own agent types missing, and nothing
   * said, is a person's file ignored in silence. The `Agent` tool answers this sentence and starts nothing.
   */
  failure?(): string | undefined;
}

export interface Host {
  /** The folder that holds the user's `agents/` and `subagents.json`. Called on every read, so it may change. */
  agentDir(): string;
  /** The person's own files, as this host can read them (a view; `HostFiles` says why it is sync). */
  readonly files: HostFiles;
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
  /** Whether `text` is the global agent file `name` exactly as this host came with it. Left out: every file is the user's. */
  shipped?(name: string, text: string): boolean;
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
  /** The whole refusal, on a host where the folder brings other things than the CLI's sentence names. */
  readonly refusal?: (dir: string) => string;
}
