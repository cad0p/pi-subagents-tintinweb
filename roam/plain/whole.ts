// An extension that an agent's file leaves out is gone for that agent whole: its tools, its text in the instructions, its
// hooks and what it wraps. Pi Roam selects extensions per conversation and has no way for a plugin to say which, so this
// does it on the session's Durable:
//
// - Before each request, tool call and hook of an agent, Durable asks which extensions its conversation has
//   (`resolveAgent`). The agent's stored choice is put right first, from its file's words and what is installed now.
// - Pi Roam writes that choice again at each change of a chat's settings. The same commit puts it back (`commit`).
import { AgentDoc } from "@earendil-works/pi-roam/v1/worker";
import { helperPartsNow, RowsDoc } from "./engine.js";

type Named = { readonly name: string };
/** What an agent's stored choice must say. */
type Choice = { readonly remove: readonly string[]; readonly tools: readonly string[] };
type State = { extensions?: string[] | { add?: string[]; remove?: string[] }; tools?: unknown };
type Tx = { doc(doc: unknown, conversation?: unknown): Promise<State> };
type Commit = (change: (tx: Tx) => unknown, ...rest: unknown[]) => Promise<unknown>;
type Installed = { installed(): readonly Named[] };
type Resolve = (conversation: unknown, installed: Installed | undefined, context: unknown) => Promise<unknown>;
type Durable = { commit: Commit; resolveAgent: Resolve; snapshot(doc: unknown, context: unknown): Promise<object | undefined> };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Writes `choice` where the conversation holds another one; what it adds by itself (a one-shot's reply) stays. */
async function put(tx: Tx, conversation: unknown, { remove, tools }: Choice): Promise<void> {
  const state = await tx.doc(AgentDoc, conversation);
  const add = Array.isArray(state.extensions) ? undefined : state.extensions?.add;
  const extensions = { ...(add === undefined ? {} : { add: [...add] }), remove: remove.filter((name) => add?.includes(name) !== true) };
  if (!same(state.extensions, extensions)) state.extensions = extensions;
  if (!same(state.tools, tools)) state.tools = [...tools];
}

const kept = new WeakSet<object>();

/** Whether this Pi Roam has the two places the rule needs. */
export const canKeepWhole = (durable: object): boolean =>
  typeof (durable as Partial<Durable>).resolveAgent === "function" && typeof (durable as Partial<Durable>).commit === "function";

/** Holds every agent of the session behind `given` to its file, once per session. */
export function keepWhole(given: object): void {
  if (kept.has(given) || !canKeepWhole(given)) return;
  kept.add(given);
  const durable = given as Durable;
  const commit = durable.commit.bind(durable);
  const resolveAgent = durable.resolveAgent.bind(durable);
  /** The agents whose file leaves something out, as they were last asked about. */
  const choices = new Map<string, { conversation: unknown; choice: Choice }>();

  durable.commit = (change, ...rest) =>
    commit(async (tx) => {
      const result = await change(tx);
      for (const { conversation, choice } of choices.values()) await put(tx, conversation, choice);
      return result;
    }, ...rest);

  durable.resolveAgent = async (conversation, installed, context) => {
    if (installed !== undefined) {
      const rows = { doc: async () => (await durable.snapshot(RowsDoc, context)) ?? { rows: {} } };
      const parts = await helperPartsNow(rows as never, conversation as never, installed as never);
      const key = String(conversation);
      if (parts === undefined || parts === null) choices.delete(key);
      else {
        const has = new Set(parts.extensions.map(({ name }) => name));
        const choice = {
          remove: installed.installed().map(({ name }) => name).filter((name) => !has.has(name)),
          tools: parts.tools.map(({ name }) => name),
        };
        if (!same(choices.get(key)?.choice, choice)) {
          choices.set(key, { conversation, choice });
          await durable.commit(() => undefined, context);
        }
      }
    }
    return resolveAgent(conversation, installed, context);
  };
}
