/**
 * agent-files.ts — the files an agent's memory and preloaded skills are made of, on whatever machine holds them. The
 * rules (`memory.ts`, `skill-loader.ts`) are sync and follow no link; a host whose files are on another machine runs
 * them with `readOn`.
 */
import type { PersonEnv } from "./person-files.js";

export interface AgentFiles {
  /** The person's home. */
  readonly home: string;
  /** Whether there is anything at `path`, a link included. */
  exists(path: string): boolean;
  isSymlink(path: string): boolean;
  /** The text of the file at `path`; undefined when it can't be read. */
  read(path: string): string | undefined;
  /** The names of the folders in `path`, without links. */
  folders(path: string): string[];
  makeFolder(path: string): void;
}

/** Thrown by a view that doesn't have an answer yet; `fetch` gets it. */
class NotRead {
  readonly fetch: () => Promise<void>;
  constructor(fetch: () => Promise<void>) {
    this.fetch = fetch;
  }
}

type MachineEnv = PersonEnv & {
  createDir(path: string, options: { recursive?: boolean }, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
};

/**
 * What `rule` makes of the files on the machine of `env`: it is run again after each answer it lacked. The folders it
 * makes are made once it is done; one that can't be made throws, as it does in the rule on a host's own files.
 */
export async function readOn<T>(env: PersonEnv, home: string, context: unknown, rule: (files: AgentFiles) => T): Promise<T> {
  const answers = new Map<string, unknown>();
  const toMake = new Set<string>();
  const ask = <A>(what: string, path: string, get: () => Promise<A>): A => {
    const key = what + " " + path;
    if (!answers.has(key)) throw new NotRead(async () => void answers.set(key, await get()));
    return answers.get(key) as A;
  };
  const kind = (path: string) =>
    ask("kind", path, async () => {
      const info = await env.fileInfo(path, context);
      return info.ok ? (info.value.kind ?? "file") : undefined;
    });
  const files: AgentFiles = {
    home,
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
    makeFolder: (path) => void toMake.add(path),
  };
  for (;;) {
    try {
      toMake.clear();
      const made = rule(files);
      for (const path of toMake) {
        const done = await (env as MachineEnv).createDir(path, { recursive: true }, context);
        if (!done.ok) throw new Error("Cannot create " + path + ": " + (done.error.message ?? done.error.code));
      }
      return made;
    } catch (error) {
      if (!(error instanceof NotRead)) throw error;
      await error.fetch();
    }
  }
}
