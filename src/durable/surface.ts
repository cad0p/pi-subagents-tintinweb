/**
 * surface.ts — the parts of the CLI's four tools that are only words and arithmetic: which agent an address names, how
 * a roster line reads, what a spawn answers, what a name may be. The engine in `engine.ts` decides what to do; this
 * file decides only what the model is told, so the sentences match the CLI's (`src/agent-access.ts`,
 * `src/agent-roster.ts`, `src/agent-name.ts`) without a second copy drifting.
 *
 * A `Record` here is one agent as this host knows it: its conversation, its name, who started it and what it is doing.
 */
import { stopYourselfText } from "../shared/delivery-text.js";
import { MIN_AGENT_ID_PREFIX, queuedInBackgroundText } from "../shared/tool-texts.js";

/** What an agent is doing, or how its last run ended: the CLI's statuses. */
export type RunState = "running" | "queued" | "completed" | "error" | "stopped";

/** One agent, as this host knows it. */
export type Record_ = {
  readonly conversation: string;
  readonly name: string;
  readonly parent?: string;
  readonly archived?: boolean;
  readonly run?: RunState;
  readonly type?: string;
  readonly description?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly tool?: string;
  readonly last?: string;
};

/** A name may never look like an id, nor take one of the special addresses (the CLI's `assertAgentName`). */
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(["main", "user", "system", "team-lead"]);

/** Why `name` cannot address an agent, or undefined when it can. The CLI's two sentences, word for word. */
export function nameRefusal(name: string): string | undefined {
  if (!NAME.test(name) || RESERVED.has(name.toLowerCase()))
    return `Agent name "${name}" is not valid: use 1-64 letters, digits, "_" or "-", and not "main", "user", "system" or "team-lead".`;
  if (/^\d{4,}$/.test(name) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name))
    return `Agent name "${name}" looks like an agent id. Pick a name a human can read.`;
  return undefined;
}

/** What an address resolved to, or the sentence refusing it. */
export type Addressed =
  | { readonly kind: "agent"; readonly record: Record_ }
  | { readonly kind: "main" }
  | { readonly kind: "parent"; readonly record: Record_ }
  | { readonly kind: "wildcard"; readonly records: readonly Record_[] }
  | { readonly kind: "session"; readonly query: string }
  | { readonly kind: "refused"; readonly message: string };

/** The longest id prefix an address may use before it needs more characters. */
export const shortIdNote = "An id prefix needs at least 4 characters.";

/** The agents an address may name: the caller's own, and (for main) everything it can see. */
function addressable(me: string, records: readonly Record_[]) {
  return records.filter((record) => record.archived !== true && record.conversation !== me);
}

/**
 * Resolve a `SendMessage` `to` value locally, in the CLI's order: empty; a wildcard; `@parent`; `main`; a name; an
 * exact id; a unique id prefix of at least four characters; the caller itself. A `session:` address is not local: it
 * comes back as `session`, for the engine to deliver to another chat.
 */
export function resolveAddress(
  query: string,
  me: string,
  parent: string | undefined,
  records: readonly Record_[],
  doing: "delivered" | "stopped" = "delivered",
): Addressed {
  const asked = query.trim();
  if (asked === "") return { kind: "refused", message: 'The "to" field is empty; name an agent by name, id or wildcard.' };

  const forced = /^session:(.*)$/is.exec(asked);
  if (forced !== null) return { kind: "session", query: (forced[1] ?? "").trim() };

  const mine = addressable(me, records);

  if (asked.includes("*")) {
    const pattern = new RegExp(`^${asked.toLowerCase().split("*").map(escapeRegExp).join(".*")}$`);
    const matched = mine.filter((record) => {
      if (record.run !== "running" && record.run !== "queued") return false;
      if (asked === "*") return true;
      return record.name !== "" && pattern.test(record.name.toLowerCase());
    });
    if (matched.length === 0) {
      const live = mine.filter((record) => record.run === "running" || record.run === "queued");
      return {
        kind: "refused",
        message: `No running or queued agent matches "${asked}". Nothing was delivered. ` +
          (live.length === 0 ? "None are running or queued." : `Running and queued agents: ${live.map(labelOf).join(", ")}.`),
      };
    }
    return { kind: "wildcard", records: matched };
  }

  if (asked.toLowerCase() === "@parent") {
    if (parent !== undefined) {
      const record = records.find((one) => one.conversation === parent);
      return record === undefined ? { kind: "main" } : { kind: "parent", record };
    }
    return { kind: "refused", message: 'The main session has no parent. Address an agent by name or id, or use "*".' };
  }

  if (asked.toLowerCase() === "main") {
    if (parent === undefined)
      return { kind: "refused", message: 'You are main; the message was not delivered. Address an agent by name or id, or use "*".' };
    return { kind: "main" };
  }

  const byName = mine.find((record) => record.name.toLowerCase() === asked.toLowerCase());
  if (byName !== undefined) return { kind: "agent", record: byName };
  const byId = mine.find((record) => record.conversation === asked);
  if (byId !== undefined) return { kind: "agent", record: byId };
  if (asked.length < MIN_AGENT_ID_PREFIX && /^\d+$/.test(asked)) return { kind: "refused", message: `${notFoundText(asked, doing)} ${shortIdNote}` };
  const prefixed = mine.filter((record) => record.conversation.startsWith(asked.toLowerCase()) || record.conversation.startsWith(asked));
  if (prefixed.length === 1) return { kind: "agent", record: prefixed[0]! };
  if (prefixed.length > 1)
    return {
      kind: "refused",
      message: `Agent id "${asked}" matches ${prefixed.length} agents: ${prefixed.map(labelOf).join(", ")}. Use more characters.`,
    };

  const self = records.find((record) => record.conversation === me);
  if (self !== undefined && (self.name.toLowerCase() === asked.toLowerCase() || self.conversation === asked))
    return {
      kind: "refused",
      message:
        doing === "stopped"
          ? stopYourselfText(self.name || self.conversation)
          : `"${self.name || self.conversation}" is you; a message to yourself is not delivered.`,
    };

  return { kind: "refused", message: notFoundText(asked, doing) };
}

/** The CLI's not-found sentence, for this host: no eviction, and no "start a new Agent" that only the CLI needs. */
export function notFoundText(query: string, doing: "delivered" | "stopped" = "delivered"): string {
  return `No agent "${query}" exists in this host: it was archived or removed, or the process that owned it exited. Nothing was ${doing}.`;
}

/** Whoever started a record, in a form the caller can copy into `to`. */
export function ownerOf(record: Record_, records: readonly Record_[]): string {
  const owner = records.find((one) => one.conversation === record.parent);
  return owner === undefined ? "main" : owner.name || owner.conversation;
}

/** How an answer names one agent: `name (type)`. */
export function agentLabelOf({ name, type, conversation }: Record_): string {
  if (type === undefined) return name || conversation;
  return name === "" ? type : `${name} (${type})`;
}

/** Whether a record is one `me` started, or one of those started. The chat itself started them all. */
export function startedBy(me: string, record: Record_, records: readonly Record_[]): boolean {
  if (!records.some((one) => one.conversation === me)) return true;
  for (let at: Record_ | undefined = record; at !== undefined; at = records.find((one) => one.conversation === at?.parent))
    if (at.parent === me) return true;
  return false;
}

/** `"name" (id)`, or the id when it has no name. */
export function labelOf(record: Pick<Record_, "conversation" | "name">): string {
  return record.name === "" ? record.conversation : `"${record.name}" (${record.conversation})`;
}

/** How long a record has been going, as the roster prints it: seconds, minutes and hours alike. */
export function elapsedText(record: Record_, now: number): string {
  const from = record.startedAt;
  if (from === undefined) return "-";
  const until = record.endedAt ?? now;
  const seconds = Math.max(0, Math.round((until - from) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** One roster line, the CLI's `rosterLine` word for word: the fields a person reads before interrupting anyone. */
export function rosterLine(record: Record_, records: readonly Record_[], now: number): string {
  return [
    `Name: ${record.name === "" ? "-" : record.name}`,
    `Id: ${record.conversation}`,
    `Owner: ${ownerOf(record, records)}`,
    `Type: ${record.type ?? "-"}`,
    `Status: ${record.run ?? "completed"}`,
    `Elapsed: ${elapsedText(record, now)}`,
    `Tool: ${record.tool ?? "-"}`,
    `Last: ${record.last ?? record.description ?? "-"}`,
  ].join(" | ");
}

/** The roster: newest first, one line each, or the CLI's empty line. */
export function rosterText(records: readonly Record_[], now: number): string {
  if (records.length === 0) return "No agents in this process.";
  return [...records]
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .map((record) => rosterLine(record, records, now))
    .join("\n");
}

/** What a spawn answers: the CLI's lines, with `Position` added only when the agent waits for a place. */
export function spawnResultText(args: {
  id: string;
  name?: string;
  type: string;
  description: string;
  nested: boolean;
  queued: boolean;
  maxConcurrent: number;
}): string {
  const lines = [
    args.nested
      ? `Nested agent ${args.queued ? "queued" : "started"} in background.`
      : `Agent ${args.queued ? "queued" : "started"} in background.`,
    `Agent ID: ${args.id}`,
    ...(args.name === undefined || args.name === "" ? [] : [`Name: ${args.name}`]),
    `Type: ${args.type}`,
    `Description: ${args.description}`,
  ];
  if (args.queued) lines.push(queuedInBackgroundText(args.maxConcurrent));
  lines.push(
    args.nested
      ? "Use ListAgents to see what is still running, or SendMessage to message one. Do not duplicate its work."
      : "Use ListAgents to see what is still running, or SendMessage to message one. Do not duplicate its work.",
  );
  return lines.join("\n");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
