/**
 * agent-name.ts — a readable name an agent can be addressed by.
 *
 * A name is validated and reserved in one place: `AgentManager.spawn`. The two
 * forms below are what every other surface prints — `agentLabel` for the label a
 * model reads, `agentRef` for an address a caller can copy into `SendMessage`'s
 * `to` — so a name is never rendered one way in a refusal and another in the roster.
 */

import { shortAgentId } from "./agent-id.js";
import { toSingleLine } from "./shared/text-safety.js";
import type { AgentRecord } from "./types.js";

/** Longest name a caller may give an agent. */
const MAX_AGENT_NAME = 64;

/** Every character a name may contain. `*` is absent, so a name is never a wildcard. */
const AGENT_NAME_CHARS = /^[A-Za-z0-9_-]+$/;

/** Names the extension reserves for the surfaces and participants that already answer to them. */
const RESERVED_AGENT_NAMES = new Set(["main", "user", "system", "team-lead"]);

/**
 * A name that could be read as an agent id or an id prefix: the three prefix
 * shapes of the 8-4-3 id grammar, down to the 4-character shortest lookup. A
 * 4-hex first group cannot prefix an id, which is why `dead-beef` is a valid
 * name while `deadbeef`, `deadbeef-12` and a full id are refused.
 */
const ID_SHAPED = /^(?:[0-9a-f]{4,8}|[0-9a-f]{8}-[0-9a-f]{0,4}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{0,3})$/;

/** The record that already holds `name`, ignoring the record `excludeId` names. Case-insensitive. */
function nameHolder(name: string, records: readonly AgentRecord[], excludeId?: string): AgentRecord | undefined {
  const wanted = name.trim().toLowerCase();
  return records.find((record) => record.id !== excludeId && record.name?.toLowerCase() === wanted);
}

/** The invalid-name refusal, stated once. */
function invalidNameText(name: string): string {
  return `Agent name "${name}" is not valid: use 1-64 letters, digits, "_" or "-", and not "main", "user", "system" or "team-lead".`;
}

/**
 * Validate a caller-supplied name and reserve it: returns the stored (trimmed)
 * form, or throws the refusal naming why. `excludeId` is the spawn's own fixed
 * id — a queued spec re-spawned after a reload is that record, so its name must
 * not collide with itself.
 */
export function assertAgentName(name: string, records: readonly AgentRecord[], excludeId?: string): string {
  const stored = name.trim();
  if (
    stored.length === 0 ||
    stored.length > MAX_AGENT_NAME ||
    !AGENT_NAME_CHARS.test(stored) ||
    RESERVED_AGENT_NAMES.has(stored.toLowerCase())
  ) {
    throw new Error(invalidNameText(stored));
  }
  if (ID_SHAPED.test(stored.toLowerCase())) {
    throw new Error(`Agent name "${stored}" looks like an agent id. Pick a name a human can read.`);
  }
  const holder = nameHolder(stored, records, excludeId);
  if (holder) {
    const description = toSingleLine(holder.description);
    throw new Error(
      `Agent name "${stored}" is already used by agent ${agentLabel(holder)} — id ${shortAgentId(holder.id)}${description ? `, "${description}"` : ""}. Pick another name, or stop that agent first.`,
    );
  }
  return stored;
}

/**
 * The uniqueness half of `assertAgentName`, without the rest of the validation:
 * the failed-spec report and a queued re-spawn ask only whether a name is still
 * free, because the name they carry was validated when its spawn was first
 * attempted. It lives here so the two can never disagree about what "taken" means.
 */
export function freeName(name: string, records: readonly AgentRecord[], excludeId?: string): boolean {
  return nameHolder(name, records, excludeId) === undefined;
}

/**
 * The label form: `audit (general-purpose)` for a named record, the bare type id
 * otherwise. It carries the id `subagent_type` takes rather than the type's display
 * name, so a model reading a refusal or a broadcast line can pass it straight back;
 * the TUI surfaces render the display name themselves.
 */
export function agentLabel(record: Pick<AgentRecord, "name" | "type">): string {
  return record.name ? `${record.name} (${record.type})` : record.type;
}

/** The address form: the name when it has one, else the short id — a value `to` accepts. */
export function agentRef(record: Pick<AgentRecord, "name" | "id">): string {
  return record.name ?? shortAgentId(record.id);
}
