/**
 * peer-transport.test.ts — real sockets in a temporary PI_AGENTS_DIR: what one
 * endpoint writes, what discovery reads back, what the sweep is allowed to
 * remove, and how a frame becomes the same custom message an in-process send
 * produces.
 *
 * Every case here is one process. The cross-uid arms stay root-only, and the
 * two-pi-process case is the manual proof's, because the suite's sessions are
 * built in-process and need no provider.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderPeerBlock } from "../src/agent-roster.js";
import { PEER_MAX_CONNECTIONS, PEER_MAX_FRAME_BYTES, type PeerInbound, type PeerRef, type PeerRoster } from "../src/peer-protocol.js";
import { activePeer, listPeers, type PeerListener, peerRoster, sendToPeer, startPeerListener } from "../src/peer-transport.js";

const SESSION_ID = "01a23d7e-1111-7111-8111-000000000001";
/** A different time bucket, so the two endpoints' file-name handles differ: one process, two sessions, in tests only. */
const OTHER_ID = "01a251f9-2222-7222-8222-000000000002";
/** A third bucket, for the target a sender reaches while a second listener in this module comes and goes. */
const TARGET_ID = "01a2519c-3333-7333-8333-000000000003";

/** One pi.sendMessage call as the transport makes it. */
interface Sent {
  content: string;
  triggerTurn: boolean;
  deliverAs: string;
  details: unknown;
}

function fakePi(): { pi: ExtensionAPI; sent: Sent[] } {
  const sent: Sent[] = [];
  const pi = {
    sendMessage: (message: { content: string; details?: unknown }, options?: { triggerTurn?: boolean; deliverAs?: string }) => {
      sent.push({
        content: message.content,
        triggerTurn: options?.triggerTurn === true,
        deliverAs: options?.deliverAs ?? "",
        details: message.details,
      });
    },
  } as unknown as ExtensionAPI;
  return { pi, sent };
}

let root = "";
/** The peer directory: a path nothing has created yet, so the listener is what creates it, at its own mode. */
let dir = "";
const boundListeners: PeerListener[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-peers-test-"));
  dir = join(root, "pi-agents");
  process.env.PI_AGENTS_DIR = dir;
});

afterEach(() => {
  for (const started of boundListeners.splice(0)) started.stop();
  rmSync(root, { recursive: true, force: true });
});

/** This process's open descriptors, where the platform exposes them: the cap's descriptor half is counted here. */
function openDescriptors(): number {
  return readdirSync("/proc/self/fd").length;
}

/** The directory, made here for the cases that build the state a listener would have left behind. */
function peerDirectory(): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The endpoint, once the socket answers: binding is asynchronous by construction. */
async function bound(target: PeerListener): Promise<PeerRef> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const ref = target.ref();
    if (ref !== undefined) return ref;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the listener never bound");
}

function start(options: { policy?: PeerInbound; name?: string; isShuttingDown?: () => boolean; sessionId?: string } = {}): {
  listener: PeerListener;
  sent: Sent[];
} {
  const { pi, sent } = fakePi();
  const started = startPeerListener({
    pi,
    sessionId: options.sessionId ?? SESSION_ID,
    ...(options.name === undefined ? {} : { name: options.name }),
    cwd: dir,
    policy: options.policy ?? "accept",
    isShuttingDown: options.isShuttingDown ?? (() => false),
  });
  boundListeners.push(started);
  return { listener: started, sent };
}

/** One request over one connection, as any same-uid client would send it. */
function exchange(socketPath: string, request: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    socket.setTimeout(3_000, () => {
      socket.destroy();
      reject(new Error("no answer"));
    });
    socket.once("connect", () => socket.write((typeof request === "string" ? request : JSON.stringify(request)) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        socket.destroy();
        resolve(buffer.slice(0, newline));
      }
    });
    socket.once("error", reject);
  });
}

/** The one line a client receives without sending anything: only a refusal at the cap arrives unprompted. */
function unsolicitedLine(socket: Socket, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(new Error("no answer"));
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        socket.destroy();
        resolve(buffer.slice(0, newline));
      }
    });
    socket.once("error", reject);
  });
}

function message(socketPath: string, text: string, fromSession = OTHER_ID, to = SESSION_ID): Promise<{ ok: boolean; error?: string }> {
  return exchange(socketPath, {
    v: 1,
    kind: "message",
    to,
    text,
    from: { session: fromSession, name: "builder" },
    sentAt: Date.now(),
  }).then((line) => JSON.parse(line) as { ok: boolean; error?: string });
}

/** A metadata row written by hand: the sweep, dedupe and unreadable cases build their state with it. */
function writeRow(over: Record<string, unknown> = {}): { metadataPath: string; socketPath: string } {
  peerDirectory();
  const stem = typeof over.stem === "string" ? over.stem : "01a23d7e-9999";
  const socketPath = join(dir, stem + ".sock");
  const metadataPath = join(dir, stem + ".json");
  writeFileSync(
    metadataPath,
    JSON.stringify({ v: 1, sessionId: OTHER_ID, cwd: dir, pid: 4242, socket: socketPath, startedAt: 1, ...over }),
    { mode: 0o600 },
  );
  return { metadataPath, socketPath };
}


describe("one endpoint per session", () => {
  it("writes one socket and one metadata file, with the modes that make same-uid trust real", async () => {
    const { listener: started } = start({ name: "auditor" });
    const ref = await bound(started);
    expect(ref.sessionId).toBe(SESSION_ID);
    const stem = SESSION_ID.slice(0, 8) + "-" + process.pid;
    const socketPath = join(dir, stem + ".sock");
    const metadataPath = join(dir, stem + ".json");
    expect(existsSync(socketPath)).toBe(true);
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as Record<string, unknown>;
    expect(metadata.sessionId).toBe(SESSION_ID);
    expect(metadata.name).toBe("auditor");
    expect(metadata.pid).toBe(process.pid);
    if (process.getuid?.() !== 0) {
      // The path did not exist until the listener bound: this mode is ensurePeerDirectory's, not mkdtemp's.
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
      expect(statSync(metadataPath).mode & 0o777).toBe(0o600);
    }
    expect((await listPeers({ refresh: true })).map((row) => row.sessionId)).toEqual([SESSION_ID]);
  });

  it("refuses a directory another user can reach, with the error roster line and no listener", async () => {
    peerDirectory();
    chmodSync(dir, 0o755);
    const { listener: started } = start();
    expect(await peerRoster()).toEqual({ kind: "error", reason: dir + " is accessible by other users" });
    expect(started.ref()).toBeUndefined();
    expect(activePeer()).toBeUndefined();
  });

  it("drops the row at once when the probe fails, while both files are still on disk", async () => {
    const { socketPath, metadataPath } = writeRow({ name: "ghost" });
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    expect((await listPeers({ refresh: true })).map((row) => row.name)).toEqual(["ghost"]);
    // server.close() unlinks the socket itself, so the metadata file is what proves the gate has not run yet.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await listPeers({ refresh: true })).toEqual([]);
    expect(existsSync(metadataPath)).toBe(true);
  });
});

describe("one endpoint per module", () => {
  /**
   * The module holds the sender state, and two listeners can live in one module: a reload whose old activation is
   * stopped after the new one published, a stray activation that stops, and a bind that loses to a live endpoint.
   * In all three the endpoint that answers is somebody else's publication, so only its owner may clear it.
   */
  it("keeps the newer endpoint's sender state when the older activation stops late", async () => {
    const before = start({ name: "before" });
    await bound(before.listener);
    const after = start({ name: "after", sessionId: OTHER_ID });
    const afterRef = await bound(after.listener);
    // A reload's old activation stopping after the new one bound: its own entry goes, the published one stays.
    before.listener.stop();
    boundListeners.splice(boundListeners.indexOf(before.listener), 1);
    expect(activePeer()).toEqual(afterRef);
    expect(await peerRoster()).toMatchObject({ kind: "ok" });
  });

  it("still sends from the endpoint that answers when another listener in this module stops", async () => {
    const target = start({ name: "target", sessionId: TARGET_ID });
    await bound(target.listener);
    const live = start({ name: "auditor" });
    const liveRef = await bound(live.listener);
    // A second activation of this session's process — a child, or a reload that never reached this session — bound
    // its own endpoint and went away, leaving the session's own endpoint bound and answering.
    const stray = start({ sessionId: OTHER_ID });
    await bound(stray.listener);
    stray.listener.stop();
    boundListeners.splice(boundListeners.indexOf(stray.listener), 1);
    expect(activePeer()).toEqual(liveRef);
    const peer = (await listPeers({ refresh: true })).find((row) => row.sessionId === TARGET_ID) as PeerRef;
    const answer = await sendToPeer(peer, "still here");
    expect(answer.ok).toBe(true);
    expect(target.sent).toHaveLength(1);
    expect(target.sent[0].content).toContain("still here");
  });

  it("binds exactly one endpoint across a reload and reports that one", async () => {
    const before = start({ name: "auditor" });
    const beforeRef = await bound(before.listener);
    before.listener.stop();
    boundListeners.splice(boundListeners.indexOf(before.listener), 1);
    const after = start({ name: "auditor" });
    const afterRef = await bound(after.listener);
    expect(afterRef.socket).toBe(beforeRef.socket);
    const files = readdirSync(dir).filter((name) => name.endsWith(".json") || name.endsWith(".sock"));
    expect(files.sort()).toEqual([SESSION_ID.slice(0, 8) + "-" + process.pid + ".json", SESSION_ID.slice(0, 8) + "-" + process.pid + ".sock"]);
    expect(activePeer()).toEqual(afterRef);
    expect(await peerRoster()).toMatchObject({ kind: "ok" });
    expect((await listPeers({ refresh: true })).map((row) => row.sessionId)).toEqual([SESSION_ID]);
  });
});

describe("what a frame is", () => {
  it("answers accept with the same custom message and a frame that names the sender's session", async () => {
    const { listener: started, sent } = start({ name: "auditor" });
    const ref = await bound(started);
    expect((await message(ref.socket as string, "hello")).ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].triggerTurn).toBe(true);
    expect(sent[0].deliverAs).toBe("steer");
    expect(sent[0].content).toContain('from="builder"');
    expect(sent[0].content).toContain('from-session="' + OTHER_ID + '"');
  });

  it("parks a frame under hold, and delivers nothing under refuse while naming the policy", async () => {
    const held = start({ policy: "hold" });
    const heldRef = await bound(held.listener);
    expect((await message(heldRef.socket as string, "parked")).ok).toBe(true);
    expect(held.sent[0].triggerTurn).toBe(false);
    held.listener.stop();

    const refused = start({ policy: "refuse", sessionId: OTHER_ID });
    const refusedRef = await bound(refused.listener);
    const answer = await message(refusedRef.socket as string, "no", SESSION_ID, OTHER_ID);
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain("inbound policy is refuse");
    expect(refused.sent).toEqual([]);
  });

  it("refuses a frame that arrives after the shutdown flag, and stop() removes both files", async () => {
    let shuttingDown = false;
    const { listener: started, sent } = start({ isShuttingDown: () => shuttingDown });
    const ref = await bound(started);
    shuttingDown = true;
    const answer = await message(ref.socket as string, "late");
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain("shutting down");
    expect(sent).toEqual([]);
    const stem = SESSION_ID.slice(0, 8) + "-" + process.pid;
    started.stop();
    boundListeners.splice(boundListeners.indexOf(started), 1);
    expect(existsSync(join(dir, stem + ".sock"))).toBe(false);
    expect(existsSync(join(dir, stem + ".json"))).toBe(false);
    expect(activePeer()).toBeUndefined();
  });

  it("refuses a request addressed to another session and one that is not JSON", async () => {
    const { listener: started, sent } = start();
    const ref = await bound(started);
    const wrong = await exchange(ref.socket as string, { v: 1, kind: "message", to: OTHER_ID, text: "x", from: { session: OTHER_ID } });
    expect(wrong).toContain("addressed to another session");
    const broken = await exchange(ref.socket as string, "sorry");
    expect(broken).toContain("not JSON");
    expect(sent).toEqual([]);
  });
});


describe("discovery and the sweep", () => {
  it("says a session with no endpoint is not listening yet, not that the setting is off", async () => {
    const { listener: started } = start();
    await bound(started);
    started.stop();
    expect(await peerRoster()).toEqual({ kind: "idle" });
  });

  it("rewrites the metadata on rename, so the new name resolves and the old one does not", async () => {
    const { listener: started } = start({ name: "builder" });
    const ref = await bound(started);
    expect((await listPeers({ refresh: true }))[0].name).toBe("builder");
    started.rename("reviewer");
    const rows = await listPeers({ refresh: true });
    expect(rows[0].name).toBe("reviewer");
    expect(rows[0].socket).toBe(ref.socket);
    const roster: PeerRoster = { kind: "ok", peers: rows };
    expect(renderPeerBlock(roster)).toContain("Name: reviewer");
  });

  it("probes, unlinks and binds over a stale file at its own path", async () => {
    const ownPath = join(peerDirectory(), SESSION_ID.slice(0, 8) + "-" + process.pid + ".sock");
    writeFileSync(ownPath, "");
    const { listener: started } = start();
    const ref = await bound(started);
    expect(ref.socket).toBe(ownPath);
    expect(statSync(ownPath).isSocket()).toBe(true);
  });

  it("sweeps a dead endpoint's metadata and its recorded socket after the gate, and never a path outside the directory", async () => {
    const dead = writeRow({ name: "gone" });
    writeFileSync(dead.socketPath, "");
    const old = Date.now() / 1000 - 60;
    utimesSync(dead.metadataPath, old, old);
    utimesSync(dead.socketPath, old, old);
    const outside = join(tmpdir(), "pi-peers-outside-" + process.pid + ".sock");
    writeFileSync(outside, "");
    const escaping = writeRow({ stem: "01a23d7e-8888", socket: outside });
    utimesSync(escaping.metadataPath, old, old);
    await listPeers({ refresh: true });
    expect(existsSync(dead.metadataPath)).toBe(false);
    expect(existsSync(dead.socketPath)).toBe(false);
    expect(existsSync(escaping.metadataPath)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    rmSync(outside, { force: true });
  });

  it.skipIf(process.getuid?.() === 0)("keeps a live peer's files when the probe fails for any reason but a refusal", async () => {
    const { listener: started } = start({ name: "auditor" });
    const ref = await bound(started);
    const metadataPath = join(dir, SESSION_ID.slice(0, 8) + "-" + process.pid + ".json");
    const old = Date.now() / 1000 - 60;
    utimesSync(metadataPath, old, old);
    // connect answers EACCES on a socket this user cannot write to: not the peer's absence, only the prober's problem.
    chmodSync(ref.socket as string, 0o000);
    expect(await listPeers({ refresh: true })).toEqual([]);
    expect(existsSync(metadataPath)).toBe(true);
    expect(existsSync(ref.socket as string)).toBe(true);
    chmodSync(ref.socket as string, 0o600);
    expect((await listPeers({ refresh: true })).map((row) => row.name)).toEqual(["auditor"]);
  });

  it("sweeps an orphan socket that has no metadata beside it", async () => {
    const orphan = join(peerDirectory(), "01a23d7e-6666.sock");
    writeFileSync(orphan, "");
    const old = Date.now() / 1000 - 60;
    utimesSync(orphan, old, old);
    await listPeers({ refresh: true });
    expect(existsSync(orphan)).toBe(false);
  });

  it("sweeps the temp file a rename never finished after the gate, and keeps a fresh or a foreign one", async () => {
    const stale = join(peerDirectory(), ".01a23d7e-4242.tmp");
    const fresh = join(dir, ".01a23d7e-4343.tmp");
    // Dotfiles this module never wrote, all older than the gate: what another writer left here is not ours to unlink.
    const foreign = [".gvfs-save.tmp", ".notes-2026.tmp", ".a.b.tmp"].map((name) => join(dir, name));
    writeFileSync(stale, "{}");
    for (const path of [fresh, ...foreign]) writeFileSync(path, "{}");
    const old = Date.now() / 1000 - 60;
    for (const path of [stale, ...foreign]) utimesSync(path, old, old);
    await listPeers({ refresh: true });
    expect(existsSync(stale)).toBe(false);
    for (const path of [fresh, ...foreign]) expect(existsSync(path)).toBe(true);
  });

  it("lists an unreadable metadata file by its prefix and addresses it as session:<prefix>", async () => {
    writeFileSync(join(peerDirectory(), "01a23d7e-7777.json"), "{ not json");
    const socketPath = join(dir, "01a23d7e-7777.sock");
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const rows = await listPeers({ refresh: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].metadataUnreadable).toBe(true);
    expect(rows[0].short).toBe("01a23d7e");
    expect(renderPeerBlock({ kind: "ok", peers: rows })).toContain("Metadata unreadable; address it as session:01a23d7e.");
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("delivers to a peer whose metadata is unreadable, by the prefix the roster prints", async () => {
    const peer = start({ name: "auditor" });
    const peerRef = await bound(peer.listener);
    // The sender binds second, so activePeer() is this process's own endpoint.
    const sender = start({ sessionId: OTHER_ID });
    await bound(sender.listener);
    writeFileSync(join(dir, SESSION_ID.slice(0, 8) + "-" + process.pid + ".json"), "{ not json");
    const rows = await listPeers({ refresh: true });
    const unreadable = rows.find((row) => row.metadataUnreadable === true);
    expect(unreadable?.short).toBe(SESSION_ID.slice(0, 8));
    const answer = await sendToPeer(unreadable as PeerRef, "hello by prefix");
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain("Message delivered");
    expect(peer.sent).toHaveLength(1);
    expect(peer.sent[0].content).toContain("hello by prefix");
    expect(peerRef.socket).toBe(unreadable?.socket);
  });

  it("refuses a second endpoint on a live path without touching the first one's files", async () => {
    const first = start({ name: "auditor" });
    const firstRef = await bound(first.listener);
    // Two activations of one session id in one process is the only way the "another endpoint answers" branch fires.
    const second = start({ name: "impostor" });
    for (let attempt = 0; attempt < 200 && second.listener.ref() !== undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Its probe and its refusal land asynchronously: nothing else here can move once they have.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(second.listener.ref()).toBeUndefined();
    const stem = SESSION_ID.slice(0, 8) + "-" + process.pid;
    expect(existsSync(firstRef.socket as string)).toBe(true);
    expect(existsSync(join(dir, stem + ".json"))).toBe(true);
    // The live endpoint still owns this process's identity and still answers — and the roster still names it, because
    // a bind that lost to it is not this session's state.
    expect(activePeer()?.sessionId).toBe(SESSION_ID);
    expect(await peerRoster()).toMatchObject({ kind: "ok" });
    expect((await message(firstRef.socket as string, "still here")).ok).toBe(true);
    expect(first.sent).toHaveLength(1);
  });

  it("never echoes a session id or a file name outside pi's alphabet", async () => {
    // A metadata file whose id is not an id: the row falls back to its validated file-name prefix, never that value.
    const hostile = writeRow({ stem: "01a23d7e-5555", sessionId: "\u001b[2J\u001b]0;pwned\u0007evil" });
    const first = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => first.listen(hostile.socketPath, resolve));
    // A file name whose prefix is not an id either: there is nothing safe to print, so the row is not listed.
    const prefixPath = join(dir, "\u001b[2Jdeadbeef-7777.json");
    const livePath = join(dir, "live2.sock");
    const second = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => second.listen(livePath, resolve));
    // Its metadata does not parse, so the only handle is the file-name prefix — and that prefix is not an id.
    writeFileSync(prefixPath, "{ not json");
    try {
      const rows = await listPeers({ refresh: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sessionId: "01a23d7e", short: "01a23d7e", metadataUnreadable: true });
      const roster = renderPeerBlock({ kind: "ok", peers: rows });
      expect(roster).not.toContain("\u001b");
      expect(roster).not.toContain("deadbeef");
      expect(roster.split("\n")).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => first.close(() => resolve()));
      await new Promise<void>((resolve) => second.close(() => resolve()));
    }
  });

  it("dedupes two endpoints on one session id to the newest and lists the older as superseded", async () => {
    const { listener: started } = start();
    const ref = await bound(started);
    const shadow = writeRow({ sessionId: SESSION_ID, socket: ref.socket, pid: process.pid + 1, startedAt: 1 });
    const rows = await listPeers({ refresh: true });
    expect(rows).toHaveLength(2);
    expect(rows[0].sessionId).toBe(SESSION_ID);
    expect(rows[0].supersededBy).toBeUndefined();
    expect(rows[1].supersededBy).toBe(process.pid);
    expect(rows[1].name).toBeUndefined();
    rmSync(shadow.metadataPath, { force: true });
  });

  it("answers the roster's own states in one line each", async () => {
    expect(renderPeerBlock({ kind: "ok", peers: [] })).toBe("No other pi session is reachable on this machine.");
    expect(renderPeerBlock({ kind: "off" })).toBe("Peer messaging is off in this session (peerMessaging).");
    expect(renderPeerBlock({ kind: "idle" })).toBe("This pi session is not listening for cross-session messages yet.");
    expect(renderPeerBlock({ kind: "unsupported" })).toBe("Peer messaging is unsupported on this platform.");
    expect(renderPeerBlock({ kind: "error", reason: "boom" })).toBe("Peer messaging could not start: boom.");
  });
});

describe("sending", () => {
  it("delivers to a live endpoint and maps a refusal to the peer's own reason", async () => {
    const { listener: started } = start({ name: "auditor" });
    await bound(started);
    const peer = (await listPeers({ refresh: true }))[0];
    expect(await sendToPeer(peer, "hello")).toEqual({
      text: 'Message delivered to pi session "auditor" (' + peer.short + ").",
      ok: true,
    });
    const refused = start({ policy: "refuse", sessionId: OTHER_ID, name: "refuser" });
    const refusedRef = await bound(refused.listener);
    const refusing = { sessionId: OTHER_ID, short: refusedRef.sessionId.slice(0, 8), name: "refuser", socket: refusedRef.socket };
    const answer = await sendToPeer(refusing, "hello");
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("inbound policy is refuse");
    refused.listener.stop();
  });

  it("refuses locally, opening no connection, when this session has no endpoint", async () => {
    const { socketPath } = writeRow({ name: "ghost" });
    const peer = { sessionId: OTHER_ID, short: "01a23d7e", name: "ghost", socket: socketPath };
    const answer = await sendToPeer(peer, "hello");
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("is not listening for cross-session messages");
    expect(answer.text).toContain('nothing can be delivered to "ghost"');
  });

  it("tells a sender the peer did not answer in time rather than that it refused", async () => {
    const { listener: started } = start();
    await bound(started);
    const silentPath = join(dir, "silent.sock");
    const parked: ReturnType<typeof connect>[] = [];
    // Accepts, never answers: the frame is in the peer's socket buffer, not refused and not confirmed.
    const server = createServer((socket) => parked.push(socket as unknown as ReturnType<typeof connect>));
    await new Promise<void>((resolve) => server.listen(silentPath, resolve));
    const answer = await sendToPeer({ sessionId: OTHER_ID, short: "01a251f9", name: "slow", socket: silentPath }, "hello");
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("did not answer in time and may already have the message");
    expect(answer.text).not.toContain("refused the connection");
    for (const socket of parked) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("caps a peer's answer and bounds the refusal text it carries", async () => {
    const { listener: started } = start();
    await bound(started);
    const replies: string[] = [];
    const server = createServer((socket) => {
      socket.once("data", () => socket.write(replies.shift() ?? ""));
    });
    const peerPath = join(dir, "flood.sock");
    await new Promise<void>((resolve) => server.listen(peerPath, resolve));
    const peer = { sessionId: OTHER_ID, short: "01a251f9", name: "flood", socket: peerPath };
    try {
      // A peer that never ends its line is dropped at the same cap the request direction has, not buffered forever.
      replies.push("x".repeat(PEER_MAX_FRAME_BYTES + 1));
      const flood = await sendToPeer(peer, "hello");
      expect(flood.ok).toBe(false);
      expect(flood.text).toContain(String(PEER_MAX_FRAME_BYTES));
      expect(flood.text.length).toBeLessThan(500);

      // A refusal the peer writes is prose, not this session's context: one line, capped.
      replies.push(JSON.stringify({ v: 1, ok: false, error: "e".repeat(5_000) }) + "\n");
      const huge = await sendToPeer(peer, "hello");
      expect(huge.ok).toBe(false);
      expect(huge.text).toContain("Nothing was delivered");
      expect(huge.text.length).toBeLessThan(600);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("tells a sender that an unreadable answer may still have delivered the message", async () => {
    const { listener: started } = start();
    await bound(started);
    const replies = ["not json at all\n"];
    const server = createServer((socket) => {
      socket.once("data", () => socket.write(replies.shift() ?? ""));
    });
    const peerPath = join(dir, "garbled.sock");
    await new Promise<void>((resolve) => server.listen(peerPath, resolve));
    try {
      const answer = await sendToPeer({ sessionId: OTHER_ID, short: "01a251f9", name: "odd", socket: peerPath }, "hello");
      expect(answer.ok).toBe(false);
      expect(answer.text).toContain("could not be read");
      expect(answer.text).toContain("may already have the message");
      expect(answer.text).not.toContain("Nothing was delivered");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses an oversize frame before it connects", async () => {
    const { listener: started } = start();
    await bound(started);
    const peer = { sessionId: OTHER_ID, short: "01a23d7e", socket: join(dir, "nowhere.sock") };
    const answer = await sendToPeer(peer, "x".repeat(70_000));
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("larger than 65536 bytes");
  });

  it("answers the busy line to a ninth concurrent inbound connection", async () => {
    const { listener: started } = start();
    const ref = await bound(started);
    const parked = Array.from({ length: 8 }, () => connect(ref.socket as string));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answer = await message(ref.socket as string, "one too many");
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain("handling 8 inbound connections");
    for (const socket of parked) socket.destroy();
  });

  it("survives a client that resets before its busy line, and still delivers to a sender", async () => {
    const { listener: started, sent } = start();
    const ref = await bound(started);
    const socketPath = ref.socket as string;
    // An error that escapes the listener's own socket arm is an uncaught exception, which is what ends a pi session:
    // the test watches for one here instead of leaving it to the run.
    const escapes: unknown[] = [];
    const record = (error: unknown) => escapes.push(error);
    process.on("uncaughtException", record);
    try {
      // Every slot held, so each reset below is accepted onto the cap's arm.
      const held = Array.from({ length: PEER_MAX_CONNECTIONS }, () => connect(socketPath));
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The shape discovery's own probe uses: connect, then drop the connection before the busy line is written.
      for (let index = 0; index < 4; index += 1) {
        const probe = connect(socketPath);
        probe.once("connect", () => probe.destroy());
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The listener is still here: the slot a released client frees still takes a frame and delivers it.
      held[0].destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await message(socketPath, "still here")).ok).toBe(true);
      expect(sent).toHaveLength(1);
      for (const socket of held) socket.destroy();
    } finally {
      process.off("uncaughtException", record);
    }
    expect(escapes).toEqual([]);
  });

  it("answers a connection past the cap before anything is read", async () => {
    const { listener: started, sent } = start();
    const ref = await bound(started);
    const socketPath = ref.socket as string;
    // At the cap: read, and answered only once a line arrives. None of these sends one.
    const held = Array.from({ length: PEER_MAX_CONNECTIONS }, () => connect(socketPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Past the cap: answered busy and ended before anything is read, so silence cannot hold a slot either.
    const overflow = Array.from({ length: PEER_MAX_CONNECTIONS }, () => unsolicitedLine(connect(socketPath)));
    for (const line of await Promise.all(overflow)) {
      const answer = JSON.parse(line) as { ok: boolean; error?: string };
      expect(answer.ok).toBe(false);
      expect(answer.error).toContain("handling " + PEER_MAX_CONNECTIONS + " inbound connections");
    }
    // The legitimate sender is answered at once as well: with every slot held it reads busy, never a silent timeout.
    const refused = await message(socketPath, "hello");
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("handling " + PEER_MAX_CONNECTIONS + " inbound connections");
    expect(sent).toEqual([]);
    for (const socket of held) socket.destroy();
  });

  it("serves a sender once a slot frees, though more than the cap of refused clients never read", async () => {
    const { listener: started, sent } = start();
    const ref = await bound(started);
    const socketPath = ref.socket as string;
    const held = Array.from({ length: PEER_MAX_CONNECTIONS }, () => connect(socketPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Past the cap and never reading: such a client never processes its busy line, so nothing closes its own half.
    const refused = Array.from({ length: PEER_MAX_CONNECTIONS + 1 }, () => connect(socketPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A refused connection is not served, so it holds no slot: with the held clients gone a sender is delivered to.
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await message(socketPath, "still here")).ok).toBe(true);
    expect(sent).toHaveLength(1);
    for (const socket of refused) socket.destroy();
  });

  it.skipIf(!existsSync("/proc/self/fd"))("gives back the descriptor of a refused connection whose client never reads", async () => {
    const { listener: started } = start();
    const ref = await bound(started);
    const socketPath = ref.socket as string;
    const baseline = openDescriptors();
    const held = Array.from({ length: PEER_MAX_CONNECTIONS }, () => connect(socketPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // These never read: a paused socket never processes the busy line, so only the listener can drop its half.
    const refused = Array.from({ length: PEER_MAX_CONNECTIONS + 1 }, () => connect(socketPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Two descriptors per served connection and one per refusal's client end once the deadline has passed, so the
    // refused half has to be gone for the count to come back: without it each keeps one for the session's lifetime.
    const allowed = baseline + 2 * PEER_MAX_CONNECTIONS + refused.length;
    let settled = openDescriptors();
    for (let attempt = 0; attempt < 40 && settled > allowed; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settled = openDescriptors();
    }
    expect(settled).toBeLessThanOrEqual(allowed);
    for (const socket of refused) socket.destroy();
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(openDescriptors()).toBeLessThanOrEqual(baseline);
  });

  it("rate limits a sender's 31st frame in a minute", async () => {
    const { listener: started } = start();
    const ref = await bound(started);
    for (let index = 0; index < 30; index += 1) expect((await message(ref.socket as string, "n" + index)).ok).toBe(true);
    const refused = await message(ref.socket as string, "one too many");
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("rate limited");
    expect((await message(ref.socket as string, "another sender", "01a23d7e-3333-7333-8333-000000000003")).ok).toBe(true);
  });
});
