/**
 * peer-session-e2e.test.ts — two pi sessions, two processes, one framed message
 * across them.
 *
 * Every other peer test runs both ends in one process, which cannot show that
 * discovery, the connect probe and the wire survive a real process boundary. Here
 * each end is a node process of its own running the real transport
 * (test/fixtures/peer-session-child.mjs), both bind into one temporary
 * PI_AGENTS_DIR, the sender discovers the peer with the probe and delivers one
 * frame, and the peer hands the frame it received back to the test.
 *
 * The process is real; the model is not. A child needs nothing from pi except
 * `sendMessage`, which is the one call the receive path makes, so the fixture
 * records that call instead of driving a provider — a scripted two-process model
 * run would need a network model and is the manual proof's job.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listPeers } from "../src/peer-transport.js";

/** Two ids in one 65.5 s bucket: their first eight characters are equal by construction. */
const PEER_ID = "01a251f9-aaaa-7aaa-8aaa-000000000001";
const SENDER_ID = "01a251f9-bbbb-7bbb-8bbb-000000000002";

const CHILD = fileURLToPath(new URL("./fixtures/peer-session-child.mjs", import.meta.url));
const HOOKS = fileURLToPath(new URL("./fixtures/ts-node-hooks.mjs", import.meta.url));

/** One line the child printed: a bound endpoint, a send result, or its clean stop. */
interface ChildLine {
  role: string;
  ref?: { sessionId: string; socket?: string; name?: string; short: string };
  result?: { text: string; ok: boolean };
  stopped?: boolean;
}

interface Session {
  next(): Promise<ChildLine>;
  exited(): Promise<number>;
  stderr(): string;
  kill(): void;
}

let dir = "";
let previousDir: string | undefined;
const sessions: Session[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "peer-session-e2e-"));
  // The children inherit this env var; the test process reads the same directory so its own probe agrees.
  previousDir = process.env.PI_AGENTS_DIR;
  process.env.PI_AGENTS_DIR = dir;
});

afterEach(() => {
  for (const session of sessions.splice(0)) session.kill();
  if (previousDir === undefined) delete process.env.PI_AGENTS_DIR;
  else process.env.PI_AGENTS_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
});

/** One child process: its stdout lines as typed values, its exit code, its stderr for a failure message. */
function launch(role: "peer" | "sender", sessionId: string, name: string): Session {
  const out = join(dir, role + ".out");
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--import", HOOKS, CHILD, role, sessionId, name], {
    env: { ...process.env, PI_AGENTS_DIR: dir, PEER_CHILD_OUT: out },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const queue: ChildLine[] = [];
  const waiting: ((line: ChildLine) => void)[] = [];
  let buffered = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      const parsed = JSON.parse(line) as ChildLine;
      const waiter = waiting.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1));
  });
  const session: Session = {
    next: () =>
      new Promise<ChildLine>((resolve, reject) => {
        const queued = queue.shift();
        if (queued) {
          resolve(queued);
          return;
        }
        // Generous: the child boots node, strips types and loads the transport, which a loaded host stretches.
        const timer = setTimeout(() => reject(new Error(role + " printed no line in 120 s: " + stderr)), 120_000);
        waiting.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      }),
    exited: () => exited,
    stderr: () => stderr,
    kill: () => child.kill("SIGKILL"),
  };
  sessions.push(session);
  return session;
}

describe("a message between two pi sessions in two processes", () => {
  it("binds one endpoint each, delivers the frame across the boundary, and leaves nothing behind", async () => {
    const peer = launch("peer", PEER_ID, "auditor");
    const peerReady = await peer.next();
    expect(peerReady.role).toBe("peer");
    expect(peerReady.ref?.sessionId).toBe(PEER_ID);
    expect(peerReady.ref?.socket).toContain(dir);

    const sender = launch("sender", SENDER_ID, "builder");
    const senderReady = await sender.next();
    expect(senderReady.ref?.sessionId).toBe(SENDER_ID);

    // Both endpoints are live, discovered by the probe from this third process: one row each, no dedupe.
    const rows = await listPeers({ refresh: true });
    expect(rows.map((row) => row.sessionId).sort()).toEqual([PEER_ID, SENDER_ID].sort());
    const metadata = readdirSync(dir).filter((name) => name.endsWith(".json"));
    expect(metadata).toHaveLength(2);

    const sent = await sender.next();
    // The peer's printed id is longer than eight characters: the two share that bucket, so eight is ambiguous.
    expect(sent.result).toEqual({ text: 'Message delivered to pi session "auditor" (01a251f9-a).', ok: true });

    expect(await sender.next()).toEqual({ role: "sender", stopped: true });
    expect(await sender.exited()).toBe(0);

    // The peer received the same frame an in-process send produces, plus the two cross-process attributes.
    const frameLine = readFileSync(join(dir, "peer.out"), "utf8").trim().split("\n");
    expect(frameLine).toHaveLength(1);
    const frame = JSON.parse(frameLine[0]) as {
      content: string;
      customType: string;
      display: boolean;
      details: { from: string };
      triggerTurn: boolean;
      deliverAs: string;
    };
    expect(frame.customType).toBe("pi-subagents-message");
    expect(frame.display).toBe(true);
    expect(frame.details.from).toBe("builder");
    expect(frame.triggerTurn).toBe(true);
    expect(frame.deliverAs).toBe("steer");
    expect(frame.content).toContain('from="builder"');
    expect(frame.content).toContain('from-session="' + SENDER_ID + '"');
    expect(frame.content).toContain("hello across processes");

    expect(await peer.next()).toEqual({ role: "peer", stopped: true });
    expect(await peer.exited()).toBe(0);

    // One endpoint per session, unbound with it: nothing of either is left in the directory.
    expect(readdirSync(dir).filter((name) => name.endsWith(".json") || name.endsWith(".sock"))).toEqual([]);
  }, 180_000);
});
