/**
 * person-files.ts — the person's own agent files and settings, read on the machine the session works at.
 *
 * WHY. Pi Roam's server leaves the agent's user: the worker (`roam/worker.ts`) runs as the Roam account, and
 * `~/.pi/agent/agents/*.md`, `subagents.json`, the folder a conversation works in and its trust belong to the PERSON on
 * the machine their Pi drives. `node:fs` there would open the server account's home, which holds none of it — and a
 * person's own agent types would disappear without a word, which is the one outcome this file exists to prevent.
 *
 * HOW. The harness hands the worker an `ExecutionEnv` for a location (`harness.env(location, context)`): a filesystem
 * and a shell on that machine. Its reads are async and return `Result`s, while the shared rules are sync and take a
 * `HostFiles` view — so this module reads the FEW paths the rules touch first (`prefetch`), then answers from that
 * snapshot. A path that is absent is `null`; a read that FAILED is one sentence in `failure()`, which the `Agent` tool
 * answers instead of starting a helper with the person's types missing.
 */
import { join } from "node:path";
import type { HostFiles } from "./host.js";
import type { EnvInfo } from "./types.js";

/** The few members of pi-env's `ExecutionEnv` this module needs (pi-durable's, as a plugin worker sees it). */
export type PersonEnv = {
  readonly cwd: string;
  readTextFile(path: string, context: unknown): Promise<{ ok: true; value: string } | { ok: false; error: { code: string; message?: string } }>;
  listDir(path: string, context: unknown): Promise<{ ok: true; value: readonly unknown[] } | { ok: false; error: { code: string; message?: string } }>;
  fileInfo(path: string, context: unknown): Promise<{ ok: true; value: { kind?: string; isDirectory?: boolean; name?: string; size?: number } } | { ok: false; error: { code: string; message?: string } }>;
  canonicalPath(path: string, context: unknown): Promise<{ ok: true; value: string } | { ok: false; error: { code: string; message?: string } }>;
  /** The machine's shell: where its own words are needed (`homeOf` asks it for `$HOME`). `timeout` is in seconds. */
  exec(
    command: string | readonly string[],
    options: { cwd?: string; timeout?: number; onOutput?: (text: string, context: unknown, info: { stream: "stdout" | "stderr" }) => void },
    context: unknown,
  ): Promise<{ ok: true; value: { exitCode: number } } | { ok: false; error: { code?: string; message?: string } }>;
};

/**
 * WHERE THE PERSON'S HOME IS, asked of the machine once and kept by the caller.
 *
 * The worker has no home of its own to trust: Pi Roam's server may run as another account, and the folder a
 * conversation works in may be a project, not a home. So the machine's own shell is asked (`printf %s "$HOME"`, as the
 * user the AGENT's tools run as), and its answer is the only one used. A machine that cannot say it is a sentence, not
 * a guess: the agent files would otherwise be read from a folder nobody chose.
 */
export async function homeOf(env: PersonEnv, context: unknown): Promise<string | { refusal: string }> {
  let out = "";
  const result = await env.exec(
    "printf %s \"$HOME\"",
    { cwd: env.cwd, timeout: 5, onOutput: (text, _context, info) => { if (info.stream === "stdout") out += text; } },
    context,
  );
  if (!result.ok) {
    return {
      refusal:
        "This chat could not ask the machine where your home is (" +
        (result.error.message ?? result.error.code ?? "the command did not answer") +
        "), so your own agent types cannot be read. No agent was started. Check that this chat's machine is reachable, then ask again.",
    };
  }
  if (result.value.exitCode !== 0 || out.trim() === "") {
    return {
      refusal:
        "This chat asked the machine where your home is and it said nothing (exit " + result.value.exitCode +
        "), so your own agent types cannot be read. No agent was started. Set HOME for the agent's user on that machine, then ask again.",
    };
  }
  return out.trim();
}

/** What `detectEnv` tells a CLI child of the folder it works in, asked of the machine: git, the branch, the platform. */
export async function envOf(env: PersonEnv, context: unknown, cwd = env.cwd): Promise<EnvInfo> {
  let out = "";
  await env.exec(
    "uname -s; git rev-parse --is-inside-work-tree && { git branch --show-current || echo unknown; }",
    { cwd, timeout: 5, onOutput: (text, _context, info) => { if (info.stream === "stdout") out += text; } },
    context,
  );
  const [platform = "", inside = "", branch = ""] = out.split("\n").map((line) => line.trim());
  const isGitRepo = inside === "true";
  return { isGitRepo, branch: isGitRepo ? branch : "", platform: platform.toLowerCase() || process.platform };
}

/** A folder's entry names, as `listDir` answers them (a `FileInfo` carries the name). */
function namesOf(value: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") out.push(entry);
    else if (entry !== null && typeof entry === "object") {
      const name = (entry as { name?: unknown }).name;
      if (typeof name === "string") out.push(name);
    }
  }
  return out;
}

/** The largest file a folder may bring where the host asks the person about folders, as Pi Roam's own reads of a folder's files. */
const MOST = 256 * 1024;

/** The text of a file a folder brings. A link to a device or a pipe never ends, so only a regular file of a sane size is opened. */
export async function readFolderFile(env: PersonEnv, path: string, context: unknown): ReturnType<PersonEnv["readTextFile"]> {
  const at = await env.canonicalPath(path, context);
  if (!at.ok) return at;
  const info = await env.fileInfo(at.value, context);
  if (!info.ok) return info;
  if (info.value.kind !== "file" || !(info.value.size !== undefined && info.value.size <= MOST))
    return { ok: false, error: { code: "invalid", message: "not a regular file of at most 256 KB" } };
  // The file that was looked at, wherever the link points by now.
  return await env.readTextFile(at.value, context);
}

/** The snapshot of the person's files one call reads, and the view the shared rules see. */
export type PersonFiles = {
  /** The agent folder the rules read (`<home>/.pi/agent`), chosen from what the machine actually holds. */
  readonly agentDir: string;
  /** The folder the conversation works in, as the machine spells it. */
  readonly cwd: string;
  /** The view the shared rules take (`Host.files`). */
  readonly files: HostFiles;
  /** What the folder brings of its own that was left out, because `options.project` said no. */
  readonly withheld?: ProjectBrings;
};

/** A folder's own agent files and settings, as paths inside it. */
export type ProjectBrings = {
  /** `.pi/agents/*.md` and `.agents/agents/*.md`, or the folder itself where it can't be listed. */
  readonly agents: readonly string[];
  /** `.pi/subagents.json`, `.pi/background-work.json` and those of `options.others`. */
  readonly settings: readonly string[];
};

/**
 * Read the person's files for one call. `env` is the machine's environment (the harness's, at this conversation's
 * location); `home` is the folder the person's `.pi` lives in, when the caller knows it better than the environment
 * does (a session setting, the release's own home). `project` is asked whether the folder's own agent files and settings
 * may count, only when it has any and before one of them is opened: they come with the folder, so a host that asks the
 * person about folders leaves them out until they said yes. Without it they count, as in the CLI. `others` names files
 * of the folder's `.pi` that another plugin reads after the same yes: they are only listed for the question, never
 * opened here. Answers `{ refusal }` when the files could not be read: the tool's sentence, not an empty registry.
 */
export async function readPersonFiles(
  env: PersonEnv,
  context: unknown,
  options: { home?: string; project?: (brings: ProjectBrings) => Promise<boolean>; others?: readonly string[] } = {},
): Promise<PersonFiles | { refusal: string }> {
  const texts = new Map<string, string | null>();
  const lists = new Map<string, string[]>();
  const dirs = new Map<string, boolean>();
  const reals = new Map<string, string>();
  let failure: { path: string; why: string } | undefined;

  /** One failed read, the first one: a person reads the FIRST thing that went wrong, not the last. */
  const failed = (path: string, error: { code: string; message?: string }) => {
    if (error.code === "not_found" || error.code === "not_directory") return;
    failure ??= { path, why: error.message ?? error.code };
  };

  const readText = async (path: string): Promise<string | null> => {
    if (texts.has(path)) return texts.get(path) ?? null;
    const result = await env.readTextFile(path, context);
    if (!result.ok) {
      failed(path, result.error);
      texts.set(path, null);
      return null;
    }
    texts.set(path, result.value);
    return result.value;
  };

  const listDir = async (path: string): Promise<string[]> => {
    if (lists.has(path)) return lists.get(path) ?? [];
    const result = await env.listDir(path, context);
    if (!result.ok) {
      failed(path, result.error);
      lists.set(path, []);
      return [];
    }
    const names = namesOf(result.value);
    lists.set(path, names);
    // It has entries, so it is a folder: the rules ask that before they read its list.
    dirs.set(path, true);
    return names;
  };

  const isDir = async (path: string): Promise<boolean> => {
    if (dirs.has(path)) return dirs.get(path) === true;
    const result = await env.fileInfo(path, context);
    const ok = result.ok && (result.value.isDirectory === true || result.value.kind === "directory" || result.value.kind === "dir");
    if (!result.ok) failed(path, result.error);
    dirs.set(path, ok);
    return ok;
  };

  const real = async (path: string): Promise<string> => {
    if (reals.has(path)) return reals.get(path) ?? path;
    const result = await env.canonicalPath(path, context);
    const answer = result.ok ? result.value : path;
    if (!result.ok) failed(path, result.error);
    reals.set(path, answer);
    return answer;
  };

  const cwd = env.cwd;
  // THE AGENT FOLDER. The person's global agent files live in their home's `.pi/agent`; the environment's own folder is
  // the conversation's, which for a person's Pi is their home and for a project is not. The caller's `home` (a session
  // setting) wins; then the environment's folder when it already holds an agent folder; then the folder itself.
  const home = options.home ?? cwd;
  // ONE SPELLING, and it is the person's: a session setting that names their home wins over the environment's folder
  // (which is the conversation's, and a conversation may work in a project). With neither, the environment's folder.
  const agentDir = join(home, ".pi", "agent");

  // THE PATHS THE RULES TOUCH, and nothing else: both agent folders (global and project), the shared `.agents` folder,
  // the two settings files, and the folder itself for the cwd checks. Each list is read before its files, so a file
  // that the machine says is not there is never asked for.
  const agentsIn = async (dir: string): Promise<string[]> => {
    const paths = (await listDir(dir)).filter((entry) => entry.endsWith(".md")).map((name) => join(dir, name));
    return paths;
  };
  for (const path of await agentsIn(join(agentDir, "agents"))) await readText(path);
  await readText(join(agentDir, "subagents.json"));
  // How often an agent reports: a file that can't be read leaves the default, as in the CLI, and stops no agent.
  const before = failure;
  await readText(join(agentDir, "background-work.json"));
  failure = before;
  await isDir(cwd);
  await real(cwd);

  // THE FOLDER'S OWN, after the person's: left out, nothing of it may count, nor stop an agent because it can't be read.
  // What it brings is known from names alone, and nothing of it is opened before the answer.
  const own = failure;
  const asks = options.project;
  const folders = [join(cwd, ".pi", "agents"), join(cwd, ".agents", "agents")];
  const agents: string[] = [];
  const closed: string[] = [];
  for (const dir of folders) {
    const known = failure;
    failure = undefined;
    agents.push(...(await agentsIn(dir)));
    if (failure !== undefined) closed.push(dir);
    failure = known ?? failure;
  }
  const settings = join(cwd, ".pi", "subagents.json");
  const policy = join(cwd, ".pi", "background-work.json");
  const preflightSettings = new Set<string>();
  let withheld: ProjectBrings | undefined;
  if (asks !== undefined) {
    const there: string[] = [];
    for (const path of [settings, policy, ...(options.others ?? []).map((name) => join(cwd, ".pi", name))]) {
      const info = await env.fileInfo(path, context);
      if (info.ok || (info.error.code !== "not_found" && info.error.code !== "not_directory")) {
        there.push(path);
        preflightSettings.add(path);
      }
    }
    const inside = (path: string) => path.slice(cwd.length).replace(/^\/+/, "");
    const brings: ProjectBrings = { agents: [...agents, ...closed].map(inside), settings: there.map(inside) };
    if ((brings.agents.length > 0 || brings.settings.length > 0) && !(await asks(brings))) withheld = brings;
  }
  if (withheld === undefined) {
    const readOwn = async (path: string): Promise<void> => {
      if (asks === undefined) return void (await readText(path));
      const result = await readFolderFile(env, path, context);
      if (!result.ok) failed(path, result.error);
      texts.set(path, result.ok ? result.value : null);
    };
    for (const path of agents) await readOwn(path);
    // Only open settings that were named before the person said yes; a new file must wait for another question.
    if (asks === undefined || preflightSettings.has(settings)) await readOwn(settings);
    const known = failure;
    if (asks === undefined || preflightSettings.has(policy)) await readOwn(policy);
    failure = known;
  } else {
    failure = own;
    for (const dir of folders) {
      lists.set(dir, []);
      dirs.set(dir, false);
    }
  }

  if (failure !== undefined) {
    return {
      refusal:
        "This chat's own agent files could not be read: `" + failure.path + "` said \"" + failure.why + "\". " +
        "No agent was started, because starting one without your agent types would run the wrong one. " +
        "Fix that file or its permissions on the machine this chat works at, then ask again.",
    };
  }

  const files: HostFiles = {
    read: (path) => texts.get(path) ?? null,
    list: (path) => lists.get(path) ?? [],
    exists: (path) => dirs.get(path) === true || lists.has(path) || (texts.get(path) ?? null) !== null,
    isDirectory: (path) => dirs.get(path) === true,
    real: (path) => reals.get(path) ?? path,
  };
  return { agentDir, cwd, files, ...(withheld === undefined ? {} : { withheld }) };
}
