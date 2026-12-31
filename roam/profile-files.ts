// The server's half of making and changing an agent profile: which file it is on which machine, and the write. What a file
// may be called and what a change does to its text are the rules /agents of the CLI goes by (agent-file-edit.ts).
import { dirname, join } from "node:path";
import { reportWarning } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { AgentChange, AgentFile, From, Unsaid } from "./contract.ts";
import { filesThere, machineIdOf, onASlice, personHomeOnSlice, THIS_DEVICE } from "./person.ts";
import {
  type AgentConfig,
  type AgentFields,
  agentFields,
  agentFolders,
  agentModels,
  agentNameProblem,
  agentPlace,
  agentTextProblem,
  DEFAULT_AGENTS,
  DISABLED_AGENT_TEXT,
  disabledAgentText,
  ejectedAgentText,
  enabledAgentText,
  findAgentFile,
  FORK_TYPE,
  hasBuiltIn,
  type HostModels,
  isLevel,
  type ModelList,
  modelSpec,
  newAgentText,
  type PersonEnv,
  type PersonFiles,
  parseFrontmatter,
  personRules,
  readPersonFiles,
  toSingleLine,
  withAgentFields,
  withAgentModels,
} from "./profile-rules.js";

type Word = "yes" | "no" | "unknown";
/** Answered by the slice's approvals plugin on the server: whether the person let a folder bring agents and settings of its own. */
const FOLDER_TRUST = Symbol.for("pc.approvals.folder-trust");
/** The same plugin's: who may change the owner's agent files on a slice, and the write, which root does as the person. */
const AGENT_FILE = Symbol.for("pc.approvals.agent-file");
type OwnersFiles = {
  may(person: string, context: unknown): Promise<boolean>;
  save(asked: { by: string; name: string; was?: string; text?: string }): Promise<{ refusal?: string; changed?: true }>;
};
const ownersFiles = () => (globalThis as Record<symbol, unknown>)[AGENT_FILE] as OwnersFiles | undefined;

/** The largest agent file a page opens or writes, in characters. */
export const MOST_TEXT = 200_000;

/** What of pi-env's environment a write needs besides PersonEnv. */
type WritesEnv = PersonEnv & {
  writeFile(path: string, content: string, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
  remove(path: string, options: { force: false }, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
  createDir(path: string, options: { recursive: true }, context: unknown): Promise<{ ok: true } | { ok: false; error: { code: string; message?: string } }>;
};
export type Reached = { readonly env: PersonEnv; readonly home: string };

/** What the person said about `folder` (its real path). Nobody to ask, or a store that can't be read: "no". */
async function folderWord(env: PersonEnv, home: string, folder: string, context: unknown): Promise<Word> {
  const machine = machineIdOf(env);
  const ask = (globalThis as Record<symbol, unknown>)[FOLDER_TRUST] as ((question: object) => Promise<Word>) | undefined;
  try {
    // Another machine's own pi list counts for its folders, so the plugin reads it there.
    // Here it is asked with the agents' home, as a chat's worker does: no card's yes counts for that folder.
    const word = await ask?.({ machine, folder, files: true, ...(machine === THIS_DEVICE ? { home: process.env.HOME ?? "" } : { home, env, context }) });
    return word === "yes" || word === "unknown" ? word : "no";
  } catch (error) {
    reportWarning("pc.subagents: whether " + folder + " may bring agents of its own could not be asked — " + (error instanceof Error ? error.message : String(error)));
    return "no";
  }
}

/** `env` as a chat in `folder` has it. */
function at(env: PersonEnv, folder: string): PersonEnv {
  return {
    cwd: folder,
    readTextFile: (path, context) => env.readTextFile(path, context),
    listDir: (path, context) => env.listDir(path, context),
    fileInfo: (path, context) => env.fileInfo(path, context),
    canonicalPath: (path, context) => env.canonicalPath(path, context),
    exec: (command, options, context) => env.exec(command, options, context),
  };
}

/** The agent types a chat in `folder` ("": a scratch folder) has on that machine, read now. */
export type Types = {
  readonly registry: Map<string, AgentConfig>;
  readonly files: PersonFiles;
  /** What the person said of the folder's own files; "yes" where nobody is asked. */
  readonly word: Word;
  readonly settings: ReturnType<typeof personRules>["settings"];
  /** The person's home there, which their paths are shown from. */
  readonly home: string;
};

export async function typesIn(there: Reached | undefined, folder: string, context: unknown): Promise<Types | { refusal: string }> {
  if (there === undefined) return { refusal: "This machine can't be reached now, so your agent types can't be read." };
  const { env } = there;
  const home = personHomeOnSlice(env) ?? there.home;
  let word: Word = "yes";
  let cwd = folder === "" ? there.home : folder;
  // The folder the yes is asked for is the one that is read, also when its name is made to lead elsewhere meanwhile.
  const asksHere = onASlice();
  const real = !asksHere || folder === "" ? undefined : await env.canonicalPath(folder, context);
  if (real?.ok) cwd = real.value;
  // As in a chat: on a slice a folder's own agents wait for the person's yes, asked here and never by the page.
  const project = async () => {
    if (folder === "") return false;
    word = real?.ok ? await folderWord(env, home, real.value, context) : "no";
    return word === "yes";
  };
  const files = await readPersonFiles(at(env, cwd), context, { home, ...(asksHere || folder === "" ? { project } : {}) });
  if ("refusal" in files) return files;
  const { registry, settings } = personRules(filesThere(files), files.cwd);
  return { registry, files, word, settings, home };
}

/** Whether `person` may change agent files here: on a slice only its owner, elsewhere whoever may use the machine. */
export async function mayChange(person: string, context: unknown): Promise<boolean> {
  const files = ownersFiles();
  if (files === undefined) return !onASlice();
  return files.may(person, context).catch(() => false);
}

/** The profiles that are turned off, for whoever turns them on again. */
export async function turnedOff(there: Reached | undefined, folder: string, context: unknown): Promise<{ name: string; from: From }[]> {
  const types = await typesIn(there, folder, context);
  if ("refusal" in types) throw new Error(types.refusal);
  // As in the list of the others (agent-profiles.ts): the fork has no file, and a name of several lines can't be asked for.
  return [...types.registry]
    .filter(([name, { enabled }]) => enabled === false && name !== FORK_TYPE && toSingleLine(name) === name)
    .map(([name, config]) => ({ name, from: agentPlace(config) }));
}

/** The file of `name` as it is now; a built-in type opens as the file it becomes when it is saved. */
export async function openAgent(there: Reached | undefined, folder: string, name: string, from: From, models: HostModels, context: unknown): Promise<AgentFile> {
  const types = await typesIn(there, folder, context);
  if ("refusal" in types) throw new Error(types.refusal);
  const { path, text } = fileOf(types, name, from);
  if (text.length > MOST_TEXT) throw new Error("This agent's file is too long to change here.");
  const { model, thinking, ...fields } = agentFields(text, parseFrontmatter);
  const named = model === undefined ? undefined : modelSpec(model);
  const provider = named === undefined ? undefined : models.providerOf(named.provider);
  const level = thinking ?? named?.thinking;
  return {
    text,
    fields: { ...fields, ...(model === undefined ? {} : { model }), ...(level === undefined ? {} : { thinking: level }) },
    models: agentModels(text, parseFrontmatter),
    ...(path === undefined ? {} : { path, short: shortOf(path, types) }),
    ...(parseFrontmatter(text).frontmatter.enabled === false ? { off: true } : {}),
    ...underOf(types, name, from),
    ...(named === undefined || provider === undefined
      ? {}
      : { choice: { provider, model: named.model, thinking: level !== undefined && isLevel(level) ? level : "medium" } as unknown as ModelChoice }),
  };
}

/** A project's file from the project, any other from the person's home, as the CLI shows them. */
function shortOf(path: string, { files, home }: Types): string {
  const { personal } = agentFolders(files.agentDir, files.cwd);
  if (dirname(path) !== personal && below(files.cwd, path)) return path.slice(files.cwd.length).replace(/^\/+/, "");
  return below(home, path) ? `~/${path.slice(home.length).replace(/^\/+/, "")}` : path;
}

/** What holds for an agent there whose file says nothing. */
export async function unsaidOf(there: Reached | undefined, folder: string, models: HostModels, context: unknown): Promise<Unsaid> {
  const types = await typesIn(there, folder, context);
  if ("refusal" in types) throw new Error(types.refusal);
  const { defaultMaxTurns, maxSubagentDepth, worktreeIsolation } = types.settings;
  const { defaultThinkingLevel, modelThinkingLevels = {} } = models.settings();
  return {
    turns: defaultMaxTurns,
    depth: maxSubagentDepth,
    copies: worktreeIsolation,
    ...(defaultThinkingLevel === undefined ? {} : { level: defaultThinkingLevel }),
    levels: Object.entries(modelThinkingLevels).flatMap(([spec, level]) => {
      const { provider: name, model } = modelSpec(spec);
      const provider = models.providerOf(name);
      return provider === undefined ? [] : [{ provider, model, level }];
    }),
  };
}

/** What counts for `name` once its file in `from` is gone. */
function underOf({ files, settings }: Types, name: string, from: From): { under?: From } {
  if (from === "built-in") return {};
  const folders = agentFolders(files.agentDir, files.cwd);
  const under = findAgentFile({ exists: (path) => dirname(path) !== folders[from] && files.files.exists(path) }, folders, name)?.location;
  if (under !== undefined) return { under };
  return hasBuiltIn(name, settings.disableDefaultAgents === true) ? { under: "built-in" } : {};
}

const pathOf = ({ files }: Types, name: string, from: Exclude<From, "built-in">) => join(agentFolders(files.agentDir, files.cwd)[from], `${name}.md`);

/** Also a file that doesn't count, because the folder has one of the same name. */
function fileOf(types: Types, name: string, from: From): { path?: string; text: string } {
  // A name off the page: none that leads out of the folder.
  const known = agentNameProblem(name) === undefined || types.registry.has(name);
  const builtIn = DEFAULT_AGENTS.get(name);
  if (from === "built-in" && builtIn !== undefined && hasBuiltIn(name, types.settings.disableDefaultAgents === true)) return { text: ejectedAgentText(builtIn) };
  const path = from === "built-in" || !known ? undefined : pathOf(types, name, from);
  if (path === undefined || !types.files.files.exists(path)) throw new Error(`The profile ${name} isn't where it was. Open the list again.`);
  const text = types.files.files.read(path);
  if (text === null) throw new Error(`The file of ${name} can't be read now.`);
  return { path, text };
}

export async function whereOf(there: Reached | undefined, folder: string, name: string, context: unknown): Promise<{ has: From[]; held?: "no" | "asks" }> {
  const types = await typesIn(there, folder, context);
  if ("refusal" in types) throw new Error(types.refusal);
  const { files, word, settings, registry } = types;
  const known = agentNameProblem(name) === undefined || registry.has(name);
  const kept = !known ? [] : (["project", "workspace", "personal"] as const).filter((from) => (folder !== "" || from === "personal") && files.files.exists(pathOf(types, name, from)));
  const has: From[] = [...kept, ...(hasBuiltIn(name, settings.disableDefaultAgents === true) ? (["built-in"] as const) : [])];
  return { has, ...(files.withheld === undefined ? {} : { held: word === "unknown" ? "asks" : "no" }) };
}

/** `text` with `change` made, or undefined: the file goes. A model picked on the page in the words the person's files use. */
function changed(text: string, change: AgentChange, models: HostModels): string | undefined {
  if (change.turn === "gone") return undefined;
  if (change.turn === "off") return disabledAgentText(text, parseFrontmatter);
  if (change.turn === "on") return enabledAgentText(text, parseFrontmatter);
  if (change.text !== undefined) return change.text;
  const { choice, noModel, thinking, models: list, ...plain } = change.fields ?? {};
  const now = agentFields(text, parseFrontmatter);
  const named = now.model === undefined ? undefined : modelSpec(now.model);
  const fields: Partial<AgentFields> = { ...plain, ...(thinking === undefined ? {} : { thinking }) };
  if (noModel) fields.model = "";
  else if (choice !== undefined) fields.model = wordsOf(choice, models);
  // "provider/model:high" says the level twice once it has a line of its own.
  else if (thinking !== undefined && named?.thinking !== undefined) fields.model = `${named.provider}/${named.model}`;
  if (fields.model !== undefined && thinking === undefined && now.thinking === undefined && named?.thinking !== undefined) fields.thinking = named.thinking;
  const made = withAgentFields(text, fields, parseFrontmatter);
  return list === undefined ? made : withAgentModels(made, list as ModelList, parseFrontmatter);
}

function wordsOf({ provider, model }: { readonly provider: string; readonly model: string }, models: HostModels): string {
  const name = models.accountOf?.(provider);
  if (name === undefined) throw new Error("This model's provider has no name an agent file could use.");
  return `${name}/${model}`;
}

export type SaveAsked = {
  readonly name: string;
  readonly from: From | "new";
  readonly to?: "personal" | "project";
  readonly was?: string;
  readonly change: AgentChange;
};
export type Saved = { refusal?: string; changed?: true; waits?: true };

/**
 * Writes one agent file. `was` is the text the person's page was opened with: another text there now means somebody
 * changed it meanwhile, and nothing is written. The place is found here again and never taken from the page.
 */
export async function saveAgent(there: Reached | undefined, folder: string, asked: SaveAsked, by: string, models: HostModels, context: unknown): Promise<Saved> {
  const { name, from, was, change } = asked;
  const types = await typesIn(there, folder, context);
  if ("refusal" in types || there === undefined) return { refusal: "refusal" in types ? types.refusal : "This machine can't be reached now." };
  const { files, word } = types;
  const folders = agentFolders(files.agentDir, files.cwd);
  const makes = from === "new" || from === "built-in";
  const place = makes ? asked.to : from;
  if (place === undefined) return { refusal: "Say where the file goes." };
  if (place !== "personal" && folder === "") return { refusal: "This chat has no folder to keep an agent in." };

  // Said or not to be asked. A folder nobody was asked about yet is asked for by its first chat, and has to have something to ask about.
  if (place !== "personal" && word === "no") return { refusal: "This folder's own agents are turned off, or your answer about them can't be read now. Nothing was changed." };

  let text: string | undefined;
  let path: string;
  try {
    if (from === "new") {
      const problem = agentNameProblem(name);
      if (problem !== undefined) return { refusal: problem };
      path = join(folders[place], `${name}.md`);
      const { choice, noModel: _none, models: list, ...fields } = change.fields ?? {};
      text = change.text ?? newAgentText({ instructions: "", ...fields, ...(choice === undefined ? {} : { model: wordsOf(choice, models) }) }, list as ModelList | undefined);
    } else {
      const { path: kept, text: now } = fileOf(types, name, from);
      if (was !== now) return { changed: true };
      path = kept ?? join(folders[place], `${name}.md`);
      // A built-in type has no file yet: one that only turns it off keeps none of its words, so enabling it takes it away.
      text = from === "built-in" && change.turn === "off" ? DISABLED_AGENT_TEXT : changed(now, change, models);
    }
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) };
  }
  if (text === undefined && makes) return { refusal: "This profile has no file." };
  // One that was wrong before may still be turned off.
  const problem = text === undefined || change.turn !== undefined ? undefined : agentTextProblem(text, parseFrontmatter);
  if (problem !== undefined) return { refusal: problem };
  if (text !== undefined && text.length > MOST_TEXT) return { refusal: "This text is too long for an agent's file." };

  const before = makes ? undefined : was;
  if (place === "personal" && personHomeOnSlice(there.env) !== undefined) {
    // The agents' user and this server only read that folder, so root's door writes it, as the person.
    const answer = await ownersFiles()?.save({ by, name, ...(text === undefined ? {} : { text }), ...(before === undefined ? {} : { was: before }) });
    return answer ?? { refusal: "This piercloud can't write your agent files now. Nothing was changed." };
  }
  const inside = place === "personal" ? undefined : files.cwd;
  const answer = await inTurn(path, () => write(there.env as WritesEnv, path, text, before, inside, context));
  if (answer.refusal !== undefined || answer.changed || inside === undefined || !onASlice()) return answer;
  // The folder's own agents count once the person let the folder bring some, which its first chat asks for.
  const now = word === "yes" ? await folderWord(there.env, personHomeOnSlice(there.env) ?? there.home, files.cwd, context) : word;
  return now === "yes" ? answer : { waits: true };
}

/** One write of a file after the other: the second finds what the first one wrote. */
const turns = new Map<string, Promise<unknown>>();
async function inTurn<T>(path: string, act: () => Promise<T>): Promise<T> {
  const mine = (turns.get(path) ?? Promise.resolve()).then(act, act);
  turns.set(path, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(path) === mine) turns.delete(path);
  }
}

const below = (folder: string, path: string) => path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** No `text`: the file goes. `inside`: the folder a project's file must really lie in, wherever a link in it points. */
async function write(env: WritesEnv, path: string, text: string | undefined, was: string | undefined, inside: string | undefined, context: unknown): Promise<Saved> {
  const cant = (error: { message?: string; code: string }): Saved => ({ refusal: `The file couldn't be ${text === undefined ? "deleted" : "written"}: ${error.message ?? error.code}. Nothing was changed.` });
  const outside: Saved = { refusal: "This folder's agents are kept outside of it, so they can't be changed here." };
  const root = inside === undefined ? undefined : await env.canonicalPath(inside, context);
  if (root?.ok === false) return cant(root.error);
  const stays = async (each: string): Promise<boolean | undefined> => {
    const real = await env.canonicalPath(each, context);
    if (!real.ok) return real.error.code === "not_found" ? undefined : false;
    return root === undefined || below(root.value, real.value);
  };
  const folder = dirname(path);
  if (inside !== undefined) for (const each of [dirname(folder), folder, path]) if ((await stays(each)) === false) return outside;

  const now = await env.readTextFile(path, context);
  if (!now.ok && now.error.code !== "not_found" && now.error.code !== "not_directory") return cant(now.error);
  if (was === undefined && (now.ok || (await env.fileInfo(path, context)).ok)) return { refusal: "There is already a profile with this name there. Choose another name, or edit that one." };
  if (was !== undefined && (!now.ok || now.value !== was)) return { changed: true };
  if (was === undefined) {
    const made = await env.createDir(folder, { recursive: true }, context);
    if (!made.ok) return cant(made.error);
    if ((await stays(folder)) !== true) return outside;
  }
  const done = text === undefined ? await env.remove(path, { force: false }, context) : await env.writeFile(path, text, context);
  return done.ok ? {} : cant(done.error);
}

export const reachedOf = (there: { readonly env: unknown; readonly home: string } | undefined): Reached | undefined =>
  there === undefined ? undefined : { env: there.env as PersonEnv, home: there.home };
