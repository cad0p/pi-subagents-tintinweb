/**
 * own-files.ts — this process's own files, in the shape the tools' rules read (`AgentFiles`): the real filesystem, in
 * every host that runs the CLI.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { AgentFiles } from "./shared/agent-files.js";

export const ownFiles: AgentFiles = {
  get home() {
    return homedir();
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
};
