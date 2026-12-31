/**
 * plain-host.ts — the `Host` the shared rules ask for, on a host that keeps no pi session: a folder with the person's
 * agent files, a frontmatter reader, and whatever the host says about trust.
 *
 * Nothing here knows about conversations. It is the same object the CLI builds (`src/pi-host.ts`) reduced to what
 * `src/shared` uses: the agent files of one folder, parsed without a YAML library but refusing what it cannot read
 * (a file read wrongly is worse than a file skipped: the run would follow rules nobody wrote).
 */
import { join } from "node:path";
import type { Host, HostFiles, TrustStore } from "./host.js";
import { nodeFiles } from "./node-files.js";

/** A folder the host has not spoken for: every `cwd` outside the session's own is refused in the rules' words. */
export const NO_TRUST: TrustStore = {
  override: () => undefined,
  decision: () => null,
  needsDecision: () => true,
  trustedByDefault: () => false,
  howToTrust: "no folder is trusted on this host: ask the person who runs it",
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Strip a trailing `# comment` that is not inside quotes. A backslash is an escape in double quotes only. */
export function stripComment(line: string): string {
  let quote: string | undefined;
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (quote !== undefined) {
      if (char === quote && (quote === "'" || line[at - 1] !== "\\")) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (at === 0 || /\s/.test(line[at - 1] ?? ""))) return line.slice(0, at);
  }
  return line;
}

/** A scalar as YAML means it: quoted strings kept as text, booleans and nulls as themselves, numbers as numbers. */
function scalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "") return null;
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\"/g, '"');
  // YAML's single quotes: a doubled one is the character itself ('it''s' is it's), and nothing inside is an escape.
  if (text.length > 1 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  // YAML reads the booleans in either case (True, FALSE), as the CLI's parser does.
  if (text === "true" || text === "True" || text === "TRUE") return true;
  if (text === "false" || text === "False" || text === "FALSE") return false;
  if (text === "null" || text === "~" || text === "Null" || text === "NULL") return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/**
 * A one-line list (`[a, "b", 3]`) as its plain values, or undefined when it holds anything else: an item that is
 * itself a collection, a YAML anchor or a tag. `undefined` is answered rather than guessed at.
 */
function flowList(raw: string): unknown[] | undefined {
  const text = raw.trim();
  if (!text.endsWith("]")) return undefined;
  const inner = text.slice(1, -1);
  if (inner.trim() === "") return [];
  const items: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const character of inner) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === "[" || character === "{" || character === "]" || character === "}") return undefined;
    if (character === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (quote !== undefined) return undefined;
  items.push(current);
  // A comma just before the closing bracket (YAML's trailing comma) leaves one empty item, at the end only.
  if (items.length > 1 && items[items.length - 1]!.trim() === "") items.pop();
  const values: unknown[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed === "") return undefined;
    // What a plain value is not: an anchor or a tag, a block sequence item, a quoted value with something after it, a
    // mapping's key and value. js-yaml reads each of these as something other than a plain value, so a list holding one
    // is not this: the file's author meant something this reader cannot honestly answer.
    if (/^[|>&*!@]/.test(trimmed)) return undefined;
    if (/^-\s/.test(trimmed) || trimmed === "-") return undefined;
    if (/^["'].*["'][^"']+$/.test(trimmed)) return undefined;
    if (/^[^"']*: /.test(trimmed) || /^[^"']*:$/.test(trimmed)) return undefined;
    values.push(scalar(trimmed));
  }
  return values;
}

/**
 * A frontmatter block as the fields the rules read: scalars, a key with no value whose indented lines are a list of
 * scalars, and a list of plain values on the key's own line (`extensions: [a, b]`) — the CLI reads its files with a
 * full YAML parser, so an agent file written as `skills: [notes]` runs there and must run here (2026-12-25: a file this
 * refused was skipped whole, and the type the person asked for silently became general-purpose). Anything else — a
 * block scalar (`|`, `>`), a nested map, a list holding another collection, a tab — is refused by name, because a
 * host that guessed would run an agent nobody described.
 */
export function parseFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const matched = FRONTMATTER.exec(text.replace(/^\uFEFF/, ""));
  if (matched === null) return { frontmatter: {}, body: text };
  const lines = (matched[1] ?? "").split(/\r?\n/);
  const frontmatter: Record<string, unknown> = {};
  let openKey: string | undefined;
  let openList: unknown[] | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = stripComment(raw);
    if (line.trim() === "") continue;
    if (/^\t/.test(line)) throw new Error(`frontmatter line ${index + 1}: a tab cannot indent YAML`);
    const indented = /^\s+\S/.test(line);
    const keyed = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    // A list item is an item whether it sits indented under its key or at the key's own column: YAML reads both, and so
    // does the CLI's parser, so `skills:` and then `- a` on the next line is a list of one.
    // (the item's own text is what follows the dash; a bare dash is an empty item)
    const item = /^\s*-\s(.*)$/.exec(line) ?? (/^\s*-$/.test(line) ? ({ 1: "" } as unknown as RegExpExecArray) : null);
    if (indented || (item !== null && openKey !== undefined && keyed === null)) {
      if (openKey === undefined) throw new Error(`frontmatter line ${index + 1}: an indented line with no key above it`);
      if (item === null) throw new Error(`frontmatter "${openKey}": only a list of values is read, not a nested block`);
      openList ??= [];
      openList.push(scalar(item[1] ?? ""));
      frontmatter[openKey] = openList;
      continue;
    }
    if (keyed === null) throw new Error(`frontmatter line ${index + 1}: expected "key: value"`);
    const [, key, rest] = keyed as unknown as [string, string, string];
    const value = rest ?? "";
    if (/^\s*[|>]/.test(value))
      throw new Error(`frontmatter "${key}": a block of text (| or >) is not read here; write it on one line`);
    if (/^\s*\[/.test(value)) {
      const flow = flowList(value);
      if (flow === undefined)
        throw new Error(
          `frontmatter "${key}": a one-line list is read when it holds plain values, and this one holds something else; ` +
            "use a list of lines",
        );
      openKey = key;
      openList = undefined;
      frontmatter[key] = flow;
      continue;
    }
    if (/^\s*\{/.test(value))
      throw new Error(`frontmatter "${key}": only a list of plain values is read, not a nested map`);
    openKey = key;
    openList = undefined;
    frontmatter[key] = value.trim() === "" ? null : scalar(value);
  }
  return { frontmatter, body: text.slice(matched[0].length) };
}

/** What a durable host can say about itself. */
export type DurableHostOptions = {
  /** The folder holding `agents/` and `subagents.json` (the CLI's `getAgentDir()`): `<home>/.pi/agent` usually. */
  agentDir: string;
  /** The names of the host's built-in tools: what an agent file that names no tools, or `*`, gets. */
  builtinToolNames: readonly string[];
  /** Which folders the person trusts. Left out, none is trusted and a `cwd` is refused in plain words. */
  trust?: TrustStore;
  /**
   * The person's own files, when they are not this process's: Pi Roam's server may run as another user on the machine
   * its agents work on, so its worker reads `agents/` and `subagents.json` through the machine's environment
   * (`person-files.ts`) and hands the view in here. Left out: `nodeFiles`, this process's own files.
   */
  files?: HostFiles;
  /** Report a problem in a file the person wrote. The run goes on. */
  warn?: (message: string) => void;
  /** Whether `text` is the agent file `name` as the host shipped it (`Host.shipped`). */
  shipped?: (name: string, text: string) => boolean;
};

/** The `Host` the shared rules run against on a durable host. */
export function durableHost(options: DurableHostOptions): Host {
  return {
    agentDir: () => options.agentDir,
    files: options.files ?? nodeFiles,
    parseFrontmatter: (text: string) => parseFrontmatter(text),
    builtinToolNames: [...options.builtinToolNames],
    // No list means "nothing to check against": the shared model-scope rule then says nothing.
    enabledModels: () => undefined,
    trust: options.trust ?? NO_TRUST,
    warn: (message: string) => options.warn?.(message),
    ...(options.shipped === undefined ? {} : { shipped: options.shipped }),
  };
}

/** The agent folder a durable host reads when nobody says otherwise. */
export function defaultAgentDir(home: string): string {
  return join(home, ".pi", "agent");
}
