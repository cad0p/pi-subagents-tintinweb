/** memory.ts — an agent's memory (`shared/memory.ts`) on this process's own files, which its skills are read with too. */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { AgentFiles } from "./shared/agent-files.js";
import * as shared from "./shared/memory.js";
import type { MemoryScope } from "./types.js";

export { isUnsafeName } from "./shared/memory.js";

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
  makeFolder: (path) => void mkdirSync(path, { recursive: true }),
};

export const isSymlink = ownFiles.isSymlink;
export const safeReadFile = (path: string) => shared.safeReadFile(ownFiles, path);
export const resolveMemoryDir = (name: string, scope: MemoryScope, cwd: string) => shared.resolveMemoryDir(ownFiles, name, scope, cwd);
export const ensureMemoryDir = (memoryDir: string) => shared.ensureMemoryDir(ownFiles, memoryDir);
export const readMemoryIndex = (memoryDir: string) => shared.readMemoryIndex(ownFiles, memoryDir);
export const buildMemoryBlock = (name: string, scope: MemoryScope, cwd: string) => shared.buildMemoryBlock(ownFiles, name, scope, cwd);
export const buildReadOnlyMemoryBlock = (name: string, scope: MemoryScope, cwd: string) => shared.buildReadOnlyMemoryBlock(ownFiles, name, scope, cwd);
