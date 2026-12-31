// What the worker half asks about an agent file that replaces the session's instructions or leaves the steering rules out.

/**
 * What the engine puts to the person, and what the plugin's method is asked: which agent type, which file, the
 * fingerprint of its bytes as they are now, and why it needs a yes at all. A path with a fingerprint is a record the
 * store can hold for one file or a folder.
 */
export type NeedsAYes = {
  type: string;
  file: string;
  sha256: string;
  why: readonly ("prompt" | "steering")[];
  /** The file's own text, from the one read that was hashed: the gate has no files of its own, and a question without
   *  it cannot become a card at all. */
  text: string;
};

/** A host's own rule for such a file, in place of the approvals plugin's question. */
export type OwnFiles = {
  /** Told at each read of a chat's agent files: the folder they are in, the machine and the person's agent folder. */
  seen(folder: string, place: { env: unknown; agentDir: string }): void;
  /** Whether the agent may run; the words the model reads when it may not. */
  allowed(
    asked: NeedsAYes,
    context: unknown,
    /** Each agent's own copy of the repo, and the folder it was made from: a file in a copy is that project's. */
    copies: readonly (readonly [copy: string, from: string])[],
  ): Promise<boolean | { refusal: string }>;
};
