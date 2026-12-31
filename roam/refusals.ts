// Why a message to another chat didn't arrive, as a person reads it. Pi Roam says it to the agent, with the chat's id
// ("session <id> takes only replies: it may be written to once it wrote to you").

const SAID: readonly (readonly [RegExp, string])[] = [
  // Pi Roam's own answer where every tool is called from scripts: the call never reached this one.
  [/as a direct tool call/, "The agent has to send it from a script, and Pi told it so."],
  [/takes only replies/, "That chat takes only replies."],
  [/has no agent called/, "That chat has no such agent."],
  [/no live session/, "That chat is gone."],
  [/your own session/, "The message was to this chat itself."],
  [/another Agent to agent network|has no Agent to agent in effect/, "That chat takes no messages from this one."],
  [/no longer in effect|this tool is switched off|is not available/, "Writing to other chats is switched off in Settings."],
];

/** `unknown`: the message may have arrived all the same. */
export function inWords(said: string): { readonly why: string; readonly unknown?: true } {
  if (/outcome is unknown/.test(said)) return { why: "It isn't known whether it arrived.", unknown: true };
  const why = SAID.find(([pattern]) => pattern.test(said))?.[1] ?? said.replace(/^[a-z-]+: /, "").replace(/\b(session|chat) "?[0-9a-f-]{36}"?/g, "that chat");
  return { why: why === "" ? why : why[0]!.toUpperCase() + why.slice(1) };
}
