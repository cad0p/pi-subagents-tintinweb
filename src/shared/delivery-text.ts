/** What SendMessage and TaskStop answer, for every host. */
import { formatTokens } from "./report.js";

/** What became of a message to an agent. `false`: nothing reached it. */
export type DeliverOutcome = "delivered" | "queued" | "resumed" | "resumedAfterCrash" | "held" | false;

/**
 * The tool answer for a `deliver` outcome. `false` is refused: nothing reached the agent. `reason` is why the
 * manager refused it (`refusalOf`), and replaces the generic causes when it is known.
 */
export function deliveryText(id: string, outcome: DeliverOutcome, reason?: string): string {
  switch (outcome) {
    case "delivered":
      return `Message sent to agent ${id}.`;
    case "queued":
      return `Message queued for agent ${id}. It is delivered once the session initializes.`;
    case "resumed":
      return `Agent ${id} had finished; resumed it with the message (fresh max_turns budget).`;
    case "resumedAfterCrash":
      return `Agent ${id} was interrupted; resumed it from its transcript with a note on what interrupted it and the message (fresh max_turns budget).`;
    case "held":
      return `Message held for agent ${id}; it is delivered when the agent's current hand-over or teardown ends.`;
    case false:
      // Not a transient state to re-try blindly: the message was never delivered, and four of the five causes are final.
      // Lead with that, and name the causes as alternatives so the text is true for every branch that returns false.
      // A known reason is more useful than the list, and every refusal route carries one.
      return reason
        ? `Nothing was delivered to agent ${id}: ${reason}`
        : `Nothing was delivered to agent ${id}: it is still settling, was stopped with its parent, or has no session left to reopen.`;
  }
}

/** What the sender reads while whoever got its message hasn't read it: `whom` works, or was stopped and stands. */
export const waitingText = (whom: string): string => `Your message waits in ${whom}: it reads it at its next step.`;

/** The main session's second line: what the agent has used so far. */
export function deliveryStateText(state: { tokens: number; toolUses: number; contextPercent?: number | null; compactions?: number }): string {
  const { tokens, toolUses, contextPercent, compactions } = state;
  const parts: string[] = [];
  if (tokens > 0) parts.push(formatTokens(tokens));
  parts.push(`${toolUses} tool ${toolUses === 1 ? "use" : "uses"}`);
  if (contextPercent != null) parts.push(`context ${Math.round(contextPercent)}% full`);
  if (compactions) parts.push(`${compactions} compaction${compactions === 1 ? "" : "s"}`);
  return `Current state: ${parts.join(" · ")}`;
}

/** The end of a report of an agent that finished before it read `messages`; "" without any. */
export function unreadText(messages: readonly string[]): string {
  if (messages.length === 0) return "";
  return `Input not delivered because the agent finished first: ${messages.map((text) => `"${text}"`).join(", ")}.`;
}

/** What an agent reads that wrote to the main session. */
export const SENT_TO_MAIN = "Message handed to the main session.";

/** The accepted outcomes, worded as the broadcast line's outcome. */
const OUTCOME_WORD: Record<Exclude<DeliverOutcome, false>, string> = {
  delivered: "delivered",
  queued: "queued",
  resumed: "resumed",
  resumedAfterCrash: "resumed",
  held: "held",
};

/**
 * Whether an agent called `name` is meant by `pattern`. `"*"` means every agent, unnamed ones too; any other pattern
 * matches whole names, case-insensitively, and `*` is its only special character. It reads a name once from left to
 * right, so a pattern full of `*` costs no more than any other.
 */
export function matchesPattern(pattern: string, name: string | undefined): boolean {
  const asked = pattern.trim();
  if (asked === "*") return true;
  if (name === undefined || name === "") return false;
  const said = name.toLowerCase();
  const [first = "", ...rest] = asked.toLowerCase().split("*");
  const last = rest.pop();
  if (last === undefined) return said === first;
  if (!said.startsWith(first)) return false;
  let at = first.length;
  for (const part of rest) {
    const found = said.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return said.length - last.length >= at && said.endsWith(last);
}

/** A pattern that reached nobody. `active` is every running or queued agent, as an address `to` accepts. */
export function noMatchText(pattern: string, active: readonly string[]): string {
  const listed = active.length > 0 ? `Running and queued agents: ${active.join(", ")}.` : "None are running or queued.";
  return `No running or queued agent matches "${pattern.trim()}". Nothing was delivered. ${listed}`;
}

/**
 * The wildcard tool answer: one line per target, and a failure only when every
 * target refused. A refusal names its own reason, so one refused target does not
 * hide the others' outcomes.
 */
export function broadcastAnswer(results: readonly { label: string; outcome: DeliverOutcome; reason?: string }[]): { text: string; isError: boolean } {
  const lines = results.map(({ label, outcome, reason }) =>
    outcome === false
      ? `- ${label}: nothing was delivered: ${reason ?? "it finished before the message arrived."}`
      : `- ${label}: ${OUTCOME_WORD[outcome]}`,
  );
  const accepted = results.filter(({ outcome }) => outcome !== false).length;
  if (accepted === 0) return { text: `Nothing was delivered:\n${lines.join("\n")}`, isError: true };
  return { text: `Sent to ${accepted} agent${accepted === 1 ? "" : "s"}:\n${lines.join("\n")}`, isError: false };
}

/** TaskStop took a running or queued agent. */
export function stopAcceptedText(agent: { label: string; id: string; owner: string }): string {
  return `Stopped "${agent.label}" (id ${agent.id}): the stop was accepted; it unwinds now and its owner, ${agent.owner}, is notified.`;
}

/** A message to a finished agent from anyone but its owner. */
export function onlyOwnerResumesText(agent: { label: string; id: string; owner: string }): string {
  return `Agent "${agent.label}" (id ${agent.id}) has finished; only its owner, ${agent.owner}, can resume it. Send your instruction to "${agent.owner}" instead.`;
}

/** TaskStop on an agent the caller did not start, directly or through one it started. */
export function notYoursToStopText(agent: { label: string; id: string; owner: string }): string {
  return `Agent "${agent.label}" (id ${agent.id}) is not in your subtree: its owner is ${agent.owner}. Nothing was stopped. Stop an agent you spawned, or one of its descendants.`;
}

/** TaskStop on the caller itself. */
export function stopYourselfText(name: string): string {
  return `"${name}" is you; TaskStop does not stop the caller. Nothing was stopped.`;
}

/** What TaskStop could have taken instead, after an address that names nothing. */
export function notStoppableText(names: readonly string[]): string {
  return names.length > 0
    ? ` Agents you can stop: ${names.join(", ")}.`
    : " Nothing in your subtree is running, queued or paused.";
}

/** TaskStop on an agent that has nothing to stop. */
export function notRunningText(agent: { label: string; id: string; status: string }): string {
  return `Agent "${agent.label}" (id ${agent.id}) is not running (status: ${agent.status}). Nothing was stopped.`;
}
