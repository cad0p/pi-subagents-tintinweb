/**
 * node-files.ts — the person's own files when they are THIS process's files: the CLI's host, and any host whose Pi runs
 * as the person (bb's daemon, a test).
 *
 * The one place in `src/shared` that touches `node:fs` for reads, so a host whose files live elsewhere (Pi Roam after
 * the server left the agent's user: `src/durable/person-files.ts`) can hand its own view instead and no rule below
 * learns a second way to open a file.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { HostFiles } from "./host.js";

/** The person's files on this process's own filesystem. */
export const nodeFiles: HostFiles = {
  read(path: string): string | null {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return null;
    }
  },
  list(path: string): string[] {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
  exists(path: string): boolean {
    return existsSync(path);
  },
  isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  real(path: string): string {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  },
};
