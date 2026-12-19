/**
 * agent-id.ts — the one place a caller-supplied agent id becomes a record.
 *
 * An agent id is a 17-character slice of a UUID (`randomUUID().slice(0, 17)`),
 * but the id a human and a model read is the 8-character prefix the transcript
 * prints. Every surface that takes an id or a name — both `SendMessage` tools,
 * `ListAgents` callers, and the RPC verbs — resolves through here, so none of
 * them can drift into its own matching rule.
 *
 * An exact case-insensitive name is matched first, then an exact id. A name can
 * never shadow an id or a prefix: `assertAgentName` refuses an id-shaped name.
 * A prefix is ambiguous by construction
 * (two agents spawned in the same millisecond share their first characters), so
 * resolution reports the candidates instead of picking one, and the caller
 * renders that as an error. `AgentManager.getRecord` stays the exact identity
 * lookup used internally; a prefix is allowed only at the entry points.
 */

/** Shortest prefix a caller may abbreviate an agent id to. A shorter query is not a lookup. */
const MIN_AGENT_ID_PREFIX = 4;

/** The sentence a miss carries when the query was too short to be an id prefix, else "". */
export function idPrefixNote(query: string): string {
  const length = query.trim().length;
  return length > 0 && length < MIN_AGENT_ID_PREFIX ? ` An id prefix needs at least ${MIN_AGENT_ID_PREFIX} characters.` : "";
}

/** A resolved id, or the records a prefix matched. */
export type AgentResolution<T> = { record: T } | { ambiguous: T[] };

/** The id a human and a model read: the 8-character prefix every surface prints and resolves. */
export function shortAgentId(id: string): string {
  return id.slice(0, 8);
}

/**
 * Resolve a caller-supplied name, id or prefix against `records`: an exact
 * case-insensitive name first, then an exact id, then a unique case-insensitive
 * prefix of at least `MIN_AGENT_ID_PREFIX` characters. Undefined means no record
 * matched — the caller keeps its not-found text.
 */
export function resolveAgentRecord<T extends { id: string; name?: string }>(
  records: readonly T[],
  idOrPrefix: string,
): AgentResolution<T> | undefined {
  const query = idOrPrefix.trim().toLowerCase();
  if (query.length === 0) return undefined;
  const named = records.find((record) => record.name?.toLowerCase() === query);
  if (named) return { record: named };
  const exact = records.find((record) => record.id.toLowerCase() === query);
  if (exact) return { record: exact };
  if (query.length < MIN_AGENT_ID_PREFIX) return undefined;
  const matches = records.filter((record) => record.id.toLowerCase().startsWith(query));
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? { record: matches[0] } : { ambiguous: matches };
}

/**
 * The ambiguity error: a prefix that names more than one agent is refused, never
 * guessed. Each candidate is listed by its name or short id, type and description
 * so the caller can pick one, and the last sentence says how.
 */
export function ambiguousAgentIdText(
  query: string,
  candidates: readonly { id: string; name?: string; type: string; description: string }[],
): string {
  const listed = candidates
    .map((record) => `${record.name ? `${record.name} (${shortAgentId(record.id)})` : shortAgentId(record.id)} (${record.type}${record.description ? ` — "${record.description}"` : ""})`)
    .join(", ");
  return `Agent id "${query}" matches ${candidates.length} agents: ${listed}. Use more characters.`;
}
