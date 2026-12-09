/**
 * peer-shutdown-wiring.test.ts — the shutdown ordering through the REAL extension
 * (src/index.ts): the root's peer endpoint stops before the native view teardown,
 * so a throw in that teardown cannot leave the endpoint bound into a session that
 * is going away.
 *
 * NativeTranscriptView.close() is the teardown that can throw after the view is
 * already marked closed (its restoreEditor/restoreFooter/reattach call into pi
 * internals). It is replaced here so the throw lands where the defect is, without
 * a TUI.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/ui/native-view.js", async () => {
  const actual = await vi.importActual<typeof import("../src/ui/native-view.js")>("../src/ui/native-view.js");
  /** Throws on its first close, then returns: a second shutdown can still stop whatever the first left behind. */
  class ThrowingCloseView {
    private threw = false;
    close(): void {
      if (this.threw) return;
      this.threw = true;
      throw new Error("restoreEditor threw");
    }
  }
  return { ...actual, NativeTranscriptView: ThrowingCloseView };
});

import subagentsExtension from "../src/index.js";
import { activePeer } from "../src/peer-transport.js";
import { makePi } from "./helpers/subagents-harness.js";

const SESSION_ID = "01a23d7e-1111-7111-8111-000000000001";

function ctx(cwd: string) {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    mode: undefined,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: {
      getSessionId: vi.fn(() => SESSION_ID),
      getSessionName: vi.fn(() => undefined),
      getHeader: vi.fn(() => null),
      getEntries: vi.fn(() => []),
      getBranch: vi.fn(() => []),
    },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

async function bound(peerDirectory: string): Promise<{ socketPath: string; metadataPath: string }> {
  const stem = SESSION_ID.slice(0, 8) + "-" + process.pid;
  const socketPath = join(peerDirectory, stem + ".sock");
  const metadataPath = join(peerDirectory, stem + ".json");
  for (let attempt = 0; attempt < 200 && activePeer() === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { socketPath, metadataPath };
}

describe("shutdown ordering", () => {
  let root = "";
  let peerDirectory = "";
  let prevCwd = "";
  let prevPeers: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-peers-shutdown-"));
    peerDirectory = join(root, "pi-agents");
    prevPeers = process.env.PI_AGENTS_DIR;
    process.env.PI_AGENTS_DIR = peerDirectory;
    prevCwd = process.cwd();
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(prevCwd);
    if (prevPeers === undefined) delete process.env.PI_AGENTS_DIR;
    else process.env.PI_AGENTS_DIR = prevPeers;
    rmSync(root, { recursive: true, force: true });
  });

  it("stops the endpoint before a view teardown that throws", async () => {
    const { pi, lifecycle } = makePi();
    subagentsExtension(pi);
    const sessionCtx = ctx(root);
    await lifecycle.get("session_start")({ reason: "startup" }, sessionCtx);
    const { socketPath, metadataPath } = await bound(peerDirectory);
    expect(activePeer()).toBeDefined();
    expect(existsSync(socketPath)).toBe(true);
    expect(existsSync(metadataPath)).toBe(true);

    const shutdown = lifecycle.get("session_shutdown");
    try {
      await expect(shutdown({ reason: "quit" }, sessionCtx)).rejects.toThrow("restoreEditor threw");
      // The throw is in the view teardown; the endpoint is already stopped, so nothing answers for a session that
      // is going away and no successor finds its own path taken.
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(metadataPath)).toBe(false);
      expect(activePeer()).toBeUndefined();
    } finally {
      // A head that stops after the teardown fails the assertions above with the endpoint still bound; this second
      // pass (the view throws once) stops it so a failed run leaves no listener behind.
      await shutdown({ reason: "quit" }, sessionCtx);
    }
  });
});
