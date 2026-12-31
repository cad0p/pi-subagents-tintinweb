/**
 * agent-files.ts — the files an agent's preloaded skills are made of, on whatever machine holds them. The rule
 * (`skill-loader.ts`) is sync and follows no link; a host whose files are on another machine runs it with `readOn`.
 */
import type { PersonEnv } from "./person-files.js";

export interface AgentFiles {
  /** The person's home. */
  readonly home: string;
  /** Whether there is anything at `path`, a link included. */
  exists(path: string): boolean;
  isSymlink(path: string): boolean;
  /** The text of the file at `path`; undefined when it can't be read, is a link or isn't a plain file. */
  read(path: string): string | undefined;
  /** The names of the folders in `path`, without links. */
  folders(path: string): string[];
}

/**
 * Returns true if a name contains characters not allowed in agent/skill names.
 * Uses a whitelist: only alphanumeric, hyphens, underscores, and dots (no leading dot).
 */
export function isUnsafeName(name: string): boolean {
  if (!name || name.length > 128) return true;
  return !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

/**
 * Safely read a file, rejecting symlinks.
 * Returns undefined if the file doesn't exist, is a symlink, or can't be read.
 */
export function safeReadFile(files: AgentFiles, filePath: string): string | undefined {
  if (!files.exists(filePath)) return undefined;
  if (files.isSymlink(filePath)) return undefined;
  return files.read(filePath);
}

/** What `readOn` answers besides: `path` with its links followed; undefined when it leads nowhere. */
export interface MachineFiles extends AgentFiles {
  real(path: string): string | undefined;
  isDirectory(path: string): boolean;
}

/** Thrown by a view that doesn't have an answer yet; `fetch` gets it. */
class NotRead {
  readonly fetch: () => Promise<void>;
  constructor(fetch: () => Promise<void>) {
    this.fetch = fetch;
  }
}

/** Only the machine's own "it isn't there" means so. Any other error is no answer, and no rule may take it for one. */
function absent(path: string, error: { code: string; message?: string }, closedToo: boolean): undefined {
  if (error.code === "not_found" || error.code === "not_directory" || (closedToo && error.code === "permission_denied")) return undefined;
  throw new Error("the machine didn't answer for " + path + ": " + (error.message ?? error.code));
}

/**
 * What `rule` makes of the files on the machine of `env`: it is run again after each answer it lacked.
 * `closedIsAbsent`: what the machine's user may not open counts as not there, as for `existsSync`. Only for a rule that
 * looks for something in many places; never for one that decides what is allowed.
 */
export async function readOn<T>(
  env: PersonEnv,
  home: string,
  context: unknown,
  rule: (files: MachineFiles) => T,
  { closedIsAbsent = false }: { closedIsAbsent?: boolean } = {},
): Promise<T> {
  const answers = new Map<string, unknown>();
  // Kept here too: a rule may catch what it is thrown and go on without the answer.
  let missing: NotRead | undefined;
  const ask = <A>(what: string, path: string, get: () => Promise<A>): A => {
    const key = what + " " + path;
    if (!answers.has(key)) {
      missing ??= new NotRead(async () => void answers.set(key, await get()));
      throw missing;
    }
    return answers.get(key) as A;
  };
  const kind = (path: string) =>
    ask("kind", path, async () => {
      const info = await env.fileInfo(path, context);
      return info.ok ? (info.value.kind ?? "file") : absent(path, info.error, closedIsAbsent);
    });
  const real = (path: string) =>
    ask("real", path, async () => {
      const at = await env.canonicalPath(path, context);
      return at.ok ? at.value : absent(path, at.error, closedIsAbsent);
    });
  const files: MachineFiles = {
    home,
    real,
    isDirectory: (path) => {
      const at = real(path);
      return at !== undefined && kind(at) === "directory";
    },
    exists: (path) => kind(path) !== undefined,
    isSymlink: (path) => kind(path) === "symlink",
    read: (path) =>
      ask("text", path, async () => {
        const text = await env.readTextFile(path, context);
        return text.ok ? text.value : undefined;
      }),
    folders: (path) =>
      ask("folders", path, async () => {
        const listed = await env.listDir(path, context);
        const entries = listed.ok ? (listed.value as { name: string; kind?: string }[]) : [];
        return entries.filter((entry) => entry.kind === "directory").map(({ name }) => name);
      }),
  };
  for (;;) {
    missing = undefined;
    let made: T | undefined;
    let thrown: { error: unknown } | undefined;
    try {
      made = rule(files);
    } catch (error) {
      thrown = { error };
    }
    if (missing !== undefined) await (missing as NotRead).fetch();
    else if (thrown !== undefined) throw thrown.error;
    else return made as T;
  }
}
