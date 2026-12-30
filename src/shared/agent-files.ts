/**
 * agent-files.ts — the files an agent's memory and preloaded skills are made of, on whatever machine holds them. The
 * rules (`memory.ts`, `skill-loader.ts`) are sync and follow no link; a host whose files are on another machine runs
 * them with `readOn`.
 */
import { dirname } from "node:path";
import type { PersonEnv } from "./person-files.js";

export interface AgentFiles {
  /** The person's home. */
  readonly home: string;
  /** Where the person's programs keep their settings; left out: `~/.config`. */
  readonly configHome?: string;
  /** Whether there is anything at `path`, a link included. */
  exists(path: string): boolean;
  isSymlink(path: string): boolean;
  /** The text of the file at `path`; undefined when it can't be read, is a link or isn't a plain file. */
  read(path: string): string | undefined;
  /** The names of the folders in `path`, without links. */
  folders(path: string): string[];
  /** The names of the plain files in `path`, without links; none when there is no such folder. */
  files(path: string): string[];
  /** The names of the links in `path`; none when there is no such folder. */
  links(path: string): string[];
  /** `read` for many at once: one wait on a machine that is asked for each. */
  readAll(paths: readonly string[]): (string | undefined)[];
  makeFolder(path: string): void;
  /** Writes a file, with the folders above it. */
  write(path: string, text: string): void;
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

type MachineEnv = PersonEnv & {
  createDir(path: string, options: { recursive?: boolean }, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
  writeFile(path: string, text: string, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
};

/**
 * What `rule` makes of the files on the machine of `env`: it is run again after each answer it lacked. The folders and
 * files it makes are made once it is done; one that can't be made throws, as it does in the rule on a host's own files.
 * After it wrote a file it is run once more, so its answer is made of what is there now.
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
  const toMake = new Set<string>();
  const toWrite = new Map<string, string>();
  let wrote = false;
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
    files: (path) =>
      ask("files", path, async () => {
        const listed = await env.listDir(path, context);
        // A folder that can't be listed is not an empty one.
        if (!listed.ok) return absent(path, listed.error, closedIsAbsent) ?? [];
        return (listed.value as { name: string; kind?: string }[]).filter((entry) => entry.kind === "file").map(({ name }) => name);
      }),
    links: (path) =>
      ask("links", path, async () => {
        const listed = await env.listDir(path, context);
        if (!listed.ok) return absent(path, listed.error, closedIsAbsent) ?? [];
        return (listed.value as { name: string; kind?: string }[]).filter((entry) => entry.kind === "symlink").map(({ name }) => name);
      }),
    readAll: (paths) =>
      ask("texts", paths.join("\0"), () =>
        Promise.all(
          paths.map(async (path) => {
            const text = await env.readTextFile(path, context);
            return text.ok ? text.value : undefined;
          }),
        ),
      ),
    makeFolder: (path) => void toMake.add(path),
    write: (path, text) => void toWrite.set(path, text),
  };
  for (;;) {
    missing = undefined;
    toMake.clear();
    toWrite.clear();
    let made: T | undefined;
    let thrown: { error: unknown } | undefined;
    try {
      made = rule(files);
    } catch (error) {
      thrown = { error };
    }
    if (missing !== undefined) await (missing as NotRead).fetch();
    else if (thrown !== undefined) throw thrown.error;
    else {
      if (!wrote) for (const path of toWrite.keys()) toMake.add(dirname(path));
      for (const path of toMake) {
        const done = await (env as MachineEnv).createDir(path, { recursive: true }, context);
        if (!done.ok) throw new Error("Cannot create " + path + ": " + (done.error.message ?? done.error.code));
      }
      if (wrote || toWrite.size === 0) return made as T;
      for (const [path, text] of toWrite) {
        const done = await (env as MachineEnv).writeFile(path, text, context);
        if (!done.ok) throw new Error("Cannot write " + path + ": " + (done.error.message ?? done.error.code));
      }
      wrote = true;
      answers.clear();
    }
  }
}
