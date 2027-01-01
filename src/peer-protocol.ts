/**
 * peer-protocol.ts — the pure half of cross-session messaging.
 *
 * A peer address, the one verb that crosses the socket, the caps on it, and the
 * texts a sender answers with. Nothing here reads the filesystem or opens a
 * socket, so the transport asks these questions and the tests ask the same ones
 * without a listener.
 *
 * A session id is a UUIDv7 whose first eight characters are a time bucket, not
 * an address (`uuidv7()` writes the millisecond timestamp into bytes 0-5), so a
 * peer is shown by the shortest prefix that is unique among the addressable
 * peers and is always resolvable by its full id.
 */

import { notFoundText, resolveTarget, type Target, type TargetContext } from "./agent-access.js";
import { idPrefixNote } from "./agent-id.js";
import { MAIN_SENDER } from "./message-frame.js";
import { waitingText } from "./shared/delivery-text.js";
import { safeTruncate, toSingleLine } from "./shared/text-safety.js";

/** What a listener does with a frame that arrives: start a turn, park it, or refuse it. */
export type PeerInbound = "accept" | "hold" | "refuse";

/** The sender value a frame carries when the value would otherwise read `main`. */
export const SESSION_MAIN_SENDER = "session-main";

/**
 * One peer endpoint, as a sender sees it. A row exists only while its socket
 * answered a probe, so there is no `reachable` flag a caller could misread.
 */
export interface PeerRef {
  /** Full session id, or the file-name prefix of a metadata file that never parsed. */
  sessionId: string;
  /** The prefix every text prints: shortest unique among the addressable peers, never a fixed eight. */
  short: string;
  /** The session name as pi holds it, when it has one and it is not `main`. */
  name?: string;
  cwd?: string;
  pid?: number;
  startedAt?: number;
  socket?: string;
  /** Set when the metadata file did not parse: the row is listed but only its prefix is known. */
  metadataUnreadable?: boolean;
  /** The pid of the endpoint that answers for this session id, when a newer process shadowed this one. */
  supersededBy?: number;
}

/** What the roster shows above the peer lines, or why it shows none. */
export type PeerRoster =
  | { kind: "ok"; peers: readonly PeerRef[] }
  /** No endpoint is bound yet, or one just stopped: nothing to accept, nothing switched off. */
  | { kind: "idle" }
  | { kind: "off" }
  | { kind: "unsupported" }
  | { kind: "error"; reason: string };

/** The sender a request declares — the receiving session builds the frame from it. */
export interface PeerSender {
  session: string;
  name?: string;
  agent?: string;
  /** That agent's short id, which an answer is addressed to. */
  agentId?: string;
}

/** The wire's only verb. */
export interface PeerRequest {
  v: 1;
  kind: "message";
  to: string;
  /** The agent of that session it is for, by name or id; left out: its main session. An older listener ignores it. */
  toAgent?: string;
  text: string;
  from: PeerSender;
  sentAt: number;
}

/** What became of a message to an agent: `works`, it has it; else it had finished, and its main session has it. */
export interface ReachedPeerAgent {
  name: string;
  works: boolean;
}

/** One answer per connection. `waits`: whoever got the message hasn't read it yet; an older listener doesn't say. */
export type PeerResponse = { v: 1; ok: true; waits?: boolean; agent?: ReachedPeerAgent } | { v: 1; ok: false; error: string };

/** Longest request line, counted on the UTF-8 bytes of the JSON. */
export const PEER_MAX_FRAME_BYTES = 65_536;

/** Frames a sender may deliver in a minute before the receiver answers a wait. */
export const PEER_MAX_PER_MINUTE = 30;

/** One token returns every this many milliseconds. */
export const PEER_RATE_REFILL_MS = 2_000;

/** Inbound connections a listener serves at once; the next one is answered `busy`. */
export const PEER_MAX_CONNECTIONS = 8;

/** Shortest prefix a query may abbreviate a session id to. */
export const PEER_MIN_PREFIX = 4;

/** Discovery's connect probe. */
export const PEER_PROBE_TIMEOUT_MS = 200;

/** A sender's connect, and the answer it then waits for. */
export const PEER_CONNECT_TIMEOUT_MS = 500;
export const PEER_RESPONSE_TIMEOUT_MS = 3_000;

/** How long either side reads one line before giving up. */
export const PEER_IDLE_TIMEOUT_MS = 5_000;

/** The refusal a listener answers once it is past its connection cap. */
export const PEER_BUSY_ERROR = `busy: this session is handling ${PEER_MAX_CONNECTIONS} inbound connections; try again.`;

/** The refusal a listener answers once the session is tearing down. */
export const PEER_SHUTDOWN_ERROR = "refused: the session is shutting down.";

/** The refusal a listener answers under the `refuse` inbound policy. */
export const PEER_REFUSED_ERROR = "refused: this session's inbound policy is refuse.";

/** What a `session:` address answers on a platform with no endpoint. */
export const PEER_UNSUPPORTED_TEXT = "Cross-session messaging needs a Unix socket; this platform is unsupported.";

/**
 * The session-id alphabet: pi validates a caller-supplied id against it, and it is
 * what every id this transport prints is checked against. A session id is a
 * protocol field, not prose — an id outside this shape is not an id any session
 * could have, so nothing is echoed from it.
 */
export const PEER_SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The address prefix that forces the peer namespace. */
const FORCED_PREFIX = /^session:(.*)$/is;

/** Every row that can answer: reachable and not shadowed by a newer endpoint. */
export function addressablePeers(peers: readonly PeerRef[]): PeerRef[] {
  return peers.filter((peer) => peer.supersededBy === undefined);
}

/**
 * The reference a `session:` address carries, or undefined when the query is
 * not forced. Case-insensitive, and a session name may contain spaces.
 */
export function forcedPeerQuery(query: string): string | undefined {
  const match = FORCED_PREFIX.exec(query.trim());
  return match ? match[1].trim() : undefined;
}

/**
 * The shortest prefix of `sessionId`, at least `PEER_MIN_PREFIX` characters,
 * that no other addressable peer's id starts with; the full id otherwise.
 */
export function uniquePrefix(sessionId: string, peers: readonly PeerRef[]): string {
  const id = sessionId.toLowerCase();
  const others = addressablePeers(peers)
    .filter((peer) => peer.sessionId !== sessionId)
    .map((peer) => peer.sessionId.toLowerCase());
  for (let length = PEER_MIN_PREFIX; length < id.length; length += 1) {
    const prefix = id.slice(0, length);
    if (!others.some((other) => other.startsWith(prefix))) return sessionId.slice(0, length);
  }
  return sessionId;
}

/**
 * The value a frame's `from` carries: the session's name when it has one and it
 * is not `main`, else its unique prefix. A value that reads `main` anyway — a
 * session id can be just that — becomes `session-main`, so a peer can never wear
 * the owner's sender value.
 */
export function peerFromValue(sessionId: string, name: string | undefined, peers: readonly PeerRef[]): string {
  const named = name?.trim();
  const value = named !== undefined && named.length > 0 && named.toLowerCase() !== MAIN_SENDER
    ? named
    : uniquePrefix(sessionId, peers);
  return value.toLowerCase() === MAIN_SENDER ? SESSION_MAIN_SENDER : value;
}

/** What a peer match resolved to: one peer, several, or this session itself. */
export type PeerMatch = { peer: PeerRef } | { ambiguous: PeerRef[] } | { self: true };

/**
 * Resolve a query against the addressable peers in the resolver's order: an
 * exact name (never `main`, which nothing reserves), an exact session id, then
 * a unique prefix of at least `PEER_MIN_PREFIX` characters. A name or prefix
 * more than one live peer holds is ambiguous — this is the one arm that differs
 * from `resolveAgentRecord`, because pi reserves no session name.
 */
export function matchPeer(peers: readonly PeerRef[], query: string, self?: string): PeerMatch | undefined {
  const wanted = query.trim().toLowerCase();
  if (wanted.length === 0) return undefined;
  const candidates = addressablePeers(peers);
  const decide = (peer: PeerRef): PeerMatch => (self !== undefined && peer.sessionId === self ? { self: true } : { peer });
  if (wanted !== MAIN_SENDER) {
    const named = candidates.filter((peer) => peer.name?.toLowerCase() === wanted);
    if (named.length === 1) return decide(named[0]);
    if (named.length > 1) return { ambiguous: named };
  }
  const exact = candidates.find((peer) => peer.sessionId.toLowerCase() === wanted);
  if (exact) return decide(exact);
  if (wanted.length < PEER_MIN_PREFIX) return undefined;
  const prefixed = candidates.filter((peer) => peer.sessionId.toLowerCase().startsWith(wanted));
  if (prefixed.length === 0) return undefined;
  return prefixed.length === 1 ? decide(prefixed[0]) : { ambiguous: prefixed };
}

/** Longest peer-written name any text carries. */
export const PEER_MAX_NAME_CHARS = 160;

/**
 * A peer's name as any text may print it. The name comes from another process's
 * metadata or from pi's `/name`, which strips only CR/LF, so it is untrusted
 * text: control sequences and newlines are removed and the result is capped,
 * because a forged second line or a live escape sequence in a tool result is
 * exactly what the roster's own fields are sanitized against.
 */
export function peerName(peer: PeerRef): string {
  return peer.name === undefined ? "" : safeTruncate(toSingleLine(peer.name), PEER_MAX_NAME_CHARS);
}

/** A peer's id as any text may print it: the row builder validates the alphabet, and this reduces it once more. */
function peerId(peer: PeerRef): string {
  return safeTruncate(toSingleLine(peer.short), 64);
}

/** The peer's display name: its sanitized name when it has one, else its prefix. */
export function peerDisplayName(peer: PeerRef): string {
  const name = peerName(peer);
  return name.length > 0 ? name : peerId(peer);
}

/** How one peer is named inside a sentence: its sanitized name and prefix, else the prefix alone. */
export function peerLabel(peer: PeerRef): string {
  const name = peerName(peer);
  return name.length > 0 ? `${name} (${peerId(peer)})` : peerId(peer);
}

/**
 * The refusal for an address neither namespace holds. A peer sentence is only
 * worth carrying when there is a live session to name — never this session
 * itself. With nothing live, a bare address is the local miss it was before
 * peers existed, next step included, while a `session:` address keeps its own
 * namespace instead of reading as an agent this process never had.
 */
export function addressNotFoundText(query: string, peers: readonly PeerRef[], self?: string): string {
  const live = addressablePeers(peers)
    .filter((peer) => peer.sessionId !== self)
    .map(peerLabel);
  if (live.length > 0) return `No agent or pi session matches "${query.trim()}".${idPrefixNote(query)} Live pi sessions: ${live.join(", ")}. Nothing was delivered.`;
  if (forcedPeerQuery(query) !== undefined) return `No pi session matches "${query.trim()}". Nothing was delivered.`;
  return notFoundText(query.trim());
}

/** The refusal for a name or prefix two live sessions hold. */
export function ambiguousPeerText(query: string, candidates: readonly PeerRef[]): string {
  return `"${query.trim()}" matches ${candidates.length} live pi sessions: ${candidates.map(peerLabel).join(", ")}. Use more characters, or the full session id.`;
}

/** The refusal for an address that is this session. */
export function selfPeerText(query: string): string {
  return `"${query.trim()}" is this pi session; a message to yourself is not delivered.`;
}

/** The local refusal of a session that bound no endpoint. */
export function notListeningText(target: string, reason: string): string {
  return `This pi session is not listening for cross-session messages (${reason}), so nothing can be delivered to "${target}".`;
}

/**
 * What a sender is told when the peer accepted the frame: that it waits, or once it is read, that it was delivered.
 * `asked` is the agent it was for; without `reached` the answer names none, as an older version's does, or that of a
 * session which parks what comes in.
 */
export function peerDeliveredText(peer: PeerRef, { waits, agent: reached }: { waits?: boolean; agent?: ReachedPeerAgent } = {}, asked?: string): string {
  const session = `pi session "${peerDisplayName(peer)}" (${peerId(peer)})`;
  if (asked === undefined) return waits ? waitingText(session) : `Message delivered to ${session}.`;
  if (reached === undefined) {
    return `Message delivered to the main session of ${session}, not to its agent "${agentName(asked)}": it doesn't pass messages on to its agents now.`;
  }
  const name = agentName(reached.name);
  return reached.works
    ? waits ? waitingText(`agent "${name}" in ${session}`) : `Message delivered to agent "${name}" in ${session}.`
    : `Agent "${name}" in ${session} has finished and was not woken. Its main session has your message, and was told it was for "${name}".`;
}

/** An agent's name or id as any text may print it: it comes from a caller or another process. */
function agentName(name: string): string {
  return safeTruncate(toSingleLine(name), 64);
}

/** The refusal a listener answers when none of its agents, or more than one, goes by the name asked for. */
export function noPeerAgentError(asked: string): string {
  return `it has no agent "${agentName(asked)}", or more than one that matches.`;
}

/** Longest peer-written refusal the tool text carries: a peer's prose is not allowed to fill this session's context. */
export const PEER_MAX_REASON_CHARS = 300;

/** What a sender is told when the listener refused the frame, in the listener's own words — bounded and single-lined. */
export function peerRefusedText(peer: PeerRef, reason: string): string {
  const said = safeTruncate(toSingleLine(reason), PEER_MAX_REASON_CHARS);
  return `Nothing was delivered to pi session "${peerDisplayName(peer)}" (${peerId(peer)}): ${said}`;
}

/**
 * What a sender is told when nothing came back in time. The frame may already be
 * with the peer — a stopped or busy session reads it late — so this text must not
 * claim nothing was delivered, nor invite a blind resend.
 */
export function peerNoAnswerText(peer: PeerRef): string {
  return `No answer from pi session "${peerDisplayName(peer)}" (${peerId(peer)}): it did not answer in time and may already have the message. Check that session before sending again.`;
}

/** What a sender is told when the peer's socket refused the connect. */
export function peerConnectFailedText(peer: PeerRef): string {
  return `Nothing was delivered to pi session "${peerDisplayName(peer)}" (${peerId(peer)}): its socket refused the connection, so the session has probably exited. Use ListAgents to see the live sessions.`;
}

/** What a sender is told when the peer's answer was past the size cap, so it was discarded. */
export function peerOversizeReplyText(peer: PeerRef): string {
  return `The answer from pi session "${peerDisplayName(peer)}" (${peerId(peer)}) was larger than ${PEER_MAX_FRAME_BYTES} bytes and was discarded; the message may still have arrived. Check that session before sending again.`;
}

/**
 * What a sender is told when the peer answered something this session could not
 * read. The peer did receive the frame, so the text must not claim nothing was
 * delivered — an unreadable answer from another extension version is exactly the
 * case where a blind resend duplicates the message.
 */
export function peerUnreadableAnswerText(peer: PeerRef, reason: string): string {
  const why = safeTruncate(toSingleLine(reason), PEER_MAX_REASON_CHARS);
  return `The answer from pi session "${peerDisplayName(peer)}" (${peerId(peer)}) could not be read (${why}); it may already have the message. Check that session before sending again.`;
}

/** The text for one failed exchange, chosen by what the failure actually was. */
export function peerFailureText(peer: PeerRef, failure: "connect" | "no-answer" | "oversize"): string {
  if (failure === "connect") return peerConnectFailedText(peer);
  if (failure === "oversize") return peerOversizeReplyText(peer);
  return peerNoAnswerText(peer);
}

/** What a sender is told when the frame is over the cap: refused before any connection. */
export function peerOversizeText(peer: PeerRef): string {
  return `Nothing was delivered to pi session "${peerDisplayName(peer)}" (${peerId(peer)}): the message is larger than ${PEER_MAX_FRAME_BYTES} bytes.`;
}

/** One request or response, as the single line the wire carries. */
export function encodePeerLine(value: PeerRequest | PeerResponse): string {
  return `${JSON.stringify(value)}\n`;
}

/** Decoding is total: anything malformed is one named refusal, never a throw. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Whether a request is addressed to this session. The full id always is, and so
 * is any prefix of it that a caller could have been given: a peer whose metadata
 * never parsed is listed, and addressable, by its file-name prefix only, and the
 * roster prints that form. A prefix shorter than an address is not one.
 */
function isOwnAddress(to: unknown, ownSessionId: string): boolean {
  if (typeof to !== "string") return false;
  const wanted = to.trim().toLowerCase();
  const own = ownSessionId.toLowerCase();
  if (wanted === own) return true;
  return wanted.length >= PEER_MIN_PREFIX && own.startsWith(wanted);
}

/** A request the listener may act on, or the refusal text that answers it. */
export function decodePeerRequest(line: string, ownSessionId: string): { request: PeerRequest } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { error: "bad request: the line is not JSON." };
  }
  if (!isRecord(parsed)) return { error: "bad request: the line is not a JSON object." };
  if (parsed.v !== 1) return { error: "bad request: unsupported protocol version." };
  if (parsed.kind !== "message") return { error: 'bad request: the only verb is "message".' };
  const to = typeof parsed.to === "string" ? parsed.to : undefined;
  if (to === undefined || !isOwnAddress(to, ownSessionId)) {
    return { error: "bad request: the message is addressed to another session." };
  }
  if (typeof parsed.text !== "string") return { error: "bad request: text is not a string." };
  const from = parsed.from;
  if (!isRecord(from) || typeof from.session !== "string" || !PEER_SESSION_ID.test(from.session)) {
    return { error: "bad request: the sender session is not a session id." };
  }
  const name = typeof from.name === "string" && from.name.trim().length > 0 ? from.name : undefined;
  const agent = typeof from.agent === "string" && from.agent.trim().length > 0 ? from.agent : undefined;
  const agentId = typeof from.agentId === "string" && from.agentId.trim().length > 0 ? from.agentId : undefined;
  const toAgent = typeof parsed.toAgent === "string" && parsed.toAgent.trim().length > 0 ? parsed.toAgent.trim() : undefined;
  if (parsed.sentAt !== undefined && typeof parsed.sentAt !== "number") return { error: "bad request: sentAt is not a number." };
  return {
    request: {
      v: 1,
      kind: "message",
      to,
      ...(toAgent === undefined ? {} : { toAgent }),
      text: parsed.text,
      from: {
        session: from.session,
        ...(name === undefined ? {} : { name }),
        ...(agent === undefined ? {} : { agent }),
        ...(agentId === undefined ? {} : { agentId }),
      },
      sentAt: typeof parsed.sentAt === "number" ? parsed.sentAt : Date.now(),
    },
  };
}

/** A response a sender may read, or the text it reports instead of one. */
export function decodePeerResponse(line: string): { response: PeerResponse } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { error: "the peer answered something that is not JSON." };
  }
  if (!isRecord(parsed) || parsed.v !== 1) return { error: "the peer answered an unsupported protocol version." };
  if (parsed.ok === true) {
    const agent = parsed.agent;
    const reached = isRecord(agent) && typeof agent.name === "string" && typeof agent.works === "boolean"
      ? { agent: { name: agent.name, works: agent.works } }
      : {};
    return { response: { v: 1, ok: true, ...(parsed.waits === true ? { waits: true } : {}), ...reached } };
  }
  if (parsed.ok === false) {
    const error = typeof parsed.error === "string" && parsed.error.length > 0 ? parsed.error : "the peer refused without a reason.";
    return { response: { v: 1, ok: false, error } };
  }
  return { error: "the peer answered neither ok nor refused." };
}

/** What one sender's bucket allowed. */
export type PeerRateDecision = { ok: true } | { ok: false; waitSeconds: number };

/** A per-sender token bucket: a storm bound, not an adversary bound. */
export interface PeerRateLimiter {
  take(senderSessionId: string, now?: number): PeerRateDecision;
}

/**
 * `max` frames a minute per declared sender, refilled one token every
 * `refillMs`. A sender that exhausts its bucket is told how long to wait
 * instead of being dropped silently.
 */
export function createPeerRateLimiter(options: { max?: number; refillMs?: number } = {}): PeerRateLimiter {
  const max = options.max ?? PEER_MAX_PER_MINUTE;
  const refillMs = options.refillMs ?? PEER_RATE_REFILL_MS;
  const buckets = new Map<string, { tokens: number; at: number }>();
  return {
    take(senderSessionId, now = Date.now()) {
      const bucket = buckets.get(senderSessionId) ?? { tokens: max, at: now };
      const gained = Math.floor((now - bucket.at) / refillMs);
      const tokens = Math.min(max, bucket.tokens + Math.max(0, gained));
      const at = gained > 0 ? bucket.at + gained * refillMs : bucket.at;
      if (tokens <= 0) {
        buckets.set(senderSessionId, { tokens, at });
        return { ok: false, waitSeconds: Math.max(1, Math.ceil((refillMs - (now - at)) / 1000)) };
      }
      buckets.set(senderSessionId, { tokens: tokens - 1, at });
      return { ok: true };
    },
  };
}

/** What a caller's `to` resolved to: a local target, or a peer session, or an agent of it by name or id. */
export type Address = Target | { kind: "peer"; peer: PeerRef; agent?: string };

/** What a resolution reads beyond the local records: the peer snapshot, and how to refresh it. */
export interface PeerLookup {
  peers: readonly PeerRef[];
  /** One discovery pass, used only when the plain address miss falls through to the peers. */
  refresh?: () => Promise<readonly PeerRef[]>;
  /** This session's own id, so an address that is this session is refused rather than delivered to itself. */
  selfSessionId?: string;
}

/**
 * `ref` against the peers: a session, else `<session>/<agent>`, an agent of one. A session's name may contain "/", so
 * the whole is asked first, and then each place it can be cut at; two cuts that name a session are ambiguous.
 */
function matchAddress(peers: readonly PeerRef[], ref: string, self?: string): (PeerMatch & { agent?: string }) | undefined {
  const whole = matchPeer(peers, ref, self);
  if (whole !== undefined) return whole;
  const found: (PeerMatch & { agent: string })[] = [];
  for (let at = ref.indexOf("/"); at !== -1; at = ref.indexOf("/", at + 1)) {
    const agent = ref.slice(at + 1).trim();
    const match = agent.length === 0 ? undefined : matchPeer(peers, ref.slice(0, at), self);
    if (match !== undefined) found.push({ ...match, agent });
  }
  const named = found.flatMap((match) => ("peer" in match ? [match.peer] : []));
  return named.length > 1 ? { ambiguous: named } : found[0];
}

/** The address one peer match answers, or the refusal that replaces it. */
function peerAddress(match: ReturnType<typeof matchAddress>, query: string, peers: readonly PeerRef[], self?: string): Address {
  if (match === undefined) return { kind: "refused", code: "not-found", reason: addressNotFoundText(query, peers, self) };
  if ("self" in match) return { kind: "refused", code: "self", reason: selfPeerText(query) };
  if ("ambiguous" in match) return { kind: "refused", code: "ambiguous", reason: ambiguousPeerText(query, match.ambiguous) };
  return { kind: "peer", peer: match.peer, ...(match.agent === undefined ? {} : { agent: match.agent }) };
}

/**
 * Resolve a caller's `to` across both namespaces. `session:<ref>` forces the
 * peers; anything else resolves locally first, and only the plain address miss
 * falls through to a peer lookup with one discovery refresh — which is what
 * keeps `@parent`, `main` and a wildcard from being re-pointed at another
 * process.
 */
export async function resolveAddress(query: string, context: TargetContext & PeerLookup): Promise<Address> {
  const forced = forcedPeerQuery(query);
  const lookup = async (ref: string): Promise<Address> => {
    const first = matchAddress(context.peers, ref, context.selfSessionId);
    if (first !== undefined) return peerAddress(first, query, context.peers, context.selfSessionId);
    const refreshed = context.refresh ? await context.refresh() : context.peers;
    return peerAddress(matchAddress(refreshed, ref, context.selfSessionId), query, refreshed, context.selfSessionId);
  };
  if (forced !== undefined) {
    if (forced.length === 0) {
      return { kind: "refused", code: "invalid", reason: addressNotFoundText(query, context.peers, context.selfSessionId) };
    }
    return lookup(forced);
  }
  const local = resolveTarget(query, context);
  if (local.kind !== "refused" || local.code !== "not-found") return local;
  return lookup(query);
}
