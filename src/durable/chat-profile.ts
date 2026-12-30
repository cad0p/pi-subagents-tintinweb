/**
 * chat-profile.ts — the profile a chat on Pi Roam runs as, kept in its store as the CLI keeps `subagents:agent` in the
 * session file.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { type AgentConfig, modelListFrom } from "../shared/index.js";
import type { HelperRow, HelperRows } from "./engine.js";
import { nextPick, type ProfilePick } from "./profile-models.js";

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

/**
 * Whether a conversation goes on as the chat it is a copy of: the Agent tool's fork and a quiet chat fork, which by its
 * contract runs on the chat's own model. A chat fork in the list of agents is a job of the host's own, and which models
 * read the chat for that is the host's to say.
 */
const keepsChatModels = ({ type, allow, quiet }: HelperRow) => type === "fork" && (allow === undefined || quiet === true);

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

/** Keeps `name` as the conversation's pick; `config` is its agent file, none for `default`. */
export async function keepPick(durable: { commit(change: (tx: Tx) => Promise<any>, context: Context): Promise<unknown> }, conversation: string, name: string, config: AgentConfig | undefined, context: Context): Promise<void> {
  await durable.commit(async (tx) => {
    if ((await tx.conversation(Number(conversation) as ConversationId)) === undefined) throw new Error("no such chat");
    const { picks } = await tx.doc(PicksDoc);
    picks[conversation] = nextPick(picks[conversation], name, config);
  }, context);
}
