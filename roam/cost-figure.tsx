// The page's half of cost.ts: what the agents below a conversation cost, for the figure under its message box.
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { componentOf, plugin, useHeld } from "@earendil-works/pi-roam/v1/web";
import type { ReactNode } from "react";
import { AgentsCost, type Cost } from "./contract.ts";

type CostProps = {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
  /** Draws the figure. `undefined`: not counted yet. */
  readonly children: (below: Cost | undefined) => ReactNode;
};

const READ = ["counted", "cost"] as const;
const NOTHING: Cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function WithAgents({ session, conversation, children }: CostProps) {
  const hold = useHeld(AgentsCost, { session, conversation }, READ);
  if (hold.kind === "loading") return children(undefined);
  // Who may no longer read the chat has no figure at all; an answer that failed leaves the chat's own.
  if (hold.kind !== "ready") return children(NOTHING);
  const { counted, cost } = hold.held.data;
  return children(counted ? cost : undefined);
}

/** Rendered by a piercloud's Pi Roam (its patch 0173) around the cost under the message box; elsewhere never drawn. */
export const costFigure = componentOf(plugin("pc.subagents").component<CostProps>("cost"), WithAgents);
