/**
 * own-files.ts — this process's own files, in the shape the tools' rules read (`AgentFiles`).
 *
 * Its own module on purpose (2026-12-25): the agent runner and the memory helpers both take it, and the runner's tests
 * stand a fake `src/memory.js` in front of the memory helpers — a value imported from that module would be theirs, and
 * absent, not this. Here it is the real filesystem in every host that runs the CLI.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentFiles, Place } from "./shared/agent-files.js";

/**
 * Runs `use` in the folder of `name` below `place`. Agents of another user may write there too, and trade a folder on
 * the way for a link after it was looked at. So on Linux each folder is opened from the one above it, without following a
 * link, and `use` gets a path that stays the opened folder's.
 */
function inFolder<T>({ root, folder }: Place, name: string, make: boolean, use: (dir: string) => T): T {
  const below = join(folder, dirname(name));
  if (process.platform !== "linux") {
    if (make) mkdirSync(join(root, below), { recursive: true });
    return use(join(root, below));
  }
  let fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of below.split("/")) {
      const next = `/proc/self/fd/${fd}/${part}`;
      if (make)
        try {
          mkdirSync(next);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      const opened = openSync(next, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd);
      fd = opened;
    }
    return use(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

export const ownFiles: AgentFiles = {
  get home() {
    return homedir();
  },
  get configHome() {
    return process.env.XDG_CONFIG_HOME || undefined;
  },
  exists: existsSync,
  isSymlink(path) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  },
  read(path) {
    // Judged on what was opened: another program may trade the file for a link, and a pipe would wait for ever.
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      return fstatSync(fd).isFile() ? readFileSync(fd, "utf-8") : undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  },
  setting(path) {
    try {
      return statSync(path).isFile() ? readFileSync(path, "utf-8") : undefined;
    } catch {
      return undefined;
    }
  },
  folders(path) {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
  files(path) {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch (error) {
      // A folder that can't be listed is not an empty one.
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
      throw error;
    }
  },
  links(path) {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isSymbolicLink())
        .map((entry) => entry.name);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
      throw error;
    }
  },
  readAll: (paths) => paths.map((path) => ownFiles.read(path)),
  makeFolder: (path) => void mkdirSync(path, { recursive: true }),
  copy(name, from, to) {
    const { mode, bytes } = inFolder(from, name, false, (dir) => {
      const fd = openSync(join(dir, basename(name)), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const file = fstatSync(fd);
        if (!file.isFile()) throw new Error(`Not a file: ${name}`);
        return { mode: file.mode & 0o777, bytes: readFileSync(fd) };
      } finally {
        closeSync(fd);
      }
    });
    inFolder(to, name, true, (dir) => {
      // Whole or not at all, and no more open than the file it is made from.
      const partial = join(dir, "." + randomUUID() + ".tmp");
      try {
        writeFileSync(partial, bytes, { flag: "wx", mode });
        renameSync(partial, join(dir, basename(name)));
      } catch (error) {
        rmSync(partial, { force: true });
        throw error;
      }
    });
  },
};
