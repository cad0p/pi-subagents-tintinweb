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
 * `vault:<folder>` names one in the person's own notes vault, whichever that is on this machine.
 */

import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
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
  throw new Error(`userMemoryDir in subagents.json must start with "vault:", "~/" or "/", and it is "${userMemoryDir}"`);
}

const VAULT = "vault:";

/** The object in a JSON settings file; empty when there is none. */
function settingsIn(files: AgentFiles, path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse((files.setting(path) ?? "{}").replace(/^\uFEFF/, ""));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The folder with the notes of the person's vault on this machine: the vault that napkin's own config names, by napkin's
 * rule (its `getGlobalConfigVault` and `resolveVaultLayout`). Undefined without one, and for one that isn't there now:
 * what is made in the place of an unplugged disk would hide its notes.
 */
function vaultOf(files: AgentFiles): string | undefined {
  const home = files.userHome ?? files.home;
  const config = join(files.configHome ?? join(home, ".config"), "napkin", "config.json");
  const { vault: named } = settingsIn(files, config);
  if (typeof named !== "string" || named === "") return undefined;
  const vault = named === "~" || named.startsWith("~/") ? join(home, named.slice(1)) : resolve(dirname(config), named);
  const marker = join(vault, ".napkin");
  if (vault === home || vault === join(home, ".napkin")) return undefined;
  const { root } = (settingsIn(files, join(marker, "config.json")).vault ?? {}) as { root?: unknown };
  return typeof root === "string" && root !== "" ? resolve(marker, root) : undefined;
}

/** `path` in the vault. A link on the way would lead the notes out of it. */
function inVault(files: AgentFiles, vault: string, path: string): string {
  let at = vault;
  for (const part of path.split("/")) {
    at = join(at, part);
    if (files.isSymlink(at)) throw new Error(`Refusing to keep notes behind a symlink: ${at}`);
  }
  return at;
}

/** The plain files below `dir`, by their path in it, without links and hidden ones. */
function filesBelow(files: AgentFiles, dir: string, under = ""): string[] {
  const shown = (name: string) => !name.startsWith(".");
  return [
    ...files.files(join(dir, under)).filter(shown).map((name) => under + name),
    ...files.folders(join(dir, under)).filter(shown).flatMap((name) => filesBelow(files, dir, under + name + "/")),
  ].sort();
}

/**
 * Copies what the agent knew before its notes went to the vault, from `~/.pi/agent-memory`, which stays as it is. The
 * copy's folder is named after what is in it, so it is made once, and two machines never write different text to one
 * file. Answers with how many are there and the names of those that couldn't be copied.
 */
function takeNotesAlong(files: AgentFiles, agentName: string, vault: string, folder: string): { taken: number; left: string[] } {
  const from = { root: join(files.home, ".pi", "agent-memory"), folder: agentName };
  const old = join(from.root, agentName);
  if (files.isSymlink(old)) return { taken: 0, left: ["(the folder itself, a symlink)"] };
  const names = filesBelow(files, old);
  const texts = files.readAll(names.map((name) => join(old, name)));
  // Only text can be copied as text.
  const notes = names.flatMap((name, at) => (texts[at] === undefined || /[\0\uFFFD]/.test(texts[at]) ? [] : [[name, texts[at]] as const]));
  const left = names.filter((name) => !notes.some(([text]) => text === name));
  if (notes.length > 0) {
    const id = "-" + createHash("sha256").update(JSON.stringify(notes)).digest("hex").slice(0, 12);
    const made = files.folders(join(vault, folder, agentName)).find((name) => name.startsWith("from-") && name.endsWith(id));
    const to = { root: vault, folder: `${folder}/${agentName}/${made ?? "from-" + new Date().toISOString().slice(0, 16).replace(":", "") + id}` };
    const there = new Set(filesBelow(files, inVault(files, vault, to.folder)));
    for (const [name] of notes) {
      if (there.has(name)) continue;
      try {
        inVault(files, vault, to.folder + "/" + name);
        files.copy(name, from, to);
      } catch {
        left.push(name);
      }
    }
  }
  return { taken: names.length - left.length, left };
}

/** Where an agent's notes in the vault are. `left`: a line for its prompt about notes that aren't there. */
type InVault = { readonly folder: string; readonly left: string };

/**
 * What `userMemoryDir` names in the person's vault, with the agent's earlier notes taken along. Undefined where the
 * notes stay in `~/.pi/agent-memory`: there is no vault, or no folder can be made in it right now.
 */
function vaultFolder(files: AgentFiles, agentName: string, userMemoryDir: string, writes: boolean): InVault | undefined {
  const folder = userMemoryDir.slice(VAULT.length);
  if (folder.split("/").some((part) => part === "" || part === "." || part === ".."))
    throw new Error(`userMemoryDir in subagents.json must name a folder in the notes vault, as in "vault:agent-memory", and it is "${userMemoryDir}"`);
  if (isUnsafeName(agentName)) throw new Error(`Unsafe agent name for memory directory: "${agentName}"`);
  const vault = vaultOf(files);
  if (vault === undefined) return undefined;
  const memoryDir = inVault(files, vault, folder + "/" + agentName);
  const { taken, left: names } = takeNotesAlong(files, agentName, vault, folder);
  if (!files.exists(memoryDir)) {
    if (!writes && taken === 0 && names.length > 0) return undefined;
    try {
      if (writes) files.makeFolder(memoryDir);
    } catch {
      return undefined;
    }
  }
  const old = join(files.home, ".pi", "agent-memory", agentName) + "/";
  const later = writes ? `\n\nIf a note can't be written in the folder above, write it in ${old}: it is copied when that works again.` : "";
  const left = names.length === 0 ? "" : `\n\nThese earlier notes could not be copied and are still in ${old}: ${names.join(", ")}`;
  return { folder: dirname(memoryDir), left: left + later };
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

/** What the copies of `takeNotesAlong` say, newest first, each with the folder its file names are in; empty without one. */
function earlierNotes(files: AgentFiles, memoryDir: string): string {
  if (files.isSymlink(memoryDir)) return "";
  const copies = files.folders(memoryDir).filter((name) => name.startsWith("from-")).sort().reverse();
  return copies
    .map((name) => {
      const dir = join(memoryDir, name);
      const index = readMemoryIndex(files, dir);
      // A note that the index doesn't name would be found by nobody.
      const named = new Set(index?.match(/[^\s()[\]<>"'`|]+/g)?.map((word) => word.replace(/^\.\/|[.,:;]+$/g, "")));
      const notes = (listNotes(files, dir)?.split("\n") ?? []).filter((line) => !named.has(/^- (.+?\.md):/.exec(line)?.[1] ?? ""));
      const others = filesBelow(files, dir).filter((file) => (file.includes("/") || !file.endsWith(".md")) && !named.has(file));
      const shown = others.slice(0, MAX_MEMORY_LINES).map((file) => "- " + file);
      if (others.length > shown.length) shown.push("... (" + (others.length - shown.length) + " more files are in the folder)");
      const list = [index, [...notes, ...shown].join("\n")].filter(Boolean).join("\n\n");
      return `\n\n## Earlier notes, in ${dir}/\nFile names in this list are in that folder. Where a note above says something else, that note counts.\n${list}`;
    })
    .join("");
}

/** The block for a folder several machines keep the same: a file for each note, and no index to write. */
function buildSharedMemoryBlock(files: AgentFiles, memoryDir: string, vault: InVault | undefined): string {
  const folder = dirname(memoryDir);
  // Made here, it would look like the shared folder on a machine that doesn't have it. A vault was found to be there.
  if (vault === undefined && !files.exists(dirname(folder)))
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
${notes ?? "There are none yet."}${index === undefined ? "" : `\n\n## Current MEMORY.md\n${index}`}${earlierNotes(files, memoryDir)}${vault?.left ?? ""}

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
export function buildMemoryBlock(files: AgentFiles, agentName: string, scope: MemoryScope, cwd: string, userMemoryDir?: string, vault?: InVault): string {
  const memoryDir = resolveMemoryDir(files, agentName, scope, cwd, userMemoryDir);
  if (scope === "user" && userMemoryDir !== undefined) return buildSharedMemoryBlock(files, memoryDir, vault);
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
export function buildReadOnlyMemoryBlock(files: AgentFiles, agentName: string, scope: MemoryScope, cwd: string, userMemoryDir?: string, vault?: InVault): string {
  const memoryDir = resolveMemoryDir(files, agentName, scope, cwd, userMemoryDir);
  if (scope === "user" && userMemoryDir === undefined && !files.isSymlink(memoryDir)) refuseLinks(files, memoryDir);
  const notes = scope === "user" && userMemoryDir !== undefined ? listNotes(files, memoryDir) : undefined;
  const earlier = scope === "user" && userMemoryDir !== undefined ? earlierNotes(files, memoryDir) + (vault?.left ?? "") : "";
  const existingMemory = readMemoryIndex(files, memoryDir);

  const header = `# Agent Memory (read-only)

Memory scope: ${scope}
You have read-only access to memory. You can reference existing memories but cannot create or modify them.${notes === undefined ? "" : `\n\n## Notes in ${memoryDir}/\n${notes}`}`;

  const memoryContent = existingMemory
    ? `\n\n## Current MEMORY.md\n${existingMemory}`
    : notes !== undefined || earlier !== ""
    ? ""
    : `\n\nNo memory is available yet. Other agents or sessions with write access can create memories for you to consume.`;

  return header + memoryContent + earlier;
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
  const writes = effectivelyHas("write") || effectivelyHas("edit");
  const named = config.memory === "user" ? userMemoryDir : undefined;
  const vault = named?.startsWith(VAULT) ? vaultFolder(files, config.name, named, writes) : undefined;
  const folder = named?.startsWith(VAULT) ? vault?.folder : named;
  return writes
    ? {
        toolNames: [...toolNames, ...getMemoryToolNames(existingNames)],
        memoryBlock: buildMemoryBlock(files, config.name, config.memory, cwd, folder, vault),
      }
    : {
        toolNames: [...toolNames, ...getReadOnlyMemoryToolNames(existingNames)],
        memoryBlock: buildReadOnlyMemoryBlock(files, config.name, config.memory, cwd, folder, vault),
      };
}
