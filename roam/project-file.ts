// ONE FILE OF A PROJECT, WRITTEN WHOLE OR NOT AT ALL, on whichever machine it is (pi-env). Used here for agent files and by
// pc-tenant's pc-approvals for a project's settings. The words for each answer are the caller's.
//
// The new text is written beside the file and takes its place at the end: an agent file that is cut short has lost its
// limits, and an agent may start from it at any moment. It keeps the old file's mode.
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

type Failed = { readonly code: string; readonly message?: string };
type Result<T> = { ok: true; value: T } | { ok: false; error: Failed };
type Done = { ok: true } | { ok: false; error: Failed };
/** What of pi-env's environment this needs. */
export type FileEnv = {
  readTextFile(path: string, context: unknown): Promise<Result<string>>;
  fileInfo(path: string, context: unknown): Promise<Result<unknown>>;
  canonicalPath(path: string, context: unknown): Promise<Result<string>>;
  writeFile(path: string, content: string, context: unknown): Promise<Done>;
  flushFile(path: string, context: unknown): Promise<Done>;
  /** An older pi-env hasn't it. */
  flushDir?(path: string, context: unknown): Promise<Done>;
  exec(command: readonly string[], options: { timeout: number }, context: unknown): Promise<{ ok: true; value: { readonly exitCode: number } } | { ok: false }>;
  renameFile(from: string, to: string, context: unknown): Promise<Done>;
  remove(path: string, options: { force: boolean }, context: unknown): Promise<Done>;
  createDir(path: string, options: { recursive: true }, context: unknown): Promise<Done>;
};
/** No `text`: the file goes. No `was`: it is new. `inside`: the folder it must really lie in, wherever a link leads. */
export type Put = { readonly text?: string | undefined; readonly was?: string | undefined; readonly inside?: string | undefined };
/**
 * After "changed", "exists", "outside" and "failed" nothing was changed. "done" with `unconfirmed`: it was, but the disk
 * didn't confirm it. "unsure": the answer to the last step didn't come, or, with `left`, a file that was not the one to
 * delete couldn't be given its name back and has this one now.
 */
export type PutAnswer =
  | { readonly is: "done"; readonly unconfirmed?: true }
  | { readonly is: "changed" | "exists" | "outside" }
  | { readonly is: "unsure"; readonly left?: string }
  | { readonly is: "failed"; readonly why: string };

const turns = new Map<string, Promise<unknown>>();

/** One write of a file after the other: the second finds what the first one wrote. */
export async function putFile(env: FileEnv, path: string, put: Put, context: unknown): Promise<PutAnswer> {
  const act = () => write(env, path, put, context);
  const mine = (turns.get(path) ?? Promise.resolve()).then(act, act);
  turns.set(path, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(path) === mine) turns.delete(path);
  }
}

// pi-env has no file modes. Linux's stat, then the Mac's. A machine without a shell (Windows) has no modes to keep.
const SAME_MODE = 'mode=$(stat -c %a -- "$1" 2>/dev/null || stat -f %Lp -- "$1") && chmod "$mode" "$2"';

const missing = ({ code }: Failed) => code === "not_found" || code === "not_directory";
const failed = ({ message, code }: Failed): PutAnswer => ({ is: "failed", why: message ?? code });
const below = (folder: string, path: string) => path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

async function write(env: FileEnv, path: string, { text, was, inside }: Put, context: unknown): Promise<PutAnswer> {
  const root = inside === undefined ? undefined : await env.canonicalPath(inside, context);
  if (root?.ok === false) return failed(root.error);
  const stays = async (each: string): Promise<boolean | undefined> => {
    const real = await env.canonicalPath(each, context);
    if (!real.ok) return real.error.code === "not_found" ? undefined : false;
    return root === undefined || real.value === root.value || below(root.value, real.value);
  };
  /** Why what is there now may not be written over; nothing when it may. */
  const other = async (): Promise<PutAnswer | undefined> => {
    const now = await env.readTextFile(path, context);
    if (!now.ok && !missing(now.error)) return failed(now.error);
    if (was === undefined) return now.ok || (await env.fileInfo(path, context)).ok ? { is: "exists" } : undefined;
    return now.ok && now.value === was ? undefined : { is: "changed" };
  };
  /** After the step that changes the file failed, which a lost answer looks like too: what is there now says whether it was done. */
  const seen = async (error: Failed): Promise<PutAnswer> => {
    const now = await env.readTextFile(path, context);
    if (now.ok ? now.value === text : text === undefined && missing(now.error)) return { is: "done" };
    return (now.ok ? now.value === was : was === undefined && missing(now.error)) ? failed(error) : { is: "unsure" };
  };
  /** A name reaches the disk with its folder. An older pi-env can't say whether it did. */
  const done = async (changed: string): Promise<PutAnswer> => {
    const flushed = await env.flushDir?.(changed, context);
    return flushed?.ok === false && flushed.error.code !== "not_supported" ? { is: "done", unconfirmed: true } : { is: "done" };
  };

  const folder = dirname(path);
  if (inside !== undefined) for (const each of [dirname(folder), folder, path]) if ((await stays(each)) === false) return { is: "outside" };
  const kept = await other();
  if (kept !== undefined) return kept;
  if (was === undefined) {
    const made = await env.createDir(folder, { recursive: true }, context);
    if (!made.ok) return failed(made.error);
    if ((await stays(folder)) !== true) return { is: "outside" };
  }
  if (text === undefined) {
    // Somebody may have saved meanwhile, or put a link in the place of a folder. So the file first gets a name that nobody
    // else knows, in its own folder, and goes only if it is the one that was shown.
    const aside = join(folder, `.${randomUUID()}.old`);
    const back = async (answer: PutAnswer): Promise<PutAnswer> => {
      const taken = await env.fileInfo(path, context);
      const put = !taken.ok && missing(taken.error) && (await env.renameFile(aside, path, context)).ok;
      return put ? answer : { is: "unsure", left: aside };
    };
    const moved = await env.renameFile(path, aside, context);
    if (!moved.ok && !(await env.fileInfo(aside, context)).ok) return seen(moved.error);
    if ((await stays(aside)) !== true) return back({ is: "outside" });
    const shown = await env.readTextFile(aside, context);
    if (!shown.ok) return back(failed(shown.error));
    if (shown.value !== was) return back({ is: "changed" });
    const gone = await env.remove(aside, { force: false }, context);
    if (!gone.ok) {
      const still = await env.fileInfo(aside, context);
      if (still.ok) return back(failed(gone.error));
      if (!missing(still.error)) return { is: "unsure", left: aside };
    }
    return done(folder);
  }

  // One that is a link in the folder leads to the file that is changed; the link stays.
  const real = await env.canonicalPath(path, context);
  if (!real.ok && !missing(real.error)) return failed(real.error);
  const file = real.ok ? real.value : path;
  const beside = join(dirname(file), `.${randomUUID()}.new`);
  const without = async (answer: PutAnswer) => {
    await env.remove(beside, { force: true }, context);
    return answer;
  };
  for (const step of [() => env.writeFile(beside, text, context), () => env.flushFile(beside, context)]) {
    const made = await step();
    if (!made.ok) return without(failed(made.error));
  }
  if (real.ok) {
    const same = await env.exec(["sh", "-c", SAME_MODE, "sh", file, beside], { timeout: 10 }, context);
    if (same.ok && same.value.exitCode !== 0) return without({ is: "failed", why: "its access rights couldn't be kept" });
  }
  // Somebody may have saved meanwhile, or put a link in the place of a folder.
  const meanwhile: PutAnswer | undefined = (await stays(beside)) === true ? await other() : { is: "outside" };
  if (meanwhile !== undefined) return without(meanwhile);
  const put = await env.renameFile(beside, file, context);
  if (!put.ok) return without(await seen(put.error));
  return done(dirname(file));
}
