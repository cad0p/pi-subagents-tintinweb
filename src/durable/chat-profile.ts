/**
 * chat-profile.ts — the profile a chat on Pi Roam runs as, kept in its store as the CLI keeps `subagents:agent` in the
 * session file, and the models ctrl+p goes through, found by the CLI's own resolver.
 */
import { readFileSync } from "node:fs";
import { readProviderNaming } from "@cad0p/pi-fallback-provider/providers";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { accountsFilePath, parseAccountsJson } from "pi-accounts";
import { defaultModelPerProvider, resolveModelScopeFromModels } from "pi-cli-tools";
import { type AgentConfig, DEFAULT_PROFILE, type ModelChoice, type ModelSettings, nextModelIndex } from "../shared/index.js";

/** A conversation's pick. */
export type ProfilePick = {
  name: string;
  /** The models of the last type picked that brings a list (none: every model), in its file's words. As in the CLI a
   *  type without one leaves the list in place, and `default` goes back to the person's own (left out). */
  models?: string[];
  /** The type that list is from. */
  from?: string;
};
export type Picks = Readonly<Record<string, ProfilePick>>;

const PicksDoc = defineDoc<{ picks: Record<string, ProfilePick> }>({
  kind: "pc.subagent-profiles",
  version: 1,
  scope: "session",
  initial: () => ({ picks: {} }),
  checkpointWhen: () => true,
});

export async function readPicks(api: { snapshot(doc: any, context: Context): Promise<unknown> }, context: Context): Promise<Picks> {
  return structuredClone(((await api.snapshot(PicksDoc, context)) as { picks?: Picks } | undefined)?.picks ?? {});
}

/** The list a pick gives its chat, while the type it is from is still offered: a folder's agents go with the yes to it. */
export function pickedModels(pick: ProfilePick | undefined, types: { has(name: string): boolean }): string[] | undefined {
  return pick?.from !== undefined && types.has(pick.from) ? pick.models : undefined;
}

/** Keeps `name` as the conversation's pick; `config` is its agent file, none for `default`. */
export async function keepPick(durable: { commit(change: (tx: Tx) => Promise<any>, context: Context): Promise<unknown> }, conversation: string, name: string, config: AgentConfig | undefined, context: Context): Promise<void> {
  await durable.commit(async (tx) => {
    if ((await tx.conversation(Number(conversation) as ConversationId)) === undefined) throw new Error("no such chat");
    const { picks } = await tx.doc(PicksDoc);
    const own = config?.scopedModels;
    const last = picks[conversation];
    const list = name === DEFAULT_PROFILE ? undefined
      : Array.isArray(own) || own === false ? { models: own === false ? [] : [...own], from: name }
      : last?.models !== undefined && last.from !== undefined ? { models: [...last.models], from: last.from } : undefined;
    picks[conversation] = { name, ...list };
  }, context);
}

/** The models of one of this Pi's providers, as Pi Roam lists them. */
export type OfferedRow = { readonly provider: string; readonly models: readonly { readonly model: string; readonly name: string; readonly reasoning: boolean }[] };

/** A model by the person's name of its provider (what a pattern matches), and by Pi Roam's own id of it. */
type Here = { readonly provider: string; readonly id: string; readonly name: string; readonly thing: string; readonly reasoning: boolean };
type Entry = { readonly model: Here; readonly thinkingLevel?: string };

/** The accounts whoever set this Pi up wrote down; none on a computer of one's own. */
function accountNames(): string[] {
  try {
    return parseAccountsJson(readFileSync(accountsFilePath(), "utf8")).flatMap(({ order, accounts }) => [...order, ...accounts.map(({ id }) => id)]);
  } catch {
    return [];
  }
}

/** `rows` in the CLI's order: its built-in providers by name, then the person's further accounts. */
function modelsHere(rows: readonly OfferedRow[], patterns: readonly string[], workerDir: string): Here[] {
  const builtIn = (name: string) => Object.hasOwn(defaultModelPerProvider, name);
  const accounts = accountNames();
  const written = patterns.map((pattern) => pattern.split("/")[0]!);
  const naming = readProviderNaming(workerDir, [...new Set([...accounts, ...written, ...Object.keys(defaultModelPerProvider)])]);
  const place = (name: string) => (accounts.includes(name) ? accounts.indexOf(name) : accounts.length);
  return rows
    .map((row) => ({ row, name: naming.nameOf(row.provider) ?? row.provider }))
    .sort((a, b) => Number(builtIn(b.name)) - Number(builtIn(a.name)) || (builtIn(a.name) ? 0 : place(a.name) - place(b.name)) || (a.name < b.name ? -1 : 1))
    .flatMap(({ row, name }) => row.models.map((each) => ({ provider: name, id: each.model, name: each.name, thing: row.provider, reasoning: each.reasoning })));
}

/** A chat's list of models, in order: `scope` is empty when it has no list, or when nothing of it is here. */
export function chatModels(patterns: readonly string[], rows: readonly OfferedRow[], workerDir: string): { readonly scope: readonly Entry[]; readonly all: readonly Here[] } {
  const all = modelsHere(rows, patterns, workerDir);
  return { scope: patterns.length === 0 ? [] : resolveModelScopeFromModels([...patterns], all as never[]).scopedModels as unknown as Entry[], all };
}

export type Stepped = { readonly choice: ModelChoice; readonly said: string } | { readonly said: string };

/** ctrl+p (and back) from `now`, with the CLI's level for the model it comes to and the CLI's words. */
export function stepModel(models: ReturnType<typeof chatModels>, now: ModelChoice | null, back: boolean, settings: ModelSettings): Stepped {
  const entries: readonly Entry[] = models.scope.length > 0 ? models.scope : models.all.map((model) => ({ model }));
  const at = entries.findIndex(({ model }) => model.thing === now?.provider && model.id === now.model);
  const next = nextModelIndex(at, entries.length, back ? "backward" : "forward");
  if (next === undefined) return { said: models.scope.length > 0 ? "Only one model in scope" : "Only one model available" };
  const { model, thinkingLevel } = entries[next]!;
  const thinking = thinkingLevel ?? settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] ?? settings.defaultThinkingLevel ?? now?.thinking ?? "medium";
  return {
    choice: { provider: model.thing, model: model.id, thinking },
    said: `Switched to ${model.name || model.id}${model.reasoning && thinking !== "off" ? ` (thinking: ${thinking})` : ""}`,
  };
}
