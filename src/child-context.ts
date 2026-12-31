/**
 * child-context.ts — marks the async context in which a subagent's session is
 * loaded and constructed.
 *
 * The extension factory runs during `loader.reload()`, so a child session that
 * loads pi-subagents re-activates it in this process. That activation must not
 * register the parent-facing tools (`Agent`, `ListAgents`,
 * `SendMessage`): its manager is empty, so an `Agent` there could only spawn
 * into a manager nobody reads. It registers the child's own nested tools instead,
 * handed over in the construction's store, so they take the extension's place in
 * the child's tool registry, as the parent-facing ones do in the main session.
 * The child also gets them as SDK custom tools, whose definitions win under the
 * same names: the activation only decides where they are listed.
 *
 * Async-context-local so concurrent top-level extension work is unaffected, and
 * so a harness that activates the extension directly (no child context) still
 * gets the parent tools.
 *
 * The store is a token that closes when the construction ends. AsyncLocalStorage
 * hands the store to every timer, promise and handle created inside `run()`, so a
 * boolean store outlives the construction: a long-lived resource first created
 * while a child loads (a timer, a worker, a stream) carries it, and a root
 * `/reload` driven from it would skip the parent tools, silently and for the rest of
 * the process. A closed token reads as root.
 *
 * The store is process-wide (a `Symbol.for` key), because the module copy that runs the construction is not
 * always the one that runs the load: a worktree-isolated child's loader has another cwd, so pi clears the
 * extension cache and re-imports this graph, and a module-local `AsyncLocalStorage` would read no store — ROOT —
 * on a perfectly normal spawn. One instance for the process makes every copy see the same construction.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

interface ChildLoad {
  open: boolean;
  /** The nested tools the child's own pi-subagents activation registers. */
  tools: readonly ToolDefinition[];
}

/** Held on `globalThis`: every module copy of this graph resolves the same construction store. */
const CHILD_CONTEXT_KEY = Symbol.for("pi-subagents:child-context");

/** The process's construction store, created on first use. */
function constructionContext(): AsyncLocalStorage<ChildLoad> {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[CHILD_CONTEXT_KEY];
  if (existing instanceof AsyncLocalStorage) return existing as AsyncLocalStorage<ChildLoad>;
  const created = new AsyncLocalStorage<ChildLoad>();
  holder[CHILD_CONTEXT_KEY] = created;
  return created;
}

/** Stack of the first read that found a closed token, for the root to report. */
let leakedRead: string | undefined;

/** True while the current async context is building a subagent session. */
export function inChildSessionContext(): boolean {
  const load = constructionContext().getStore();
  if (!load) return false;
  if (!load.open) leakedRead ??= new Error("child-session context read after its construction ended").stack ?? "";
  return load.open;
}

/**
 * The construction this async context was created in — open or closed. A load that outlived its construction still
 * carries it, which is how a publication made by such a load is told apart from a root activation's.
 */
export function childConstruction(): object | undefined {
  return constructionContext().getStore();
}

/** The nested tools of the subagent session being built, for its pi-subagents activation to register; none outside one. */
export function childSessionTools(): readonly ToolDefinition[] {
  const load = constructionContext().getStore();
  return load?.open ? load.tools : [];
}

/** The first leaked read since the last call, if any. */
export function takeLeakedChildContextRead(): string | undefined {
  const stack = leakedRead;
  leakedRead = undefined;
  return stack;
}

/**
 * Run `fn` (resource loading / session construction) as a subagent session, until it returns or settles.
 * `tools` are the nested tools the child's pi-subagents activation registers while `fn` loads it.
 */
export function runInChildSessionContext<T>(fn: () => T, tools: readonly ToolDefinition[] = []): T {
  const load: ChildLoad = { open: true, tools };
  const close = () => {
    load.open = false;
  };
  let result: T;
  try {
    result = constructionContext().run(load, fn);
  } catch (error) {
    close();
    throw error;
  }
  if (result instanceof Promise) return result.finally(close) as T;
  close();
  return result;
}
