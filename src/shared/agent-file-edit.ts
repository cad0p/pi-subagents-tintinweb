/**
 * agent-file-edit.ts — making and changing an agent file: what the CLI's `/agents` does to one, without its terminal, so
 * a page does the same by the same rules. Nothing here writes: a caller gets the folder, the file and the text.
 *
 * A file is a person's own text. Changing a field touches that field's line and leaves every other byte as it was:
 * comments, the order of the keys, keys nobody here knows, the line ends.
 */
import { basename, dirname, join } from "node:path";
import { scopedModelsField } from "./custom-agents.js";
import { DEFAULT_AGENTS, FORK_TYPE } from "./default-agents.js";
import type { Host, HostFiles } from "./host.js";
import { isLevel } from "./model-choice.js";
import type { ModelList } from "./model-list.js";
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

/** Whether `name` has a built-in type below its file, which counts again once the file is gone. */
export const hasBuiltIn = (name: string, disableDefaults: boolean): boolean => !disableDefaults && DEFAULT_AGENTS.has(name);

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
const KEYS = [
  "display_name",
  "description",
  "tools",
  "model",
  "thinking",
  "prompt_mode",
  "extensions",
  "exclude_extensions",
  "skills",
  "disallowed_tools",
  "allowed_subagents",
  "max_subagent_depth",
  "max_turns",
  "memory",
  "isolation",
] as const;
type Key = (typeof KEYS)[number];
/** In the file's own words. */
export type AgentFields = { [key in Key]?: string } & {
  /** The text below the fields. */
  instructions: string;
};

/** The name a field had before, which counts where the one of today isn't in the file. */
const OLD_NAMES: { readonly [key: string]: string } = { extensions: "inherit_extensions", skills: "inherit_skills", scoped_models: "inherit_scoped_models" };
/** The name `key` stands under in a file with `frontmatter`. */
function nameIn(frontmatter: Record<string, unknown>, key: string): string {
  const old = OLD_NAMES[key];
  return old !== undefined && (frontmatter[key] ?? undefined) === undefined && (frontmatter[old] ?? undefined) !== undefined ? old : key;
}

/** Fields that are read as a number, and those that may be a yes or no: in quotes they would be words. */
const NUMBERS: ReadonlySet<Key> = new Set<Key>(["max_turns", "max_subagent_depth"]);
const SWITCHES: ReadonlySet<Key> = new Set<Key>(["extensions", "skills", "allowed_subagents"]);

/** What YAML would read as something other than these words: a number, a yes or no, a list, a comment. */
const NOT_PLAIN = /^(?:[-+.]?[\d.].*|true|false|null|yes|no|on|off|~|)$|^[-?:,[\]{}#&*!|>'"%@`]|:(?:\s|$)|\s#|^\s|\s$/i;

/** `words` as a value on one line, in quotes where YAML needs them. */
function yamlText(words: string): string {
  const line = words.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return NOT_PLAIN.test(line) ? `'${line.replaceAll("'", "''")}'` : line;
}

/** `words` as the value of `key`. */
const written = (key: Key, words: string): string =>
  (NUMBERS.has(key) && /^\d+$/.test(words)) || (SWITCHES.has(key) && /^(?:true|false)$/.test(words)) ? words : yamlText(words);

/** A new agent's file. Its instructions replace pi's own, as the wizard's do, unless the person says otherwise. */
export function newAgentText({ instructions, ...fields }: AgentFields, models: ModelList = { kind: "settings" }): string {
  const all: Omit<AgentFields, "instructions"> = { ...fields, prompt_mode: fields.prompt_mode || "replace" };
  const lines = KEYS.flatMap((key) => {
    const value = all[key];
    const list = key === "thinking" ? listLines("scoped_models", models) : [];
    return [...(value ? [`${key}: ${written(key, value)}`] : []), ...list];
  });
  return `---\n${lines.join("\n")}\n---\n\n${instructions}\n`;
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
    const value = frontmatter[nameIn(frontmatter, key)];
    if (value === undefined || value === null) continue;
    // Tools may stand as a list of lines; the loader reads both alike.
    fields[key] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return fields;
}

/** The lines between the two `---`, and what stands before and after them. */
const HEAD = /^(\uFEFF?---[ \t]*\r?\n)((?:[\s\S]*?\r?\n)??)(---[ \t]*(?:\r?\n|$))/;

/** The first of the two. */
const OPEN = /^\uFEFF?---[ \t]*\r?\n/;
const NOT_CLOSED = "The settings at the top need a line --- after them.";

/** The lines of `key`: its own, and those below that belong to its value. */
function linesOf(lines: readonly string[], key: string): { from: number; to: number } | undefined {
  const from = lines.findIndex((line) => new RegExp(`^(?:${key}|"${key}"|'${key}')\\s*:(?:\\s|$)`).test(line));
  if (from === -1) return undefined;
  let to = from + 1;
  for (let at = to; at < lines.length; at++) {
    const line = lines[at] ?? "";
    if (/^(?:\s+\S|-(?:\s|$))/.test(line)) to = at + 1;
    // One at the first column belongs to it only where more of the value follows.
    else if (line.trim() !== "" && !line.startsWith("#")) break;
  }
  return { from, to };
}

const isComment = (line: string) => /^\s*#/.test(line);

/** The comments among the lines of a value, which stay when it is written anew; a block of text has none. */
const commentsIn = (lines: readonly string[]): string[] => (/:\s*[|>]/.test(lines[0] ?? "") ? [] : lines.slice(1).filter(isComment));

/** The line's own words and its comment. */
function parted(line: string): { said: string; comment: string } {
  const plain = line.replace(/\r?\n$/, "");
  const said = stripComment(plain);
  return { said, comment: plain.slice(said.length) };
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
    if (NUMBERS.has(key) && !/^\d*$/.test(value)) throw new Error(`"${value}" is not a number.`);
    const lines = head.split(/(?<=\n)/);
    const name = nameIn(before.frontmatter, key);
    const own = linesOf(lines, name);
    if (own === undefined) {
      if (value === "") continue;
      // After the fields it follows in a new file, else first.
      const above = KEYS.slice(0, KEYS.indexOf(key)).map((each) => linesOf(lines, each)?.to ?? 0);
      lines.splice(Math.max(0, ...above), 0, `${key}: ${written(key, value)}${end}`);
    } else {
      const { comment } = parted(lines[own.from] ?? "");
      const now = value === "" ? comment : `${name}: ${written(key, value)}${comment === "" ? "" : ` ${comment}`}`;
      lines.splice(own.from, own.to - own.from, ...(now === "" ? [] : [now + end]), ...commentsIn(lines.slice(own.from, own.to)));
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
    othersOf(frontmatter, changed.map((key) => nameIn(before.frontmatter, key)));
  const asked = changes.instructions === undefined ? had.instructions : unix(changes.instructions).trim();
  if (KEYS.some((key) => (now[key] ?? "") !== wanted(key)) || others(before) !== others(after) || now.instructions !== asked) {
    throw new Error("This file is written in a way its fields can't be changed one by one. Change it as text.");
  }
  return made;
}

/** What `frontmatter` says besides `names`, to compare. */
const othersOf = (frontmatter: Record<string, unknown>, names: readonly string[]): string =>
  JSON.stringify(Object.entries(frontmatter).filter(([key]) => !names.includes(key)).sort(([a], [b]) => (a < b ? -1 : 1)));

/** The list of models an agent file has, as the loader reads it. */
export function agentModels(text: string, parse: Parse): ModelList {
  const { frontmatter } = parse(text);
  const list = scopedModelsField(frontmatter[nameIn(frontmatter, "scoped_models")]);
  return Array.isArray(list) ? { kind: "own", patterns: list } : { kind: list ? "settings" : "none" };
}

const sameList = (a: ModelList, b: ModelList) => JSON.stringify(a.kind === "own" ? a.patterns : a.kind) === JSON.stringify(b.kind === "own" ? b.patterns : b.kind);

/** The lines a file without the field gets for `list`. */
function listLines(name: string, list: ModelList): string[] {
  if (list.kind === "settings") return [];
  if (list.kind === "none") return [`${name}: none`];
  const { patterns } = list as { patterns: string[] };
  return [`${name}:`, ...patterns.map((pattern) => `  - ${yamlText(pattern)}`)];
}

/**
 * `text` with `list` as its models. What stays in the list keeps its line, and so does every comment, also a pattern that
 * is commented out. The way the file writes the list stays: a line for each, or all on one.
 */
export function withAgentModels(text: string, list: ModelList, parse: Parse): string {
  const was = agentModels(text, parse);
  if (sameList(was, list)) return text;
  if (list.kind === "own" && list.patterns.length === 0) throw new Error("A list of its own needs a model.");
  const before = parse(text);
  const name = nameIn(before.frontmatter, "scoped_models");
  const end = /\r?\n/.exec(text)?.[0] ?? "\n";
  const parts = HEAD.exec(text);
  if (parts === null) {
    if (OPEN.test(text)) throw new Error(NOT_CLOSED);
    return checked(`---${end}${listLines(name, list).join(end)}${end}---${end}${end}${text}`);
  }
  const [whole, open = "", head = "", close = ""] = parts;
  const lines = head.split(/(?<=\n)/);
  const own = linesOf(lines, name);
  if (own === undefined) {
    const above = KEYS.slice(0, KEYS.indexOf("thinking") + 1).map((each) => linesOf(lines, each)?.to ?? 0);
    lines.splice(Math.max(0, ...above), 0, ...listLines(name, list).map((line) => line + end));
  } else {
    lines.splice(own.from, own.to - own.from, ...withList(lines.slice(own.from, own.to), name, was, list, end));
  }
  return checked(`${open}${lines.join("")}${close}${text.slice(whole.length)}`);

  /** `made`, once it reads as asked and as before in everything else. */
  function checked(made: string): string {
    const after = parse(made);
    const same = othersOf(before.frontmatter, [name]) === othersOf(after.frontmatter, [name]) && unix(before.body).trim() === unix(after.body).trim();
    if (!same || !sameList(agentModels(made, parse), list)) throw new Error("This file's list of models is written in a way that can't be changed here. Change it as text.");
    return made;
  }
}

/** The lines of a list's field, `was` before, with `list` in them. */
function withList(lines: readonly string[], name: string, was: ModelList, list: ModelList, end: string): string[] {
  const { said, comment } = parted(lines[0] ?? "");
  const value = said.slice(said.indexOf(":") + 1).trim();
  const first = (words: string) => `${name}:${words === "" ? "" : ` ${words}`}${comment === "" ? "" : ` ${comment}`}${end}`;
  const comments = commentsIn(lines);
  if (list.kind !== "own") return [first(list.kind === "none" ? "none" : "inherit"), ...comments];
  // All on one line, as a list ("[a, b]") or with commas.
  if (value.startsWith("[")) return [first(`[${list.patterns.map((each) => (/[[\]{},]/.test(each) ? `'${each}'` : yamlText(each))).join(", ")}]`), ...comments];
  if (value !== "" && was.kind === "own") return [first(yamlText(list.patterns.join(", "))), ...comments];

  const rest = lines.slice(1);
  const items = rest.flatMap((line, at) => (/^\s*-(?:\s|$)/.test(line) ? [at] : []));
  const had = was.kind === "own" ? was.patterns : [];
  // Without its line, a pattern can't be changed alone: "- a, b" is two of them.
  if (items.length !== had.length) return [first(""), ...comments, ...list.patterns.map((each) => `  - ${yamlText(each)}${end}`)];
  const like = rest[items[0] ?? -1] ?? rest.find((line) => /^\s*#\s*-\s/.test(line));
  const indent = /^\s*/.exec(like ?? "  ")?.[0] ?? "  ";
  const ended = (line: string) => (/\n$/.test(line) ? line : line + end);
  // Each pattern that is in both lists keeps its line, in its place where the order allows, else taken along.
  const stays = common(had, list.patterns);
  const moved = had.flatMap((pattern, at) => (stays.some(([from]) => from === at) ? [] : [{ pattern, line: ended(rest[items[at]!]!) }]));
  const lineOf = (pattern: string) => {
    const at = moved.findIndex((each) => each.pattern === pattern);
    return at === -1 ? undefined : moved.splice(at, 1)[0]?.line;
  };
  const put = new Map<number, string[]>();
  const after = new Map<number, string[]>();
  const gaps = [...stays, [had.length, list.patterns.length] as const];
  const lineFor = list.patterns.map((pattern, at) => (stays.some(([, to]) => to === at) ? undefined : lineOf(pattern)));
  // What is left of `moved` is gone or changed: a changed one keeps the comment beside it.
  const gone = new Set(moved.map(({ line }) => line));
  let [from, to] = [0, 0];
  for (const [nextFrom, nextTo] of gaps) {
    const slots = items.slice(from, nextFrom);
    for (const slot of slots) put.set(slot, []);
    for (let at = to; at < nextTo; at++) {
      const slot = slots.shift();
      const old = slot === undefined ? undefined : ended(rest[slot]!);
      const beside = old !== undefined && gone.has(old) ? parted(old).comment : "";
      const line = lineFor[at] ?? `${indent}- ${yamlText(list.patterns[at]!)}${beside === "" ? "" : ` ${beside}`}${end}`;
      if (slot !== undefined) put.set(slot, [line]);
      else {
        // Behind the one before it; the first of all before the one after it.
        const place = from > 0 || nextFrom > from ? items[nextFrom - 1]! : -1;
        after.set(place, [...(after.get(place) ?? []), line]);
      }
    }
    [from, to] = [nextFrom + 1, nextTo + 1];
  }
  const before = after.get(-1) ?? [];
  const lead = items[0] ?? rest.length;
  return [
    lines[0] === undefined || was.kind !== "own" ? first("") : lines[0],
    ...rest.flatMap((line, at) => [...(at === lead ? before : []), ...(put.get(at) ?? [line]), ...(after.get(at) ?? [])]),
    ...(lead === rest.length ? before : []),
  ];
}

/** The longest run of patterns both lists have in the same order, as pairs of places. */
function common(a: readonly string[], b: readonly string[]): [number, number][] {
  const long = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) long[i]![j] = a[i] === b[j] ? long[i + 1]![j + 1]! + 1 : Math.max(long[i + 1]![j]!, long[i]![j + 1]!);
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (long[i + 1]![j]! >= long[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/** The file that turns a built-in type off. */
export const DISABLED_AGENT_TEXT = "---\nenabled: false\n---\n";

/** `text` with its agent turned off. Throws where the line can't be put in. */
export function disabledAgentText(text: string, parse: Parse): string {
  const { frontmatter } = parse(text);
  if (frontmatter.enabled === false) return text;
  const end = /\r?\n/.exec(text)?.[0] ?? "\n";
  const parts = HEAD.exec(text);
  if (parts === null && OPEN.test(text)) throw new Error(NOT_CLOSED);
  const made = parts === null ? `---${end}enabled: false${end}---${end}${end}${text}` : `${parts[1]}enabled: false${end}${withoutEnabled(parts[2] ?? "")}${text.slice((parts[1] + (parts[2] ?? "")).length)}`;
  return sameButEnabled(text, made, parse, true);
}

/** `text` with its agent turned on again; undefined: nothing else was in it, so the file goes and the built-in type is back. */
export function enabledAgentText(text: string, parse: Parse): string | undefined {
  const parts = HEAD.exec(text);
  if (parts === null || parse(text).frontmatter.enabled !== false) return text;
  const [whole, open = "", head = "", close = ""] = parts;
  const rest = withoutEnabled(head);
  const body = text.slice(whole.length);
  if (rest.trim() === "" && body.trim() === "") return undefined;
  // Two lines --- with nothing between them would be read as words.
  return sameButEnabled(text, rest.trim() === "" ? body.replace(/^\r?\n/, "") : `${open}${rest}${close}${body}`, parse, false);
}

function withoutEnabled(head: string): string {
  const lines = head.split(/(?<=\n)/);
  const own = linesOf(lines, "enabled");
  if (own !== undefined) lines.splice(own.from, own.to - own.from);
  return lines.join("");
}

/** `made`, once it reads as `text` does but for its agent being `off`. */
function sameButEnabled(text: string, made: string, parse: Parse, off: boolean): string {
  const words = (file: string) => {
    const { frontmatter, body } = parse(file);
    const { enabled: _enabled, ...others } = frontmatter;
    return JSON.stringify([others, unix(body).trim()]);
  };
  if ((parse(made).frontmatter.enabled === false) !== off || words(made) !== words(text)) {
    throw new Error(`This file is written in a way that it can't be turned ${off ? "off" : "on"} here. Change its line "enabled" as text.`);
  }
  return made;
}

const unquoted = (words = "") => words.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** Why `text` would not run as an agent file, or undefined. */
export function agentTextProblem(text: string, parse: Parse): string | undefined {
  if (OPEN.test(text) && !HEAD.test(text)) return NOT_CLOSED;
  try {
    const { thinking } = agentFields(text, parse);
    return thinking === undefined || isLevel(thinking) ? undefined : `There is no thinking level "${thinking}".`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
