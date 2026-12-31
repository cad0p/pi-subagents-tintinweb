/**
 * chat-profile.ts — the profile a chat on Pi Roam runs as, kept in its store as the CLI keeps `subagents:agent` in the
 * session file.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { type AgentConfig, modelListFrom } from "../shared/index.js";
import type { HelperRow, HelperRows } from "./engine.js";
import { type chatModels, nextPick, type ProfilePick } from "./profile-models.js";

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

/** Whether a conversation goes on as the chat it is a copy of: the Agent tool's fork and every chat fork. */
const keepsChatModels = ({ type }: HelperRow) => type === "fork";

/**
 * The conversation whose folder's settings count for `conversation`: an agent's own when it was started in another
 * folder, else those of who started it, up to the chat. A copy of the repo has none of its own (the CLI's configCwd).
 */
export function settledBy(rows: HelperRows, conversation: string): string {
  const seen = new Set<string>();
  let at = conversation;
  for (let row = rows[at]; row !== undefined && row.folder === undefined && !seen.has(at); row = rows[at]) {
    seen.add(at);
    at = row.parent;
  }
  return at;
}

/**
 * The list of models `conversation` goes on with, as it is now: its own, or for a copy without one that of the chat or
 * helper it is a copy of (`modelListFrom`, the CLI's rule). `picked` is what the profile picked in one brings. `of` says
 * whose it is, since an empty list is the person's own for a chat and none at all for a helper; left out, there is none.
 */
export async function modelListOf(
  rows: HelperRows,
  conversation: string,
  picked: (conversation: string) => Promise<readonly string[] | undefined>,
): Promise<{ readonly of: "chat" | "helper"; readonly models?: readonly string[] }> {
  const seen = new Set<string>();
  for (let at = conversation; ; ) {
    // Never the person's list because the chat's can't be found: whoever asked is told, and the copy stops.
    if (at === undefined || seen.has(at)) throw new Error(`the chat that ${conversation} is a copy of can't be found`);
    seen.add(at);
    const row = rows[at];
    const models = (await picked(at)) ?? row?.models;
    if (row === undefined || modelListFrom(models, keepsChatModels(row)) !== "chat")
      return { of: row === undefined ? "chat" : "helper", ...(models === undefined ? {} : { models }) };
    at = row.parent;
  }
}

/**
 * How `conversation` goes on when its model fails: with which list (none: the person's), and whether it goes round (a
 * helper's) or tries each model once (a chat's, and that of a copy a host's own job made, which has `allow`: somebody
 * waits for its answer).
 */
export async function walkOf(rows: HelperRows, conversation: string, picked: Parameters<typeof modelListOf>[2]): Promise<{ readonly rounds: boolean; readonly models?: readonly string[] }> {
  const { of, models } = await modelListOf(rows, conversation, picked);
  // `scoped_models: none` is no list for a chat, so the person's own is walked.
  return { rounds: of === "helper" && rows[conversation]?.allow === undefined, ...(of === "chat" && !models?.length ? {} : { models }) };
}

/** Whether there is a `list` and `at` isn't on it. `found` gives the models of a list; one it can't give has none. */
export async function offList(
  list: readonly string[] | undefined,
  at: { readonly provider: string; readonly modelId: string },
  found: (list: readonly string[]) => Promise<Pick<ReturnType<typeof chatModels>, "scope">>,
): Promise<boolean> {
  if (!list?.length) return false;
  const { scope } = await found(list).catch(() => ({ scope: [] }));
  return !scope.some(({ model }) => model.thing === at.provider && model.id === at.modelId);
}

/** Keeps `name` as the conversation's pick; `config` is its agent file, none for `default`. */
export async function keepPick(durable: { commit(change: (tx: Tx) => Promise<any>, context: Context): Promise<unknown> }, conversation: string, name: string, config: AgentConfig | undefined, context: Context): Promise<void> {
  await durable.commit(async (tx) => {
    if ((await tx.conversation(Number(conversation) as ConversationId)) === undefined) throw new Error("no such chat");
    const { picks } = await tx.doc(PicksDoc);
    picks[conversation] = nextPick(picks[conversation], name, config);
  }, context);
}
