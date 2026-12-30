/**
 * chat-profile.ts — the profile a chat on Pi Roam runs as, kept in its store as the CLI keeps `subagents:agent` in the
 * session file.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { AgentConfig } from "../shared/index.js";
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

/** Keeps `name` as the conversation's pick; `config` is its agent file, none for `default`. */
export async function keepPick(durable: { commit(change: (tx: Tx) => Promise<any>, context: Context): Promise<unknown> }, conversation: string, name: string, config: AgentConfig | undefined, context: Context): Promise<void> {
  await durable.commit(async (tx) => {
    if ((await tx.conversation(Number(conversation) as ConversationId)) === undefined) throw new Error("no such chat");
    const { picks } = await tx.doc(PicksDoc);
    picks[conversation] = nextPick(picks[conversation], name, config);
  }, context);
}
