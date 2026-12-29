/**
 * peer-session-child.mjs — one pi session's endpoint, in its own process.
 *
 * The end-to-end suite spawns this twice so the two ends of a cross-session
 * message are genuinely different processes: each child binds one endpoint in
 * the directory `PI_AGENTS_DIR` names, the sender discovers the peer with the
 * connect probe and delivers one frame, and the peer hands the frame it received
 * to the test through `PEER_CHILD_OUT` (its stand-in for `pi.sendMessage`).
 *
 * Usage: node --import ts-register-loader.mjs peer-session-child.mjs <peer|sender> <sessionId> <name>
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const [role, sessionId, name] = process.argv.slice(2);
const out = process.env.PEER_CHILD_OUT;

/** The transport's view of pi: delivery is one call, and this child records it. */
const pi = {
  sendMessage: (message, options) => {
    const entry = {
      content: message.content,
      customType: message.customType,
      display: message.display,
      details: message.details,
      triggerTurn: options?.triggerTurn === true,
      deliverAs: options?.deliverAs,
    };
    appendFileSync(out, JSON.stringify(entry) + "\n");
  },
};

const { listPeers, sendToPeer, startPeerListener } = await import("../../src/peer-transport.js");

/**
 * Wait for a condition, or fail loudly: a silent hang is not a test result. The
 * deadlines are generous on purpose — a loaded host can take seconds to start
 * node and strip this repo's types, and a child that gives up first turns a slow
 * machine into a red suite. Nothing here sleeps for a fixed time.
 */
async function until(label, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      process.stderr.write("timed out waiting for " + label + "\n");
      process.exit(3);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const listener = startPeerListener({
  pi,
  sessionId,
  ...(name ? { name } : {}),
  cwd: process.cwd(),
  policy: "accept",
  isShuttingDown: () => false,
});

await until("the endpoint to bind", () => listener.ref() !== undefined, 60_000);
process.stdout.write(JSON.stringify({ role, ref: listener.ref() }) + "\n");

if (role === "sender") {
  let peer;
  await until(
    "the peer to appear",
    async () => {
      const rows = await listPeers({ refresh: true, selfSessionId: sessionId });
      peer = rows.find((row) => row.sessionId !== sessionId);
      return peer !== undefined;
    },
    120_000,
  );
  const result = await sendToPeer(peer, "hello across processes");
  process.stdout.write(JSON.stringify({ role, result }) + "\n");
} else {
  await until("a frame to arrive", () => existsSync(out) && readFileSync(out, "utf8").trim().length > 0, 120_000);
}

listener.stop();
process.stdout.write(JSON.stringify({ role, stopped: listener.ref() === undefined }) + "\n");
