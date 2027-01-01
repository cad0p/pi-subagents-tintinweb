/**
 * peer-transport.ts — one Unix socket per pi session, and discovery over the
 * directory that holds them.
 *
 * Delivery inside a process needs a record AgentManager holds; a session in
 * another process has none, so this module adds the one channel that crosses the
 * boundary: a stream socket a root session binds at session_start, a metadata
 * file beside it, and a readdir-plus-connect-probe discovery that never reaps by
 * pid. Same-uid trust is the filesystem's job — the directory is 0700, so another
 * uid cannot even connect() — and the wire has one verb, message, so no privilege
 * (spawn, stop, steer, transcript) crosses it.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGENT_MESSAGE_TYPE, crossSessionFrame, MAIN_SENDER, type PeerOrigin } from "./message-frame.js";
import {
  addressablePeers,
  createPeerRateLimiter,
  decodePeerRequest,
  decodePeerResponse,
  encodePeerLine,
  noPeerAgentError,
  notListeningText,
  PEER_BUSY_ERROR,
  PEER_CONNECT_TIMEOUT_MS,
  PEER_IDLE_TIMEOUT_MS,
  PEER_MAX_CONNECTIONS,
  PEER_MAX_FRAME_BYTES,
  PEER_MAX_PER_MINUTE,
  PEER_PROBE_TIMEOUT_MS,
  PEER_REFUSED_ERROR,
  PEER_RESPONSE_TIMEOUT_MS,
  PEER_SESSION_ID,
  PEER_SHUTDOWN_ERROR,
  PEER_UNSUPPORTED_TEXT,
  type PeerInbound,
  type PeerRef,
  type PeerRequest,
  type PeerResponse,
  type PeerRoster,
  peerConnectFailedText,
  peerDeliveredText,
  peerDisplayName,
  peerFailureText,
  peerFromValue,
  peerOversizeText,
  peerRefusedText,
  peerUnreadableAnswerText,
  uniquePrefix,
} from "./peer-protocol.js";
import { steerMain } from "./unread-messages.js";

/** One endpoint's metadata file. A sender reads this and nothing else. */
interface PeerMetadata {
  v: 1;
  sessionId: string;
  name?: string;
  cwd: string;
  pid: number;
  socket: string;
  startedAt: number;
}

/** A metadata file as the directory walk found it, parsed or not. */
interface SnapshotEntry {
  metadataPath: string;
  stem: string;
  mtimeMs: number;
  metadata?: PeerMetadata;
}

/** A peer's files are removed only once nothing has written them for this long: the sweep's gate. */
const SWEEP_GRACE_MS = 5_000;

/** How long one discovery snapshot is reused. */
const CACHE_MS = 1_000;

/**
 * How long a connection refused at the cap may keep its descriptor, whatever its
 * client does. A client that never reads never sends its own FIN either, so the
 * half-closed socket would otherwise stay open for as long as the session lives —
 * and the descriptor with it.
 */
const REFUSED_LINGER_MS = 1_000;

/** The longest socket path an endpoint may take, leaving room for the platform's sun_path (108 bytes on Linux). */
const MAX_SOCKET_PATH = 100;

/**
 * The file-name stems `endpointStem` writes, and the only ones a temp file may
 * be swept by: eight characters of a session id — a uuidv7, so hex — with the pid
 * or alone, plus the two shortened fallbacks. The protocol alphabet is looser
 * than this on purpose, and a loose test here would unlink any old dotfile
 * another writer left in the directory.
 */
const ENDPOINT_STEM = /^(?:[0-9a-f]{8}(?:-\d+)?|p\d+|peer)$/;

/**
 * Where every session on this machine agrees to meet: $PI_AGENTS_DIR when set
 * (the test seam), else $XDG_RUNTIME_DIR/pi-agents, else the agent dir so
 * --agent-dir and PI_CODING_AGENT_DIR are honoured. Does not create it.
 */
export function resolvePeerDirectory(): { dir: string } | { error: string } {
  if (process.platform === "win32") return { error: "this platform is unsupported" };
  const explicit = process.env.PI_AGENTS_DIR?.trim();
  if (explicit) return { dir: explicit };
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  if (runtime) return { dir: join(runtime, "pi-agents") };
  try {
    return { dir: join(getAgentDir(), "peers") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The directory, created 0700, or why this session may not use it. */
export function ensurePeerDirectory(): { dir: string } | { error: string } {
  const resolved = resolvePeerDirectory();
  if ("error" in resolved) return resolved;
  try {
    mkdirSync(resolved.dir, { recursive: true, mode: 0o700 });
    const info = statSync(resolved.dir);
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) return { error: resolved.dir + " is not owned by this user" };
    if ((info.mode & 0o077) !== 0) return { error: resolved.dir + " is accessible by other users" };
    return { dir: resolved.dir };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** What this session's endpoint is doing, as the roster and the send refusal report it. */
type SessionState =
  | { kind: "idle" }
  | { kind: "off" }
  | { kind: "unsupported" }
  | { kind: "listening" }
  | { kind: "error"; reason: string };

let sessionState: SessionState = { kind: "idle" };

/** This session's own endpoint, set when the socket answers and cleared when it stops. */
let active: PeerRef | undefined;

/** The last discovery snapshot, for the frame's from value: no I/O on the receive path. */
let cachedPeers: readonly PeerRef[] = [];

/** The endpoint this session bound, or undefined when it has none. */
export function activePeer(): PeerRef | undefined {
  return active;
}

/** Record that peerMessaging is off: no listener, one roster line, a local refusal for a session address. */
export function notePeerMessagingOff(): void {
  sessionState = { kind: "off" };
  active = undefined;
}

/** Why this session bound no endpoint, in one clause the send refusal carries. */
function notListeningReason(): string {
  if (sessionState.kind === "off") return "peerMessaging is off";
  if (sessionState.kind === "unsupported") return "this platform is unsupported";
  if (sessionState.kind === "error") return sessionState.reason;
  return "no endpoint is bound";
}

/**
 * What one probe learned: the endpoint answered, it is certainly gone, or the
 * probe itself failed and nothing may be concluded. Only a refused connect or a
 * missing path means the peer exited — ECONNREFUSED and ENOENT are the two
 * answers a dead endpoint gives. A timeout or any other errno (running out of
 * descriptors, a permission check, a transient kernel failure) is the probing
 * process's problem, so such an endpoint is not listed as reachable and its
 * files are never swept.
 */
type ProbeResult = "alive" | "dead" | "unknown";

/** Connect and close at once: an endpoint answers, or it says why it cannot. */
function probeSocket(socketPath: string, timeoutMs = PEER_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const finish = (answer: ProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs, () => finish("unknown"));
    socket.once("connect", () => finish("alive"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "dead" : "unknown");
    });
  });
}

/** A metadata file's content, or undefined when it does not describe an endpoint. */
function parseMetadata(metadataPath: string): PeerMetadata | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1) return undefined;
    if (typeof record.sessionId !== "string" || typeof record.socket !== "string") return undefined;
    // A row's id is printed by the roster and by every send-result text: an id outside pi's alphabet is not an id,
    // so the file is treated as unreadable and only its validated file-name prefix can be shown.
    if (!PEER_SESSION_ID.test(record.sessionId)) return undefined;
    if (typeof record.pid !== "number") return undefined;
    return {
      v: 1,
      sessionId: record.sessionId,
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      cwd: typeof record.cwd === "string" ? record.cwd : "",
      pid: record.pid,
      socket: record.socket,
      startedAt: typeof record.startedAt === "number" ? record.startedAt : 0,
    };
  } catch {
    return undefined;
  }
}

/** The metadata files another uid owns are not ours to read or remove. */
function ownedByThisUser(stats: { uid: number }): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stats.uid === uid;
}

/** Every metadata file in the directory, parsed where it parses. */
function readEntries(dir: string): SnapshotEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: SnapshotEntry[] = [];
  for (const fileName of names) {
    if (!fileName.endsWith(".json")) continue;
    const metadataPath = join(dir, fileName);
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(metadataPath);
    } catch {
      continue;
    }
    if (!info.isFile() || !ownedByThisUser(info)) continue;
    entries.push({ metadataPath, stem: fileName.slice(0, -".json".length), mtimeMs: info.mtimeMs, metadata: parseMetadata(metadataPath) });
  }
  return entries;
}

/** True when candidate is a file in dir itself, the only place this module ever removes from. */
function insideDirectory(dir: string, candidate: string): boolean {
  return dirname(resolvePath(candidate)) === resolvePath(dir);
}

/** One entry's row and what its probe said: a row exists only when the endpoint answered. */
async function rowFor(dir: string, entry: SnapshotEntry): Promise<{ row?: PeerRef; probe: ProbeResult }> {
  if (entry.metadata === undefined) {
    // The metadata never parsed, so the file-name prefix is all that is known: a handle, not an id — and a file name
    // is another process's text, so a prefix outside the id alphabet leaves the row unlisted rather than echoed.
    const prefix = entry.stem.split("-")[0];
    if (!PEER_SESSION_ID.test(prefix)) return { probe: "unknown" };
    const socketPath = join(dir, entry.stem + ".sock");
    const probe = await probeSocket(socketPath);
    if (probe !== "alive") return { probe };
    return { probe, row: { sessionId: prefix, short: prefix, socket: socketPath, metadataUnreadable: true } };
  }
  const metadata = entry.metadata;
  const probe = await probeSocket(metadata.socket);
  if (probe !== "alive") return { probe };
  const name = metadata.name !== undefined && metadata.name.toLowerCase() !== MAIN_SENDER ? metadata.name : undefined;
  return {
    probe,
    row: {
      sessionId: metadata.sessionId,
      short: metadata.sessionId.slice(0, 8),
      ...(name === undefined ? {} : { name }),
      cwd: metadata.cwd,
      pid: metadata.pid,
      startedAt: metadata.startedAt,
      socket: metadata.socket,
    },
  };
}


/** The newer of two endpoints for one session id; the higher pid breaks a tie. */
function newerFirst(left: PeerRef, right: PeerRef): PeerRef {
  const leftAt = left.startedAt ?? 0;
  const rightAt = right.startedAt ?? 0;
  if (leftAt !== rightAt) return leftAt > rightAt ? left : right;
  return (left.pid ?? 0) >= (right.pid ?? 0) ? left : right;
}

/**
 * One addressable row per session id: two processes resumed from one session file
 * are one address, the newest answers, and the shadowed row is listed with the
 * winner's pid and never addressable. Prefixes are computed after that, so a
 * printed prefix never names an endpoint that cannot answer.
 */
function dedupeRows(rows: readonly PeerRef[]): PeerRef[] {
  const winners = new Map<string, PeerRef>();
  const shadowed: PeerRef[] = [];
  for (const row of rows) {
    if (row.metadataUnreadable) {
      shadowed.push(row);
      continue;
    }
    const existing = winners.get(row.sessionId);
    if (existing === undefined) {
      winners.set(row.sessionId, row);
      continue;
    }
    const keep = newerFirst(existing, row);
    const lose = keep === existing ? row : existing;
    shadowed.push({ ...lose, name: undefined, supersededBy: keep.pid });
    winners.set(row.sessionId, keep);
  }
  const live = [...winners.values()];
  const withPrefixes = live.map((row) => ({ ...row, short: uniquePrefix(row.sessionId, live) }));
  const startedAt = (peer: PeerRef) => peer.startedAt ?? 0;
  const pid = (peer: PeerRef) => peer.pid ?? 0;
  return [...withPrefixes, ...shadowed].sort((left, right) => startedAt(right) - startedAt(left) || pid(right) - pid(left));
}

/**
 * Remove what a dead endpoint left behind, and only that: the metadata file, the
 * path recorded in it when that path is inside our own directory and is the
 * metadata's sibling socket, an orphan socket whose metadata is gone, and the
 * `.<stem>.tmp` file a rename between the two never finished. The mtime gate
 * keeps a peer that is still starting up out of it — a healthy write renames in
 * the same tick — and nothing outside the directory is ever unlinked.
 */
function sweep(dir: string, dead: readonly SnapshotEntry[], orphans: readonly { path: string; mtimeMs: number }[]): void {
  const now = Date.now();
  for (const entry of dead) {
    if (now - entry.mtimeMs < SWEEP_GRACE_MS) continue;
    const recorded = entry.metadata?.socket;
    if (recorded !== undefined && insideDirectory(dir, recorded) && basename(recorded) === entry.stem + ".sock") {
      rmSync(recorded, { force: true });
    }
    rmSync(entry.metadataPath, { force: true });
  }
  for (const orphan of orphans) {
    if (now - orphan.mtimeMs < SWEEP_GRACE_MS) continue;
    rmSync(orphan.path, { force: true });
  }
}

/** The socket files with no metadata beside them, with their mtimes. */
function orphanSockets(dir: string, stems: ReadonlySet<string>): { path: string; mtimeMs: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const sockets: { path: string; mtimeMs: number }[] = [];
  for (const fileName of names) {
    if (!fileName.endsWith(".sock")) continue;
    if (stems.has(fileName.slice(0, -".sock".length))) continue;
    const path = join(dir, fileName);
    try {
      const info = statSync(path);
      if (!ownedByThisUser(info)) continue;
      sockets.push({ path, mtimeMs: info.mtimeMs });
    } catch {
    }
  }
  return sockets;
}

/**
 * The `.<stem>.tmp` files a rename left behind, with their mtimes. Nothing here
 * opens them: the name is the whole claim — the metadata writer only ever writes
 * a dot, an endpoint stem and `.tmp` — and the sweep's gate is what keeps a write
 * that is still in flight out of it.
 */
function orphanTemps(dir: string): { path: string; mtimeMs: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const temps: { path: string; mtimeMs: number }[] = [];
  for (const fileName of names) {
    if (!fileName.startsWith(".") || !fileName.endsWith(".tmp")) continue;
    if (!ENDPOINT_STEM.test(fileName.slice(1, -".tmp".length))) continue;
    const path = join(dir, fileName);
    try {
      const info = statSync(path);
      if (!info.isFile() || !ownedByThisUser(info)) continue;
      temps.push({ path, mtimeMs: info.mtimeMs });
    } catch {
    }
  }
  return temps;
}

/** One directory read, one probe per endpoint, one restricted sweep. */
async function readSnapshot(): Promise<PeerRef[]> {
  const resolved = resolvePeerDirectory();
  if ("error" in resolved) return [];
  const dir = resolved.dir;
  const entries = readEntries(dir);
  const resolvedEntries = await Promise.all(entries.map(async (entry) => ({ entry, ...(await rowFor(dir, entry)) })));
  const rows = resolvedEntries.flatMap((result) => (result.row === undefined ? [] : [result.row]));
  // Only a probe that named the peer gone puts its files up for removal; "unknown" leaves them alone.
  const dead = resolvedEntries.filter((result) => result.probe === "dead").map((result) => result.entry);
  const stems = new Set(entries.map((entry) => entry.stem));
  const orphans: { path: string; mtimeMs: number }[] = [];
  for (const orphan of orphanSockets(dir, stems)) {
    if ((await probeSocket(orphan.path)) === "dead") orphans.push(orphan);
  }
  // A temp file has no socket to probe: its name and the gate alone say it is nobody's.
  orphans.push(...orphanTemps(dir));
  sweep(dir, dead, orphans);
  return dedupeRows(rows);
}

let cache: { at: number; peers: PeerRef[] } | undefined;

/**
 * The addressable peers: from a one-second cache, or from a fresh directory read
 * when refresh asks for one. A row exists only for an endpoint whose probe
 * answered, so a dead peer matches nothing and renders nowhere at once, while the
 * sweep's gate delays only the unlink. Never throws: an unreadable directory is
 * no peers.
 */
export async function listPeers(options: { refresh?: boolean; selfSessionId?: string } = {}): Promise<PeerRef[]> {
  const now = Date.now();
  const fresh = !options.refresh && cache !== undefined && now - cache.at < CACHE_MS;
  let peers: PeerRef[];
  if (fresh && cache !== undefined) {
    peers = cache.peers;
  } else {
    peers = await readSnapshot();
    cache = { at: now, peers };
  }
  cachedPeers = peers;
  return options.selfSessionId === undefined ? peers : peers.filter((peer) => peer.sessionId !== options.selfSessionId);
}

/** What the roster shows: the addressable peers, or why there are none. */
export async function peerRoster(selfSessionId?: string): Promise<PeerRoster> {
  if (sessionState.kind === "off") return { kind: "off" };
  // The window between session_start and the listen callback, and a stopped session: the setting is on, nothing is bound.
  if (sessionState.kind === "idle") return { kind: "idle" };
  if (sessionState.kind === "unsupported") return { kind: "unsupported" };
  if (sessionState.kind === "error") return { kind: "error", reason: sessionState.reason };
  return { kind: "ok", peers: addressablePeers(await listPeers({ selfSessionId })) };
}

/** What a listener needs from the activation that owns the session. */
export interface PeerListenerHost {
  pi: ExtensionAPI;
  sessionId: string;
  name?: string;
  cwd: string;
  /** Read once, when the listener starts: a mid-session edit applies at the next session start. */
  policy: PeerInbound;
  /** The activation's shutdown flag: a frame that arrives after it is refused, never delivered. */
  isShuttingDown: () => boolean;
  /** This session's agents, for a message to one of them. */
  agents: {
    /** The one agent of that name or id; undefined: none, or several. */
    find(asked: string): { id: string; name: string } | undefined;
    /** Hands the message to it while it works; false: it has finished, and it is never woken. */
    deliver(id: string, text: string, from: string, origin: PeerOrigin): Promise<boolean>;
  };
}

/** One root session's endpoint. */
export interface PeerListener {
  /** The endpoint as a sender sees it, once the socket answers. */
  ref(): PeerRef | undefined;
  /** Rewrite the metadata after /name, so a sender resolves the new name without a restart. */
  rename(name: string | undefined): void;
  /** Close the socket, destroy accepted connections, remove both files. */
  stop(): void;
}

/** The file-name handle for this session's endpoint: id8-pid, shortened when the path would pass sun_path. */
function endpointStem(dir: string, sessionId: string): string {
  const candidates = [sessionId.slice(0, 8) + "-" + process.pid, sessionId.slice(0, 8), "p" + process.pid, "peer"];
  return candidates.find((name) => Buffer.byteLength(join(dir, name + ".sock"), "utf8") <= MAX_SOCKET_PATH) ?? "peer";
}

/** A listener that bound nothing, with the reason recorded for the roster and the refusal. */
function disabledListener(state: SessionState): PeerListener {
  sessionState = state;
  return { ref: () => undefined, rename: () => {}, stop: () => {} };
}


/**
 * Bind one endpoint for this session: one socket, one metadata file, one inbound
 * policy. Never throws — a bind failure is recorded on the server's error event
 * and degrades to the roster's state line and a local refusal, because a throw
 * here would cost every tool the activation registers.
 */
export function startPeerListener(host: PeerListenerHost): PeerListener {
  // Nothing here may throw: this runs inside the activation's init guard, and a throw would be reported as an init
  // failure for a feature the session can simply do without.
  try {
    return bindPeerListener(host);
  } catch (error) {
    return disabledListener({ kind: "error", reason: error instanceof Error ? error.message : String(error) });
  }
}

/** The bind itself; its synchronous part is what never escapes. */
function bindPeerListener(host: PeerListenerHost): PeerListener {
  if (process.platform === "win32") return disabledListener({ kind: "unsupported" });
  const resolved = ensurePeerDirectory();
  if ("error" in resolved) return disabledListener({ kind: "error", reason: resolved.error });
  const dir = resolved.dir;
  const stem = endpointStem(dir, host.sessionId);
  const socketPath = join(dir, stem + ".sock");
  const metadataPath = join(dir, stem + ".json");
  const tempPath = join(dir, "." + stem + ".tmp");
  const startedAt = Date.now();
  const policy = host.policy;
  const limiter = createPeerRateLimiter();
  const connections = new Set<Socket>();
  let name = host.name;
  let current: PeerRef | undefined;
  let stopped = false;
  let listening = false;
  // What this listener actually created. Nothing else may be unlinked: the path can belong to another live endpoint
  // (the same session id started twice in one process, which is how the "another endpoint answers" branch fires), and
  // an error that lands before the bind has no files of ours to clean up.
  let boundSocket = false;
  let wroteMetadata = false;
  let wroteTemp = false;
  let published = false;

  const writeMetadata = (): void => {
    const metadata: PeerMetadata = {
      v: 1,
      sessionId: host.sessionId,
      ...(name === undefined ? {} : { name }),
      cwd: host.cwd,
      pid: process.pid,
      socket: socketPath,
      startedAt,
    };
    // Temp-then-rename in the same directory: a reader never sees half a file.
    writeFileSync(tempPath, JSON.stringify(metadata), { mode: 0o600 });
    wroteTemp = true;
    renameSync(tempPath, metadataPath);
    wroteTemp = false;
    wroteMetadata = true;
  };

  /** Drop everything this listener created, and only that. */
  const unlinkOwnFiles = (): void => {
    if (boundSocket) {
      rmSync(socketPath, { force: true });
      boundSocket = false;
    }
    if (wroteMetadata) {
      rmSync(metadataPath, { force: true });
      wroteMetadata = false;
    }
    if (wroteTemp) {
      rmSync(tempPath, { force: true });
      wroteTemp = false;
    }
  };

  const fail = (reason: string): void => {
    sessionState = { kind: "error", reason };
    if (published) {
      current = undefined;
      active = undefined;
      published = false;
    }
    unlinkOwnFiles();
    if (!listening) server.close(() => {});
  };

  const originOf = ({ from }: PeerRequest): PeerOrigin => ({ session: from.session, agent: from.agent, agentId: from.agentId });

  /** To the main session; `forAgent` is the agent it was for, which didn't get it. Answers whether it has yet to read it. */
  const deliver = (request: PeerRequest, forAgent?: { name: string; finished: boolean }): boolean => {
    const from = peerFromValue(request.from.session, request.from.name, cachedPeers);
    const message = {
      customType: AGENT_MESSAGE_TYPE,
      content: crossSessionFrame(from, request.text, { ...originOf(request), forAgent }),
      display: true,
      details: { from },
    };
    // accept starts a turn in an idle session and steers a busy one; hold parks the frame, because there is no
    // queue of ours: pi appends it to an idle session and flushes it at the running turn's end.
    if (policy === "accept") return steerMain(host.pi, message);
    host.pi.sendMessage(message, { triggerTurn: false });
    return true;
  };

  const answer = (socket: Socket, response: PeerResponse): void => {
    socket.end(encodePeerLine(response));
  };

  const serve = async (socket: Socket): Promise<void> => {
    // Every accepted socket carries an error handler before anything is written: a client that resets the connection
    // first — discovery's own probe does exactly that — raises ECONNRESET on the write, and an unhandled one of those
    // takes the whole pi session down. A socket that reset has nothing left to say, so it is only dropped.
    socket.on("error", () => socket.destroy());
    // A connection past the cap is refused, never served, and so holds no slot: counting it would let nine refused
    // clients that never read wedge the cap for good. The busy line goes out before anything is read, and the
    // descriptor is dropped on a deadline, because such a client never closes its own half of the connection.
    if (connections.size >= PEER_MAX_CONNECTIONS) {
      answer(socket, { v: 1, ok: false, error: PEER_BUSY_ERROR });
      const linger = setTimeout(() => socket.destroy(), REFUSED_LINGER_MS);
      socket.once("close", () => clearTimeout(linger));
      return;
    }
    // Served connections are what the cap counts, and each is read on its own.
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    const read = await readLine(socket, PEER_IDLE_TIMEOUT_MS);
    if (read.line === undefined) {
      // A probe that sends nothing is not a message; an over-long line is one named refusal.
      if (read.tooLarge) {
        answer(socket, { v: 1, ok: false, error: "bad request: the line is longer than " + PEER_MAX_FRAME_BYTES + " bytes." });
      } else {
        socket.destroy();
      }
      return;
    }
    const decoded = decodePeerRequest(read.line, host.sessionId);
    if ("error" in decoded) {
      answer(socket, { v: 1, ok: false, error: decoded.error });
      return;
    }
    if (host.isShuttingDown()) {
      answer(socket, { v: 1, ok: false, error: PEER_SHUTDOWN_ERROR });
      return;
    }
    if (policy === "refuse") {
      answer(socket, { v: 1, ok: false, error: PEER_REFUSED_ERROR });
      return;
    }
    const decision = limiter.take(decoded.request.from.session);
    if (!decision.ok) {
      answer(socket, {
        v: 1,
        ok: false,
        error:
          "rate limited: up to " +
          PEER_MAX_PER_MINUTE +
          " messages a minute per sender; try again in " +
          decision.waitSeconds +
          " s.",
      });
      return;
    }
    const { request } = decoded;
    if (request.toAgent === undefined) {
      answer(socket, { v: 1, ok: true, waits: deliver(request) });
      return;
    }
    const agent = host.agents.find(request.toAgent);
    if (agent === undefined) {
      answer(socket, { v: 1, ok: false, error: noPeerAgentError(request.toAgent) });
      return;
    }
    // `hold` parks what comes in, and a working agent can't park: the main session's owner sees it first.
    if (policy === "hold") {
      answer(socket, { v: 1, ok: true, waits: deliver(request, { name: agent.name, finished: false }) });
      return;
    }
    const from = peerFromValue(request.from.session, request.from.name, cachedPeers);
    const works = await host.agents.deliver(agent.id, request.text, from, originOf(request));
    const waits = works || deliver(request, { name: agent.name, finished: true });
    answer(socket, { v: 1, ok: true, waits, agent: { name: agent.name, works } });
  };

  const server = createServer((socket) => {
    void serve(socket).catch(() => socket.destroy());
  });
  server.on("error", (error) => {
    fail(error instanceof Error ? error.message : String(error));
  });

  void (async () => {
    // listen answers EADDRINUSE over any existing path, listener or not: a crash plus PID reuse, or a reload whose
    // unlink lost a race, would otherwise leave this session with no endpoint for good. Probe it exactly as
    // discovery probes a peer, and take it over when nothing answers.
    // Only what the probe named gone is taken over. A live endpoint on this path is another activation of this
    // session, whose files are not this listener's to remove; a probe that could not tell leaves both alone rather
    // than destroying an endpoint that may be answering.
    const ownProbe = await probeSocket(socketPath);
    // Nothing is removed for an activation that stopped while this probe was in flight: the path may already hold the
    // socket a successor bound, and an unlink here would leave that session unreachable on disk while it reports ok.
    if (stopped) return;
    if (ownProbe === "alive") {
      fail("another endpoint answers on " + socketPath);
      return;
    }
    if (ownProbe === "unknown" && existsSync(socketPath)) {
      fail("a path exists at " + socketPath + " and no probe could tell whether an endpoint answers there");
      return;
    }
    if (ownProbe === "dead") rmSync(socketPath, { force: true });
    server.listen(socketPath, () => {
      // The path exists and is ours from here on, whatever happens next.
      boundSocket = true;
      if (stopped) {
        server.close(() => {});
        unlinkOwnFiles();
        return;
      }
      try {
        // A freshly bound socket is 0755 until this call: the mode is what makes same-uid trust real.
        chmodSync(socketPath, 0o600);
        writeMetadata();
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return;
      }
      listening = true;
      current = {
        sessionId: host.sessionId,
        short: host.sessionId.slice(0, 8),
        ...(name === undefined ? {} : { name }),
        cwd: host.cwd,
        pid: process.pid,
        startedAt,
        socket: socketPath,
      };
      active = current;
      published = true;
      sessionState = { kind: "listening" };
    });
  })();

  return {
    ref: () => current,
    rename: (next) => {
      name = next;
      if (current !== undefined) {
        current = { ...current, name: next };
        active = current;
      }
      if (listening) writeMetadata();
    },
    stop: () => {
      stopped = true;
      listening = false;
      for (const socket of connections) socket.destroy();
      connections.clear();
      server.close(() => {});
      unlinkOwnFiles();
      if (published) {
        current = undefined;
        active = undefined;
        published = false;
      }
      sessionState = { kind: "idle" };
    },
  };
}


/** One line off a stream, or the reason there is none. */
async function readLine(socket: Socket, timeoutMs: number): Promise<{ line?: string; tooLarge?: boolean }> {
  return await new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (value: { line?: string; tooLarge?: boolean }) => {
      if (settled) return;
      settled = true;
      socket.removeListener("data", onData);
      socket.setTimeout(0);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > PEER_MAX_FRAME_BYTES) {
        finish({ tooLarge: true });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline >= 0) finish({ line: buffer.slice(0, newline) });
    };
    socket.on("data", onData);
    socket.setTimeout(timeoutMs, () => finish({}));
    socket.once("error", () => finish({}));
    socket.once("close", () => finish({}));
  });
}

/**
 * One request and one answer over one connection. The two failures are kept
 * apart because they mean different things: "connect" is a socket that refused
 * the connection, so nothing was written; "no-answer" is a connection that was
 * made and then went quiet, so the frame may well be in the peer's session.
 */
function exchange(socketPath: string, line: string): Promise<{ answer?: string; failure?: "connect" | "no-answer" | "oversize" }> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    let connected = false;
    let buffer = "";
    const finish = (value: { answer?: string; failure?: "connect" | "no-answer" | "oversize" }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(value);
    };
    const quiet = () => finish({ failure: connected ? "no-answer" : "connect" });
    const deadline = setTimeout(quiet, PEER_CONNECT_TIMEOUT_MS + PEER_RESPONSE_TIMEOUT_MS);
    socket.once("connect", () => {
      connected = true;
      socket.setTimeout(PEER_RESPONSE_TIMEOUT_MS, quiet);
      socket.write(line);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      // The answer direction is capped like the request: an unbounded line is a peer flooding this process's memory
      // and then its model context, so the socket is dropped at the cap rather than after it.
      if (Buffer.byteLength(buffer, "utf8") > PEER_MAX_FRAME_BYTES) {
        finish({ failure: "oversize" });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline >= 0) finish({ answer: buffer.slice(0, newline) });
    });
    socket.once("error", quiet);
    socket.once("close", quiet);
  });
}

/**
 * Deliver one frame to a peer and answer in the tool's words. A session with no
 * endpoint refuses locally and opens no connection: a session that is not
 * listening has nothing to say to another one.
 */
export async function sendToPeer(
  peer: PeerRef,
  text: string,
  sender: { agent?: string; agentId?: string } = {},
  toAgent?: string,
): Promise<{ text: string; ok: boolean }> {
  if (process.platform === "win32") return { text: PEER_UNSUPPORTED_TEXT, ok: false };
  const me = active;
  if (me === undefined) return { text: notListeningText(peerDisplayName(peer), notListeningReason()), ok: false };
  if (peer.socket === undefined) return { text: peerConnectFailedText(peer), ok: false };
  const request: PeerRequest = {
    v: 1,
    kind: "message",
    to: peer.sessionId,
    ...(toAgent === undefined ? {} : { toAgent }),
    text,
    from: {
      session: me.sessionId,
      ...(me.name === undefined ? {} : { name: me.name }),
      ...(sender.agent === undefined ? {} : { agent: sender.agent }),
      ...(sender.agentId === undefined ? {} : { agentId: sender.agentId }),
    },
    sentAt: Date.now(),
  };
  const line = encodePeerLine(request);
  if (Buffer.byteLength(line, "utf8") > PEER_MAX_FRAME_BYTES) return { text: peerOversizeText(peer), ok: false };
  const exchanged = await exchange(peer.socket, line);
  if (exchanged.answer === undefined) {
    return { text: peerFailureText(peer, exchanged.failure ?? "no-answer"), ok: false };
  }
  const decoded = decodePeerResponse(exchanged.answer);
  // The peer answered, so it has the frame; only a decoded refusal may claim nothing was delivered.
  if ("error" in decoded) return { text: peerUnreadableAnswerText(peer, decoded.error), ok: false };
  if (!decoded.response.ok) return { text: peerRefusedText(peer, decoded.response.error), ok: false };
  return { text: peerDeliveredText(peer, decoded.response, toAgent), ok: true };
}
