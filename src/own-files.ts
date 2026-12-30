/**
 * own-files.ts — this process's own files, in the shape the tools' rules read (`AgentFiles`).
 *
 * Its own module on purpose (2026-12-25): the agent runner and the memory helpers both take it, and the runner's tests
 * stand a fake `src/memory.js` in front of the memory helpers — a value imported from that module would be theirs, and
 * absent, not this. Here it is the real filesystem in every host that runs the CLI.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { AgentFiles } from "./shared/agent-files.js";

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
  write(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    // Whole or not at all, and never through a link someone puts at `path`.
    const partial = path + "." + randomUUID().slice(0, 8) + ".tmp";
    writeFileSync(partial, text, { flag: "wx" });
    renameSync(partial, path);
  },
};
