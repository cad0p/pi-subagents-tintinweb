/**
 * own-instructions.ts — an agent whose file replaces the session's instructions (`prompt_mode: replace`), in Pi Roam.
 *
 * Such a file takes the place of the person's rules and AGENTS.md, so it runs only once the person has said yes to
 * exactly its text. The question is the host's (a card that shows the whole file); the check is here, against the
 * bytes the agent would start with.
 */
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig, Host } from "../shared/index.js";

/** What the person is asked about: the file, and its whole text as it is now. */
export type OwnInstructions = {
  readonly type: string;
  readonly file: string;
  readonly text: string;
  readonly sha256: string;
};

/** The file whose instructions an agent would have in place of the session's; none for a type that ships with the CLI. */
export function ownInstructions(type: string, config: AgentConfig, host: Host): OwnInstructions | undefined {
  if (config.promptMode !== "replace" || config.sourcePath === undefined) return undefined;
  // The host's view is one read of the machine: these are the bytes the agent's instructions were parsed from.
  const text = host.files.read(config.sourcePath) ?? "";
  return { type, file: config.sourcePath, text, sha256: createHash("sha256").update(text).digest("hex") };
}

export function notAllowedText({ type, file }: OwnInstructions): string {
  return (
    'Agent type "' + type + '" replaces this chat\'s instructions with its own file (' + file + "), and the owner of this " +
    "piercloud hasn't said yes to the file as it is now, so no agent was started. Use another type, or do the work yourself."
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
