/**
 * memory.ts — Persistent agent memory: per-agent memory directories that persist across sessions.
 *
 * Memory scopes:
 *   - "user"    → ~/.pi/agent-memory/{agent-name}/
 *   - "project" → .pi/agent-memory/{agent-name}/
 *   - "local"   → .pi/agent-memory-local/{agent-name}/
 *
 * `userMemoryDir` in the global `subagents.json` moves the "user" scope to a folder that several machines keep the same.
 * There two agents of one name may write at the same moment and only meet later, in a sync that can't join two versions
 * of one file. So a note there is a file of its own, never changed, and the list MEMORY.md would hold is made from them.
 */

import { dirname, join } from "node:path";
import type { AgentFiles } from "./agent-files.js";
import { getMemoryToolNames, getReadOnlyMemoryToolNames } from "./agent-types.js";
import type { AgentConfig, MemoryScope } from "./types.js";

/** Maximum lines to read from MEMORY.md */
const MAX_MEMORY_LINES = 200;

/**
 * Returns true if a name contains characters not allowed in agent/skill names.
 * Uses a whitelist: only alphanumeric, hyphens, underscores, and dots (no leading dot).
 */
export function isUnsafeName(name: string): boolean {
  if (!name || name.length > 128) return true;
  return !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

/**
 * Safely read a file, rejecting symlinks.
 * Returns undefined if the file doesn't exist, is a symlink, or can't be read.
 */
export function safeReadFile(files: AgentFiles, filePath: string): string | undefined {
  if (!files.exists(filePath)) return undefined;
  if (files.isSymlink(filePath)) return undefined;
  return files.read(filePath);
}

/** The folder `userMemoryDir` names. Throws on text that names none: notes never go somewhere else without a word. */
function sharedMemoryDir(files: Pick<AgentFiles, "home">, userMemoryDir: string): string {
  if (userMemoryDir.startsWith("~/") && userMemoryDir.length > 2) return join(files.home, userMemoryDir.slice(2));
  if (userMemoryDir.startsWith("/")) return join(userMemoryDir);
  throw new Error(`userMemoryDir in subagents.json must start with "~/" or "/", and it is "${userMemoryDir}"`);
}

/**
 * Resolve the memory directory path for a given agent + scope + cwd.
 * Throws if agentName contains path traversal characters.
 */
export function resolveMemoryDir(files: Pick<AgentFiles, "home">, agentName: string, scope: MemoryScope, cwd: string, userMemoryDir?: string): string {
  if (isUnsafeName(agentName)) {
    throw new Error(`Unsafe agent name for memory directory: "${agentName}"`);
  }
  switch (scope) {
    case "user":
      return join(userMemoryDir === undefined ? join(files.home, ".pi", "agent-memory") : sharedMemoryDir(files, userMemoryDir), agentName);
    case "project":
      return join(cwd, ".pi", "agent-memory", agentName);
    case "local":
      return join(cwd, ".pi", "agent-memory-local", agentName);
  }
}

/**
 * Ensure the memory directory exists, creating it if needed.
 * Refuses to create directories if any component in the path is a symlink
 * to prevent symlink-based directory traversal attacks.
 */
export function ensureMemoryDir(files: AgentFiles, memoryDir: string): void {
  // If the directory already exists, verify it's not a symlink
  if (files.exists(memoryDir)) {
    if (files.isSymlink(memoryDir)) {
      throw new Error(`Refusing to use symlinked memory directory: ${memoryDir}`);
    }
    return;
  }
  files.makeFolder(memoryDir);
}

/**
 * Read the first N lines of MEMORY.md from the memory directory, if it exists.
 * Returns undefined if no MEMORY.md exists or if the path is a symlink.
 */
export function readMemoryIndex(files: AgentFiles, memoryDir: string): string | undefined {
  // Reject symlinked memory directories
  if (files.isSymlink(memoryDir)) return undefined;

  const memoryFile = join(memoryDir, "MEMORY.md");
  const content = safeReadFile(files, memoryFile);
  if (content === undefined) return undefined;

  const lines = content.split("\n");
  if (lines.length > MAX_MEMORY_LINES) {
    return lines.slice(0, MAX_MEMORY_LINES).join("\n") + "\n... (truncated at 200 lines)";
  }
  return content;
}

/**
 * The CLI's own notes folder is one that agents in Pi Roam write in too, as another user. A link among the notes would
 * lead the CLI's agent, which runs as the person, to a file those agents can't open. Looked at when an agent starts.
 */
function refuseLinks(files: AgentFiles, dir: string): void {
  const [link] = files.links(dir);
  if (link !== undefined) throw new Error(`Refusing to use notes with a symlink among them: ${join(dir, link)}`);
  for (const name of files.folders(dir)) refuseLinks(files, join(dir, name));
}

/** A field of a note's frontmatter, on one line; undefined without one. */
function noteField(text: string, field: string, most = 300): string | undefined {
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const value = new RegExp("^" + field + ":[ \\t]*(.*)$", "m").exec(head)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  return value === undefined || value === "" ? undefined : value.slice(0, most);
}

/** The list of the notes in a shared folder, newest first, without those a newer one replaces; undefined when there are none. */
export function listNotes(files: AgentFiles, memoryDir: string): string | undefined {
  if (files.isSymlink(memoryDir)) return undefined;
  const names = files.files(memoryDir).filter((name) => name.endsWith(".md") && !name.startsWith(".") && name !== "MEMORY.md");
  // Their names start with the time they were written.
  const listed = names.sort().reverse().slice(0, MAX_MEMORY_LINES);
  const texts = files.readAll(listed.map((name) => join(memoryDir, name)));
  const replaced = new Set(texts.flatMap((text) => (noteField(text ?? "", "replaces", Infinity) ?? "").split(",").map((name) => name.trim())));
  const lines = listed.flatMap((name, at) => {
    const text = texts[at];
    if (text === undefined || replaced.has(name)) return [];
    const [title, description, type] = ["name", "description", "type"].map((field) => noteField(text, field));
    return ["- " + name + ": " + [title, description].filter(Boolean).join(" — ") + (type === undefined ? "" : " (" + type + ")")];
  });
  if (names.length > listed.length) lines.push("... (" + (names.length - listed.length) + " older notes are in the folder)");
  return lines.length === 0 ? undefined : lines.join("\n");
}

/** The block for a folder several machines keep the same: a file for each note, and no index to write. */
function buildSharedMemoryBlock(files: AgentFiles, memoryDir: string): string {
  const folder = dirname(memoryDir);
  // Made here, it would look like the shared folder on a machine that doesn't have it.
  if (!files.exists(dirname(folder)))
    throw new Error(`userMemoryDir in subagents.json is ${folder}, and there is no ${dirname(folder)} on this machine`);
  if (files.isSymlink(folder)) throw new Error(`Refusing to use symlinked memory directory: ${folder}`);
  ensureMemoryDir(files, memoryDir);

  const notes = listNotes(files, memoryDir);
  const index = readMemoryIndex(files, memoryDir);
  // This run's own: agents of one name on two machines never pick the same file.
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "") + "-" + crypto.randomUUID().slice(0, 4);

  return `# Agent Memory

You have a persistent memory directory at: ${memoryDir}/
Memory scope: user

This memory persists across sessions, and agents of your name on the person's other machines share it. Use it to build up knowledge over time.

## Your notes
${notes ?? "There are none yet."}${index === undefined ? "" : `\n\n## Current MEMORY.md\n${index}`}

## Memory Instructions
- The list above is made from the notes' own name and description. Read a note's file when it matters to your task.
- Every memory is a new file in ${memoryDir}/ named ${stamp}-<a few words>.md, in this format:
  \`\`\`markdown
  ---
  name: <memory name>
  description: <one-line description>
  type: <user|feedback|project|reference>
  ---
  <memory content>
  \`\`\`
- Never change, rename or delete a file that is there, and don't write MEMORY.md: the same file changed on two machines stops their sync.
- When a memory is outdated, write a new one with the line "replaces: <file name of the old one>" in its frontmatter. The old one then leaves the list. Check for existing memories before creating duplicates.
- You have Read and Write tools available for managing memory files.`;
}

/**
 * Build the memory block to inject into the agent's system prompt.
 * Also ensures the memory directory exists (creates it if needed).
 */
export function buildMemoryBlock(files: AgentFiles, agentName: string, scope: MemoryScope, cwd: string, userMemoryDir?: string): string {
  const memoryDir = resolveMemoryDir(files, agentName, scope, cwd, userMemoryDir);
  if (scope === "user" && userMemoryDir !== undefined) return buildSharedMemoryBlock(files, memoryDir);
  // Create the memory directory so the agent can immediately write to it
  ensureMemoryDir(files, memoryDir);
  // Told that there is none yet, the agent would write one, through the link and wherever it leads.
  if (files.isSymlink(join(memoryDir, "MEMORY.md"))) throw new Error(`Refusing to use a MEMORY.md that is a symlink: ${memoryDir}`);

  if (scope === "user") refuseLinks(files, memoryDir);

  const existingMemory = readMemoryIndex(files, memoryDir);
  // There is one, and "create it" would be wrong: a pipe, a folder, or a file this user may not read.
  if (scope === "user" && existingMemory === undefined && files.exists(join(memoryDir, "MEMORY.md")))
    throw new Error(`Cannot read ${join(memoryDir, "MEMORY.md")}`);

  const header = `# Agent Memory

You have a persistent memory directory at: ${memoryDir}/
Memory scope: ${scope}

This memory persists across sessions. Use it to build up knowledge over time.`;

  const memoryContent = existingMemory
    ? `\n\n## Current MEMORY.md\n${existingMemory}`
    : `\n\nNo MEMORY.md exists yet. Create one at ${join(memoryDir, "MEMORY.md")} to start building persistent memory.`;

  const instructions = `

## Memory Instructions
- MEMORY.md is an index file — keep it concise (under 200 lines). Lines after 200 are truncated.
- Store detailed memories in separate files within ${memoryDir}/ and link to them from MEMORY.md.
- Each memory file should use this frontmatter format:
  \`\`\`markdown
  ---
  name: <memory name>
  description: <one-line description>
  type: <user|feedback|project|reference>
  ---
  <memory content>
  \`\`\`
- Update or remove memories that become outdated. Check for existing memories before creating duplicates.
- You have Read, Write, and Edit tools available for managing memory files.`;

  return header + memoryContent + instructions;
}

/**
 * Build a read-only memory block for agents that lack write/edit tools.
 * Does NOT create the memory directory — agents can only consume existing memory.
 */
export function buildReadOnlyMemoryBlock(files: AgentFiles, agentName: string, scope: MemoryScope, cwd: string, userMemoryDir?: string): string {
  const memoryDir = resolveMemoryDir(files, agentName, scope, cwd, userMemoryDir);
  if (scope === "user" && userMemoryDir === undefined && !files.isSymlink(memoryDir)) refuseLinks(files, memoryDir);
  const notes = scope === "user" && userMemoryDir !== undefined ? listNotes(files, memoryDir) : undefined;
  const existingMemory = readMemoryIndex(files, memoryDir);

  const header = `# Agent Memory (read-only)

Memory scope: ${scope}
You have read-only access to memory. You can reference existing memories but cannot create or modify them.${notes === undefined ? "" : `\n\n## Notes in ${memoryDir}/\n${notes}`}`;

  const memoryContent = existingMemory
    ? `\n\n## Current MEMORY.md\n${existingMemory}`
    : notes !== undefined
    ? ""
    : `\n\nNo memory is available yet. Other agents or sessions with write access can create memories for you to consume.`;

  return header + memoryContent;
}

/**
 * What an agent file's `memory:` adds: its block of the prompt, and to `toolNames` the tools to use it with. Nothing
 * without the field. A tool on the file's denylist is not truly available.
 */
export function agentMemory(
  files: AgentFiles,
  config: Pick<AgentConfig, "name" | "memory" | "disallowedTools">,
  toolNames: readonly string[],
  cwd: string,
  /** The person's setting of that name (`settings.ts`). */
  userMemoryDir?: string,
): { toolNames: string[]; memoryBlock?: string } {
  if (!config.memory) return { toolNames: [...toolNames] };
  const existingNames = new Set(toolNames);
  const denied = new Set(config.disallowedTools);
  const effectivelyHas = (name: string) => existingNames.has(name) && !denied.has(name);
  return effectivelyHas("write") || effectivelyHas("edit")
    ? {
        toolNames: [...toolNames, ...getMemoryToolNames(existingNames)],
        memoryBlock: buildMemoryBlock(files, config.name, config.memory, cwd, userMemoryDir),
      }
    : {
        toolNames: [...toolNames, ...getReadOnlyMemoryToolNames(existingNames)],
        memoryBlock: buildReadOnlyMemoryBlock(files, config.name, config.memory, cwd, userMemoryDir),
      };
}
