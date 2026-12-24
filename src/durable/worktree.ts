/**
 * worktree.ts — the worktree rules (`shared/worktree.ts`) on the machine a conversation works on: each step is a git
 * command or a look at a path through that machine's environment, as the user the agent's own tools run as.
 */
import type { WorktreeInfo, WorktreeStep, WorktreeSteps } from "../shared/worktree.js";
import type { PersonEnv } from "./person-files.js";

/** What a command on the machine printed; a command that failed throws, with what it said on `stderr`. */
async function printed(env: PersonEnv, command: readonly string[], cwd: string, timeoutMs: number, context: unknown): Promise<string> {
  const said = { stdout: "", stderr: "" };
  const result = await env.exec(
    command,
    { cwd, timeout: timeoutMs / 1000, onOutput: (text, _context, info) => { said[info.stream] += text; } },
    context,
  );
  if (!result.ok) throw new Error(result.error.message ?? result.error.code ?? "the machine did not answer");
  if (result.value.exitCode !== 0)
    throw Object.assign(new Error(command[0] + " ended with " + result.value.exitCode), { stderr: said.stderr });
  return said.stdout.trim();
}

async function doStep(step: WorktreeStep, env: PersonEnv, context: unknown): Promise<string | boolean> {
  if ("exists" in step) return (await env.fileInfo(step.exists, context)).ok;
  if ("real" in step) {
    const real = await env.canonicalPath(step.real, context);
    return real.ok ? real.value : step.real;
  }
  return await printed(env, ["git", ...step.git], step.cwd, step.timeoutMs, context);
}

/** Runs a rule on the machine `env` reaches; a failed step is the rule's to handle. */
export async function runOn<T>(steps: WorktreeSteps<T>, env: PersonEnv, context: unknown): Promise<T> {
  let at = steps.next();
  while (!at.done) {
    let answer: string | boolean;
    try {
      answer = await doStep(at.value, env, context);
    } catch (error) {
      at = steps.throw(error);
      continue;
    }
    at = steps.next(answer);
  }
  return at.value;
}

/** The folder for temporary files on that machine, as `os.tmpdir()` names it there. */
export async function tmpOn(env: PersonEnv, context: unknown): Promise<string> {
  return (await printed(env, ["sh", "-c", 'printf %s "$TMPDIR"'], "/", 5000, context)) || "/tmp";
}

/**
 * A helper that waited for a place starts from the repo as it is then, as in the CLI, which makes the copy at the start:
 * its untouched copy is moved to the commit `from` is on now. It stays where it was when that fails.
 */
export function* moveToHead(worktree: WorktreeInfo, from: string): WorktreeSteps<void> {
  try {
    const head = String(yield { git: ["rev-parse", "HEAD"], cwd: from, timeoutMs: 5000 });
    if (head === worktree.baseSha) return;
    yield { git: ["checkout", "--detach", head], cwd: worktree.path, timeoutMs: 30000 };
    worktree.baseSha = head;
  } catch { /* its own commit is a good one too */ }
}
