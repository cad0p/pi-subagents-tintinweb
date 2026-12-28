/**
 * own-files.ts — this process's own files, in the shape the tools' rules read (`AgentFiles`).
 *
 * Its own module on purpose (2026-12-25): the agent runner and the memory helpers both take it, and the runner's tests
 * stand a fake `src/memory.js` in front of the memory helpers — a value imported from that module would be theirs, and
 * absent, not this. Here it is the real filesystem in every host that runs the CLI.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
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
    try {
      return readFileSync(path, "utf-8");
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
  readAll: (paths) => paths.map((path) => ownFiles.read(path)),
  makeFolder: (path) => void mkdirSync(path, { recursive: true }),
};
