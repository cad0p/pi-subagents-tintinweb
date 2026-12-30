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
 *
 * `use` also gets the modes of the folders. With such `modes` a folder that is missing is made: the innermost ones get
 * theirs, so a copy is no more open than what it is made from.
 */
function inFolder<T>({ root, folder }: Place, name: string, modes: readonly number[] | undefined, use: (dir: string, modes: readonly number[]) => T): T {
  const parts = join(folder, dirname(name)).split("/");
  const pinned = process.platform === "linux";
  const open = (path: string, links = 0) => (pinned ? openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | links) : undefined);
  const seen: number[] = [];
  let at = root;
  let fd = open(root);
  try {
    for (const [index, part] of parts.entries()) {
      const next = join(fd === undefined ? at : `/proc/self/fd/${fd}`, part);
      if (modes !== undefined)
        try {
          mkdirSync(next, { mode: modes.at(index - parts.length) ?? 0o777 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      const opened = open(next, constants.O_NOFOLLOW);
      seen.push((opened === undefined ? statSync(next) : fstatSync(opened)).mode & 0o777);
      if (fd !== undefined) closeSync(fd);
      fd = opened;
      at = next;
    }
    return use(fd === undefined ? at : `/proc/self/fd/${fd}`, seen);
  } finally {
    if (fd !== undefined) closeSync(fd);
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
    const { mode, bytes, modes } = inFolder(from, name, undefined, (dir, modes) => {
      const fd = openSync(join(dir, basename(name)), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const file = fstatSync(fd);
        if (!file.isFile()) throw new Error(`Not a file: ${name}`);
        // Whom a folder on the way keeps out, the copy keeps out by itself: its folder may be there already, and open.
        const closed = modes.reduce((bits, folder) => bits | (folder & 0o010 ? 0 : 0o070) | (folder & 0o001 ? 0 : 0o007), 0);
        return { mode: file.mode & 0o777 & ~closed, bytes: readFileSync(fd), modes };
      } finally {
        closeSync(fd);
      }
    });
    inFolder(to, name, modes, (dir) => {
      // Whole or not at all.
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
