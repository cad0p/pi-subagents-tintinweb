/** memory.ts — an agent's memory (`shared/memory.ts`) on this process's own files, which its skills are read with too. */
import { ownFiles } from "./own-files.js";
import * as shared from "./shared/memory.js";
import type { MemoryScope } from "./types.js";

// The files themselves live in their own module (own-files.ts): the runner's tests stand a fake in front of THIS one.
export { ownFiles } from "./own-files.js";
export { isUnsafeName } from "./shared/memory.js";

export const isSymlink = ownFiles.isSymlink;
export const safeReadFile = (path: string) => shared.safeReadFile(ownFiles, path);
export const resolveMemoryDir = (name: string, scope: MemoryScope, cwd: string) => shared.resolveMemoryDir(ownFiles, name, scope, cwd);
export const ensureMemoryDir = (memoryDir: string) => shared.ensureMemoryDir(ownFiles, memoryDir);
export const readMemoryIndex = (memoryDir: string) => shared.readMemoryIndex(ownFiles, memoryDir);
export const buildMemoryBlock = (name: string, scope: MemoryScope, cwd: string) => shared.buildMemoryBlock(ownFiles, name, scope, cwd);
export const buildReadOnlyMemoryBlock = (name: string, scope: MemoryScope, cwd: string) => shared.buildReadOnlyMemoryBlock(ownFiles, name, scope, cwd);
