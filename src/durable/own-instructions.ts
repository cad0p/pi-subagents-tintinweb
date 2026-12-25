/**
 * own-instructions.ts — an agent whose file is the person's to allow, in Pi Roam: one that replaces the session's
 * instructions (`prompt_mode: replace`), and one that takes the steering rules away.
 *
 * Such a file takes the place of the person's rules and AGENTS.md, or runs without them, so it starts only once the
 * person has said yes to exactly its bytes. The question is the host's (a card that shows the whole file); the check is
 * here, against the bytes the agent would start with.
 */
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig, Host } from "../shared/index.js";
import { dropsSteering } from "./parts.js";

/** What a file does to the person's rules: it replaces the whole prompt, or it runs without their steering rules. */
export type OwnReason = "prompt" | "steering";

/**
 * What the person is asked about: a path, the fingerprint of what is at it, and the reasons it is asked at all.
 *
 * ONE FILE TODAY, A WHOLE FOLDER LATER, the same pair either way: a recorded yes is this pair, so nothing here is
 * shaped for "one file" alone. `{ type, file, sha256, why, text }` is exactly what crosses to the host.
 *
 * THE TEXT GOES WITH IT, and the reader is why (escalation-2, 2026-12-25, the blocker): the card is raised by the
 * host's gate, which has no files of its own to read, so a question without the text throws where the gate asks how long
 * it is — and no card for any file could ever be raised. It is the SAME read that was hashed, never a second one.
 */
export type OwnQuestion = {
  readonly type: string;
  readonly file: string;
  readonly sha256: string;
  /** Both when both hold, always in this order: a stored yes matches on these words too. */
  readonly why: readonly OwnReason[];
  /** The file as it is now, from the one read that was hashed: what the card shows whole. */
  readonly text: string;
};

/** A file the person would have to be asked about and cannot be: it has no bytes to be judged by. */
export type OwnRefusal = { readonly refusal: string };

/**
 * Why this file is the person's to allow: it replaces the whole prompt, or it takes the steering rules away — which is
 * the file's own word however it says it (`dropsSteering`, src/durable/parts.ts:137: `extensions: false`, an
 * `exclude_extensions: [pi-steering]`, an `ext:` set that leaves steering out), never this file's opinion of the install.
 *
 * A FORK IS ITS CALLER: nothing of a file is added to it, and its request is the parent's over again, so it asks nothing
 * of its own (the same guard the CLI's own rule carries, engine.ts's plan-first check).
 */
export function ownReasons(config: AgentConfig): OwnReason[] {
  if (config.name === "fork") return [];
  const why: OwnReason[] = [];
  if (config.promptMode === "replace") why.push("prompt");
  if (
    dropsSteering({
      extensions: config.extensions ?? true,
      ...(config.excludeExtensions === undefined ? {} : { excludeExtensions: config.excludeExtensions }),
      ...(config.extSelectors === undefined ? {} : { extSelectors: config.extSelectors }),
      ...(config.disallowedTools === undefined ? {} : { disallowedTools: config.disallowedTools }),
      tools: null,
      spawns: true,
    })
  )
    why.push("steering");
  return why;
}

/** The file whose instructions an agent would have in place of the session's; the refusal to ask about it; or none. */
export function ownInstructions(type: string, config: AgentConfig, host: Host): OwnQuestion | OwnRefusal | undefined {
  // A type the CLI ships has no file of its own: there is nothing to show the person, and nothing to fingerprint.
  if (config.sourcePath === undefined) return undefined;
  const why = ownReasons(config);
  if (why.length === 0) return undefined;
  const file = config.sourcePath;
  // THE BYTES THE AGENT STARTS FROM: one read of the machine, the one the file's own instructions were parsed from.
  const text = host.files.read(file);
  // NEVER HASH "": a file that cannot be read has no bytes, and "" would be a fingerprint of a file no one has seen.
  if (text === null) return { refusal: unreadableText(type, file) };
  return { type, file, sha256: createHash("sha256").update(text).digest("hex"), why, text };
}

/** The card's plain words for each reason, and the refusal's: the person reads the same sentence in both places. */
const WHY_WORDS: Readonly<Record<OwnReason, string>> = {
  prompt: "it replaces the whole prompt",
  steering: "it runs without your rules",
};

const whyText = (why: readonly OwnReason[]) => why.map((one) => WHY_WORDS[one]).join(" and ");

export function notAllowedText({ type, file, why }: OwnQuestion): string {
  // WHAT IS TRUE WHEN THIS IS READ (escalation-2, 2026-12-25): the yes is not there NOW — because nobody pressed, because
  // he pressed "Don't", or because this run is a scheduled one with nobody in front of it. So the sentence says the yes is
  // missing and points at the card only as a possibility, never as a fact.
  return (
    'Agent type "' + type + '" has a file of its own (' + file + "): " + whyText(why) + ". It starts only after the owner of " +
    "this piercloud has said yes to that file as it is now, and that yes is not there, so no agent was started. If the " +
    'question is on screen, "Let it run" is the answer; otherwise ask again where he can see it, use another type, or do ' +
    "the work yourself."
  );
}

/** No store, no answer, a throw: an answer that never came is not a yes, and nothing starts on it (ROW6-DESIGN.md 14). */
export function cannotAskText({ type, file, why }: OwnQuestion): string {
  return (
    'Agent type "' + type + '" has a file of its own (' + file + "): " + whyText(why) + ". The owner of this piercloud " +
    "couldn't be asked about it just now, so no agent was started. Try again, use another type, or do the work yourself."
  );
}

/** A file that cannot be read is refused, not asked about: there are no bytes to show the person or to fingerprint. */
export function unreadableText(type: string, file: string): string {
  return (
    'Agent type "' + type + '" has a file of its own (' + file + "), and that file cannot be read now, so no agent was " +
    "started. A file like this one is asked about by its exact bytes, and there are none to ask about."
  );
}

/** Pi Roam's own prompt sections that the CLI leaves out for such an agent. An AGENTS.md is a section named by its path. */
const LEFT_OUT = new Set(["identity", "rules", "workspace_instructions", "project_context"]);

/** The request of an agent with its own instructions: those first, and the rest without the session's. */
export function withOwnInstructions(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== "system" || message.sections === undefined) return message;
    const { instructions, ...others } = message.sections;
    return {
      ...message,
      sections: {
        ...(instructions === undefined ? {} : { instructions }),
        ...Object.fromEntries(Object.entries(others).filter(([key]) => !LEFT_OUT.has(key) && !key.includes("/"))),
      },
    };
  });
}
