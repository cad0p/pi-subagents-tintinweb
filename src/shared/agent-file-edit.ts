/**
 * agent-file-edit.ts — making and changing an agent file: what the CLI's `/agents` does to one, without its terminal, so
 * a page does the same by the same rules. Nothing here writes: a caller gets the folder, the file and the text.
 *
 * A file is a person's own text. Changing a field touches that field's line and leaves every other byte as it was:
 * comments, the order of the keys, keys nobody here knows, the line ends.
 */
import { basename, dirname, join } from "node:path";
import { FORK_TYPE } from "./default-agents.js";
import type { Host, HostFiles } from "./host.js";
import { isLevel } from "./model-choice.js";
import { stripComment } from "./plain-host.js";
import { DEFAULT_PROFILE } from "./profile-state.js";
import type { AgentConfig } from "./types.js";

/** Where an agent file is: the folder's own, the folder's shared `.agents`, or the person's. */
export type AgentPlace = "project" | "workspace" | "personal";

type Parse = Host["parseFrontmatter"];

/** The folders agent files are read from, in the order that decides between two of one name. */
export function agentFolders(agentDir: string, cwd: string): Record<AgentPlace, string> {
  return { project: join(cwd, ".pi", "agents"), workspace: join(cwd, ".agents", "agents"), personal: join(agentDir, "agents") };
}

/** The file an agent type is read from, the one that counts when several folders have one. */
export function findAgentFile(
  files: Pick<HostFiles, "exists">,
  folders: Record<AgentPlace, string>,
  name: string,
): { path: string; location: AgentPlace } | undefined {
  for (const location of ["project", "workspace", "personal"] as const) {
    const path = join(folders[location], `${name}.md`);
    if (files.exists(path)) return { path, location };
  }
  return undefined;
}

/** Where the agent type `config` comes from; `built-in` has no file yet. */
export function agentPlace({ source, sourcePath }: AgentConfig): AgentPlace | "built-in" {
  if (sourcePath === undefined) return "built-in";
  if (source === "global") return "personal";
  return basename(dirname(dirname(sourcePath))) === ".agents" ? "workspace" : "project";
}

/** A file name's bytes end at 255 on every system pi runs on; the rest is room for a copy's ending. */
const NAME_BYTES = 200;

/** Why `name` can't be a new agent's, or undefined. It is a file's name, so it must stay inside its folder. */
export function agentNameProblem(name: string): string | undefined {
  if (name === "") return "Give the agent a name.";
  if (/\s/.test(name)) return "A name has no spaces.";
  if (/[/\\:*?"<>|\p{C}]/u.test(name)) return 'A name has none of / \\ : * ? " < > |';
  if (/^[.-]/.test(name)) return "A name starts with a letter or a number.";
  if (new TextEncoder().encode(name).length > NAME_BYTES) return "This name is too long.";
  if ([FORK_TYPE, DEFAULT_PROFILE].includes(name.toLowerCase())) return `"${name}" is a name pi uses itself.`;
  return undefined;
}

/** The tools a new agent may be given by one word, as the wizard offers them. */
export const READ_ONLY_TOOLS = "read, bash, grep, find, ls";

/** The fields a person fills in, in the order a new file has them. An empty one isn't written. */
export type AgentFields = {
  description?: string;
  tools?: string;
  model?: string;
  thinking?: string;
  /** The text below the fields. */
  instructions: string;
};

const KEYS = ["description", "tools", "model", "thinking"] as const;
type Key = (typeof KEYS)[number];

/** What YAML would read as something other than these words: a number, a yes or no, a list, a comment. */
const NOT_PLAIN = /^(?:[-+.]?[\d.].*|true|false|null|yes|no|on|off|~|)$|^[-?:,[\]{}#&*!|>'"%@`]|:(?:\s|$)|\s#|^\s|\s$/i;

/** `words` as a value on one line, in quotes where YAML needs them. */
function yamlText(words: string): string {
  const line = words.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return NOT_PLAIN.test(line) ? `'${line.replaceAll("'", "''")}'` : line;
}

/** A new agent's file. Its instructions replace pi's own, as the wizard's do. */
export function newAgentText({ instructions, ...fields }: AgentFields): string {
  const lines = KEYS.flatMap((key) => (fields[key] ? [`${key}: ${yamlText(fields[key])}`] : []));
  return `---\n${[...lines, "prompt_mode: replace"].join("\n")}\n---\n\n${instructions}\n`;
}

/** A built-in agent type as a file, which from then on is what runs. */
export function ejectedAgentText(config: AgentConfig): string {
  const fields = [`description: ${JSON.stringify(config.description)}`];
  if (config.displayName) fields.push(`display_name: ${config.displayName}`);
  fields.push(`tools: ${config.builtinToolNames?.join(", ") || "all"}`);
  if (config.model) fields.push(`model: ${config.model}`);
  if (config.thinking) fields.push(`thinking: ${config.thinking}`);
  if (config.maxTurns) fields.push(`max_turns: ${config.maxTurns}`);
  fields.push(`prompt_mode: ${config.promptMode}`);
  if (config.extensions === false) fields.push("extensions: false");
  else if (Array.isArray(config.extensions)) fields.push(`extensions: ${config.extensions.join(", ")}`);
  if (config.excludeExtensions?.length) fields.push(`exclude_extensions: ${config.excludeExtensions.join(", ")}`);
  if (config.skills === false) fields.push("skills: false");
  else if (Array.isArray(config.skills)) fields.push(`skills: ${config.skills.join(", ")}`);
  if (config.disallowedTools?.length) fields.push(`disallowed_tools: ${config.disallowedTools.join(", ")}`);
  if (config.memory) fields.push(`memory: ${config.memory}`);
  if (config.isolation) fields.push(`isolation: ${config.isolation}`);
  if (config.allowedSubagents !== undefined) {
    fields.push(`allowed_subagents: ${config.allowedSubagents === "all" ? "all" : config.allowedSubagents.join(", ")}`);
  }
  if (config.maxSubagentDepth !== undefined) fields.push(`max_subagent_depth: ${config.maxSubagentDepth}`);
  return `---\n${fields.join("\n")}\n---\n\n${config.systemPrompt}\n`;
}

const unix = (text: string) => text.replaceAll("\r\n", "\n");

/** The fields of an agent file. Throws where the file can't be read, as `parse` does. */
export function agentFields(text: string, parse: Parse): AgentFields {
  const { frontmatter, body } = parse(text);
  const fields: AgentFields = { instructions: unix(body).trim() };
  for (const key of KEYS) {
    const value = frontmatter[key];
    if (value === undefined || value === null) continue;
    // Tools may stand as a list of lines; the loader reads both alike.
    fields[key] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return fields;
}

/** The lines between the two `---`, and what stands before and after them. */
const HEAD = /^(\uFEFF?---[ \t]*\r?\n)((?:[\s\S]*?\r?\n)??)(---[ \t]*(?:\r?\n|$))/;

/** The lines of `key`: its own, and those below that belong to its value. */
function linesOf(lines: readonly string[], key: string): { from: number; to: number } | undefined {
  const from = lines.findIndex((line) => new RegExp(`^(?:${key}|"${key}"|'${key}')\\s*:(?:\\s|$)`).test(line));
  if (from === -1) return undefined;
  let to = from + 1;
  for (let at = to; at < lines.length; at++) {
    const line = lines[at] ?? "";
    if (/^(?:\s+\S|-(?:\s|$))/.test(line)) to = at + 1;
    else if (line.trim() !== "") break;
  }
  return { from, to };
}

/**
 * `text` with `changes` made and nothing else touched; an empty value takes the field out. What comes out is read again,
 * and it throws unless exactly the fields asked for differ: a file written in a way this can't change a line of is
 * left to the person's own editor.
 */
export function withAgentFields(text: string, changes: Partial<AgentFields>, parse: Parse): string {
  const before = parse(text);
  const had = agentFields(text, parse);
  const changed = KEYS.filter((key) => key in changes && (changes[key] ?? "").trim() !== (had[key] ?? ""));
  const end = /\r?\n/.exec(text)?.[0] ?? "\n";
  const parts = HEAD.exec(text);
  let head = parts?.[2] ?? "";
  let body = parts === null ? text : text.slice(parts[0].length);

  for (const key of changed) {
    const value = (changes[key] ?? "").trim();
    const lines = head.split(/(?<=\n)/);
    const own = linesOf(lines, key);
    if (own === undefined) {
      if (value === "") continue;
      // After the fields it follows in a new file, else first.
      const above = KEYS.slice(0, KEYS.indexOf(key)).map((each) => linesOf(lines, each)?.to ?? 0);
      lines.splice(Math.max(0, ...above), 0, `${key}: ${yamlText(value)}${end}`);
    } else {
      const line = (lines[own.from] ?? "").replace(/\r?\n$/, "");
      const comment = line.slice(stripComment(line).length);
      const now = value === "" ? comment : `${key}: ${yamlText(value)}${comment === "" ? "" : ` ${comment}`}`;
      lines.splice(own.from, own.to - own.from, ...(now === "" ? [] : [now + end]));
    }
    head = lines.join("");
  }

  if (changes.instructions !== undefined && unix(changes.instructions).trim() !== had.instructions) {
    const words = unix(changes.instructions).trim().replaceAll("\n", end);
    const [, lead = "", tail = ""] = /^(\s*)[\s\S]*?(\s*)$/.exec(body) ?? [];
    body = body.trim() === "" ? `${end}${words}${end}` : `${lead}${words}${tail === "" ? end : tail}`;
  }

  const open = parts?.[1] ?? `---${end}`;
  // The closing line may be the file's last, without an end of its own.
  const close = parts === null ? `---${end}${body.startsWith("\n") || body.startsWith("\r") ? "" : end}` : /\n$/.test(parts[3] ?? "") || body === "" ? parts[3] : `${parts[3]}${end}`;
  const made = parts === null && head === "" ? body : `${open}${head}${close}${body}`;

  const after = parse(made);
  const now = agentFields(made, parse);
  const wanted = (key: Key) => (changed.includes(key) ? unquoted(changes[key]) : (had[key] ?? ""));
  const others = ({ frontmatter }: ReturnType<Parse>) =>
    JSON.stringify(Object.entries(frontmatter).filter(([key]) => !changed.includes(key as Key)).sort(([a], [b]) => (a < b ? -1 : 1)));
  const asked = changes.instructions === undefined ? had.instructions : unix(changes.instructions).trim();
  if (KEYS.some((key) => (now[key] ?? "") !== wanted(key)) || others(before) !== others(after) || now.instructions !== asked) {
    throw new Error("This file is written in a way its fields can't be changed one by one. Change it as text.");
  }
  return made;
}

const unquoted = (words = "") => words.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** Why `text` would not run as an agent file, or undefined. */
export function agentTextProblem(text: string, parse: Parse): string | undefined {
  if (/^\uFEFF?---[ \t]*\r?\n/.test(text) && !HEAD.test(text)) return "The settings at the top need a line --- after them.";
  try {
    const { thinking } = agentFields(text, parse);
    return thinking === undefined || isLevel(thinking) ? undefined : `There is no thinking level "${thinking}".`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
