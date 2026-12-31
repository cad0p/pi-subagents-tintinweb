/** agent-name.ts — which names an agent may be given, the same in every host. */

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

/** Why no agent may be called `name` (trimmed), or undefined. `isId`: the host's own ids, where they have another shape. */
export function nameRefusal(name: string, isId?: RegExp): string | undefined {
  if (name.length === 0 || name.length > MAX_AGENT_NAME || !AGENT_NAME_CHARS.test(name) || RESERVED_AGENT_NAMES.has(name.toLowerCase()))
    return `Agent name "${name}" is not valid: use 1-64 letters, digits, "_" or "-", and not "main", "user", "system" or "team-lead".`;
  if (ID_SHAPED.test(name.toLowerCase()) || isId?.test(name) === true) return `Agent name "${name}" looks like an agent id. Pick a name a human can read.`;
  return undefined;
}

/** Whether two names address the same agent: an address ignores capitals. */
export const sameName = (one: string | undefined, other: string): boolean => one?.toLowerCase() === other.trim().toLowerCase();
