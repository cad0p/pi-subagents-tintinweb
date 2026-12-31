// Why a message didn't arrive, as a person reads it. Pi Roam says it to the agent, with the chat's id ("session <id> takes
// only replies: it may be written to once it wrote to you"); our engine keeps a sentence for the card. Both are English and
// stored in the chat, so the card finds the reason again and says it in the reader's language (sent-words.ts).

/** Each sentence, and the name of its words. */
const SAID = [
  // Pi Roam's own answer where every tool is called from scripts: the call never reached this one.
  [/as a direct tool call/, "fromScript"],
  [/takes only replies/, "repliesOnly"],
  [/has no agent called/, "noAgent"],
  [/no live session/, "gone"],
  [/your own session|was to the writer itself/, "toItself"],
  [/another Agent to agent network|has no Agent to agent in effect/, "closed"],
  [/no longer in effect|this tool is switched off|is not available|is switched off in Settings/, "off"],
  [/^Other chats can't be reached/, "notReachable"],
  [/^The message was empty/, "empty"],
  [/^The message named nobody/, "nobodyNamed"],
  [/^The message named no chat/, "noChatNamed"],
  [/^No such agent is working/, "noneWorks"],
  [/^There is no such agent/, "noSuchAgent"],
  [/^More than one agent/, "manyAgents"],
  [/^More than one chat/, "manyChats"],
  [/^No chat with that name/, "noOpenChat"],
  [/^The agent has ended/, "ended"],
] as const satisfies readonly (readonly [RegExp, string])[];

export type Why =
  /** The message may have arrived all the same. */
  | { readonly kind: "maybe" }
  | { readonly kind: "reason"; readonly reason: (typeof SAID)[number][1] }
  /** It has finished, and only the agent that started it can wake it. */
  | { readonly kind: "onlyOwner"; readonly owner: string }
  /** One there are no words for: as it was said, without a chat's id. */
  | { readonly kind: "said"; readonly text: string };

export function whyOf(said: string): Why {
  if (/outcome is unknown/.test(said)) return { kind: "maybe" };
  const reason = SAID.find(([pattern]) => pattern.test(said))?.[1];
  if (reason !== undefined) return { kind: "reason", reason };
  const owner = /^It has finished, and only (.+), which started it, can wake it\.$/.exec(said)?.[1];
  if (owner !== undefined) return { kind: "onlyOwner", owner };
  const text = said.replace(/^[a-z-]+: /, "").replace(/\b(session|chat) "?[0-9a-f-]{36}"?/g, "that chat");
  return { kind: "said", text: text === "" ? text : text[0]!.toUpperCase() + text.slice(1) };
}
