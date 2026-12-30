/**
 * agent-files.ts — the files an agent's memory and preloaded skills are made of, on whatever machine holds them. The
 * rules (`memory.ts`, `skill-loader.ts`) are sync and follow no link; a host whose files are on another machine runs
 * them with `readOn`.
 */
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { PersonEnv } from "./person-files.js";

/** `folder` below `root`. No link is followed between the two; one that `root` itself goes through is the person's. */
export type Place = { readonly root: string; readonly folder: string };

export interface AgentFiles {
  /** The person's home. */
  readonly home: string;
  /** The home of the user who asks for these files, where that isn't the person. */
  readonly userHome?: string;
  /** Where that user's programs keep their settings; left out: `~/.config`. */
  readonly configHome?: string;
  /** Whether there is anything at `path`, a link included. */
  exists(path: string): boolean;
  isSymlink(path: string): boolean;
  /** The text of the file at `path`; undefined when it can't be read, is a link or isn't a plain file. */
  read(path: string): string | undefined;
  /** `read` for a settings file, which may be a link. */
  setting(path: string): string | undefined;
  /** The names of the folders in `path`, without links. */
  folders(path: string): string[];
  /** The names of the plain files in `path`, without links; none when there is no such folder. */
  files(path: string): string[];
  /** The names of the links in `path`; none when there is no such folder. */
  links(path: string): string[];
  /** `read` for many at once: one wait on a machine that is asked for each. */
  readAll(paths: readonly string[]): (string | undefined)[];
  makeFolder(path: string): void;
  /** Copies the text file `name`, a path below both places, with the folders it needs. */
  copy(name: string, from: Place, to: Place): void;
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

type Done = Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
type MachineEnv = PersonEnv & {
  createDir(path: string, options: { recursive?: boolean }, context: unknown): Done;
  writeFile(path: string, text: string, context: unknown): Done;
  renameFile(from: string, to: string, context: unknown): Done;
};

/**
 * What `rule` makes of the files on the machine of `env`: it is run again after each answer it lacked. The folders it
 * makes and the files it copies are made once it is done. Then, after a copy or a failure, it is run again: it sees what
 * is there now, and what can't be made throws where it asks for it, as it does on a host's own files.
 * `closedIsAbsent`: what the machine's user may not open counts as not there, as for `existsSync`. Only for a rule that
 * looks for something in many places; never for one that decides what is allowed.
 */
export async function readOn<T>(
  env: PersonEnv,
  home: string,
  context: unknown,
  rule: (files: MachineFiles) => T,
  { closedIsAbsent = false, userHome }: { closedIsAbsent?: boolean; userHome?: string } = {},
): Promise<T> {
  const answers = new Map<string, unknown>();
  const toMake = new Set<string>();
  const toWrite = new Map<string, string>();
  const failed = new Map<string, Error>();
  const possible = (path: string) => {
    const error = failed.get(path);
    if (error !== undefined) throw error;
  };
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
    ...(userHome === undefined ? {} : { userHome }),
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
    setting: (path) => files.read(path),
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
    makeFolder: (path) => {
      possible(path);
      toMake.add(path);
    },
    copy: (name, from, to) => {
      const target = join(to.root, to.folder, name);
      possible(target);
      const text = files.read(join(from.root, from.folder, name));
      if (text === undefined) throw new Error("Cannot read " + name);
      toWrite.set(target, text);
    },
  };
  /** Null when it is done, or why it isn't. */
  const make = async (what: string, ...steps: (() => Done)[]): Promise<Error | null> => {
    for (const step of steps) {
      const done = await step();
      if (!done.ok) return new Error("Cannot " + what + ": " + (done.error.message ?? done.error.code));
    }
    return null;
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
      const machine = env as MachineEnv;
      const folder = (path: string) => () => machine.createDir(path, { recursive: true }, context);
      let error: Error | null = null;
      for (const path of toMake) {
        error = await make("create " + path, folder(path));
        if (error !== null) failed.set(path, error);
      }
      for (const [path, text] of toWrite) {
        // Whole or not at all.
        const partial = join(dirname(path), "." + randomUUID() + ".tmp");
        const why = await make(
          "write " + path,
          folder(dirname(path)),
          () => machine.writeFile(partial, text, context),
          () => machine.renameFile(partial, path, context),
        );
        // Never twice: a copy that can't be seen afterwards would be made for ever.
        failed.set(path, why ?? new Error("Cannot find " + path + ", which was written just now"));
      }
      if (error === null && toWrite.size === 0) return made as T;
      answers.clear();
    }
  }
}
