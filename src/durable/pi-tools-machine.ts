/**
 * pi-tools-machine.ts — what Pi's grep, find and ls import of Node (`fs`, `child_process`, `os`) and of the CLI's
 * program finder, on the machine of the chat whose call runs (`onMachine`). `scripts/build-durable.mjs` puts it in
 * their place. Only what they use is here.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Context } from "@earendil-works/chord/context";
import type { MachineFiles } from "../shared/index.js";

type Kind = "file" | "directory" | "symlink";
type Answer<T> = { ok: true; value: T } | { ok: false; error: { code: string; message?: string } };

/** What of a chat's environment (pi-durable's `ExecutionEnv`) is used here. */
export type Machine = {
  readonly id: string;
  readonly cwd: string;
  fileInfo(path: string, context: Context): Promise<Answer<{ kind: Kind }>>;
  listDir(path: string, context: Context): Promise<Answer<{ name: string; kind: Kind }[]>>;
  canonicalPath(path: string, context: Context): Promise<Answer<string>>;
  exec(
    command: string | readonly string[],
    options: { cwd?: string; onOutput?: (text: string, context: Context, info: { stream: "stdout" | "stderr" }) => void },
    context: Context,
  ): Promise<Answer<{ exitCode: number }>>;
};

/** `files`: for the calls that don't wait (`readOn`'s view), which the list of trusted folders makes. */
type Call = { env: Machine; home: string; context: Context; files?: MachineFiles };

const calls = new AsyncLocalStorage<Call & { kinds: Map<string, Kind> }>();

/** Runs `work`, a call of one of the tools, with the machine in `call` under it. */
export const onMachine = <T>(call: Call, work: () => T): T => calls.run({ ...call, kinds: new Map() }, work);

const here = () => {
  const call = calls.getStore();
  if (call === undefined) throw new Error("pi-tools: called outside a tool");
  return call;
};

const CODES: Record<string, [code: string, words: string]> = {
  not_found: ["ENOENT", "no such file or directory"],
  not_directory: ["ENOTDIR", "not a directory"],
  permission_denied: ["EACCES", "permission denied"],
};

const unanswered = (code: string, words: string, what: string, path: string) =>
  Object.assign(new Error(`${code}: ${words}, ${what} '${path}'`), { code });

/** The value, or Node's error for what went wrong. */
function unwrap<T>(answer: Answer<T>, what: string, path: string): T {
  if (answer.ok) return answer.value;
  const { code, message } = answer.error;
  const [node, words] = CODES[code] ?? [code, message ?? code];
  throw unanswered(node, words, what, path);
}

const statsOf = (kind: Kind) => ({ isDirectory: () => kind === "directory" });

export async function lstat(path: string) {
  const { env, context } = here();
  return statsOf(unwrap(await env.fileInfo(path, context), "lstat", path).kind);
}

export async function stat(path: string) {
  const { env, context, kinds } = here();
  const kind = kinds.get(path) ?? unwrap(await env.fileInfo(path, context), "stat", path).kind;
  if (kind !== "symlink") return statsOf(kind);
  const real = unwrap(await env.canonicalPath(path, context), "stat", path);
  return statsOf(unwrap(await env.fileInfo(real, context), "stat", path).kind);
}

export const access = async (path: string): Promise<void> => void (await stat(path));

export async function readdir(path: string): Promise<string[]> {
  const { env, context, kinds } = here();
  const entries = unwrap(await env.listDir(path, context), "scandir", path);
  for (const { name, kind } of entries) kinds.set(path.replace(/\/$/, "") + "/" + name, kind);
  return entries.map(({ name }) => name);
}

export const homedir = (): string => here().home;

const now = () => {
  const { files } = here();
  if (files === undefined) throw new Error("pi-tools: not on this host");
  return files;
};

export const existsSync = (path: string): boolean => now().real(path) !== undefined;

export function realpathSync(path: string): string {
  const real = now().real(path);
  if (real === undefined) throw unanswered("ENOENT", "no such file or directory", "realpath", path);
  return real;
}

export function readFileSync(path: string): string {
  const text = now().read(path);
  if (text === undefined) throw unanswered("EACCES", "can't be read", "open", path);
  return text;
}

const programs = new Map<string, string>();

/**
 * The program `fd` or `rg` where the chat works. The CLI downloads a missing one; here it has to be installed, so the
 * answer says that, and what to use until then, in place of the CLI's "could not be downloaded".
 */
export async function ensureTool(tool: "fd" | "rg"): Promise<string> {
  const { env, context } = here();
  const key = env.id + " " + tool;
  const known = programs.get(key);
  if (known !== undefined) return known;
  let out = "";
  await env.exec(
    (tool === "fd" ? ["fd", "fdfind"] : [tool]).map((name) => "command -v " + name).join(" || "),
    {
      onOutput: (text, _context, { stream }) => {
        if (stream === "stdout") out += text;
      },
    },
    context,
  );
  const found = out.trim();
  if (found === "")
    throw new Error(
      tool === "fd"
        ? "This tool needs the program fd, which isn't installed on this chat's computer. Use bash instead, with `rg --files -g '<pattern>'` or `find`."
        : "This tool needs the program ripgrep (rg), which isn't installed on this chat's computer. Use bash instead, with `grep -rn`.",
    );
  programs.set(key, found);
  return found;
}

/** A program started on the machine, as `child_process.spawn` gives one: its output, its end and `kill`. */
export function spawn(program: string, args: readonly string[], options: { cwd?: string } = {}) {
  const { env, context } = here();
  const stop = new AbortController();
  const stdout = new PassThrough();
  const stderr = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    killed: false,
    kill() {
      child.killed = true;
      stop.abort();
      return true;
    },
  });
  // The tool stops its program itself, so the call's own signal isn't passed on.
  const own: Context = {
    abortSignal: stop.signal,
    telemetry: context.telemetry,
    value: (key) => context.value(key),
    toString: () => context.toString(),
  };
  const onOutput = (text: string, _context: Context, { stream }: { stream: "stdout" | "stderr" }) =>
    void (stream === "stdout" ? stdout.write(text) : stderr.emit("data", text));
  env.exec([program, ...args], { cwd: options.cwd ?? env.cwd, onOutput }, own).then(
    (answer) => {
      if (!answer.ok && !child.killed) return child.emit("error", new Error(answer.error.message ?? answer.error.code));
      // Its last lines are read before it is over.
      stdout.once("end", () => setImmediate(() => child.emit("close", answer.ok ? answer.value.exitCode : null)));
      return stdout.end();
    },
    (error) => child.emit("error", error),
  );
  return child;
}
