/**
 * usage-accounted.test.ts — the durable half of #215, rewritten for #272: what a startup reads back
 * as already booked, what it books, and what a removal no longer has to write.
 *
 * The unit rows live in usage-recovery.test.ts and usage.test.ts; these drive the registered
 * lifecycle handlers with a real parent entry list and real child session files, so a missing wiring
 * (the stamp not written, the entries not read, the removal still waiting on a writer) fails here.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { attachSessionLifecycle, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { ACCOUNTED_ENTRY, ACCOUNTED_VERSION, LEDGER_VERSION, type SpawnedLedgerEntry } from "../src/ledger.js";
import { ownEntries } from "../src/session-role.js";
import type { AgentRecord } from "../src/types.js";
import { bookedSubagentUsage, type LifetimeUsage } from "../src/usage.js";
import { MANAGER_KEY, makePi, spawnCtx } from "./helpers/subagents-harness.js";

const usage = (input: number, output = 0, cost = 0): Usage => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

function custom(customType: string, data: unknown): SessionEntry {
  return { type: "custom", id: `e-${Math.random()}`, parentId: null, timestamp: new Date().toISOString(), customType, data } as SessionEntry;
}

function spawnEntry(id: string, sessionFile: string, parentId?: string): SessionEntry {
  const data: SpawnedLedgerEntry = {
    v: LEDGER_VERSION, id, type: "general-purpose", description: id, sessionFile, parentId,
    persistSession: true, spawnedAt: 1, ownerPid: 1,
  };
  return custom("subagent-spawned", data);
}

function accountedEntry(claims: Record<string, { total: LifetimeUsage }>, v = ACCOUNTED_VERSION): SessionEntry {
  return custom(ACCOUNTED_ENTRY, { v, agents: claims });
}

function lifetime(total: Usage): LifetimeUsage {
  return { input: total.input, output: total.output, cacheWrite: total.cacheWrite, cacheRead: total.cacheRead, cost: total.cost.total };
}

/** A file total with the #247 breakdown its usage entry produces. */
function lifetimeOnAccount(total: Usage, account = "faux/faux-1"): LifetimeUsage {
  return { ...lifetime(total), byModel: { [account]: lifetime(total) } };
}

describe("durable usage accounting", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-accounted-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-accounted-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    process.chdir(cwd);
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    registerAgents(new Map());
    vi.mocked(runAgent).mockReset();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  /** A real child session file holding `spent`: the shape recovery opens. */
  function childFile(spent: Usage): string {
    const sm = SessionManager.create(cwd, join(cwd, "sessions"));
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "go" }] } as never);
    sm.appendUsage("test", "faux", "faux-1", spent);
    const file = sm.getSessionFile();
    if (!file) throw new Error("child session file was not written");
    return file;
  }

  function parentCtx(entries: SessionEntry[], header: unknown = null) {
    return {
      ...spawnCtx(cwd),
      hasUI: false,
      mode: "print",
      sessionManager: {
        getSessionId: () => "parent-session",
        getHeader: () => header,
        getEntries: () => entries,
        appendCustomEntry: vi.fn(),
        getSessionFile: () => join(cwd, "parent.jsonl"),
      },
    } as never;
  }

  /**
   * A root activation backed by a real session file. Both writers are real: the stamp goes through
   * `appendEntry`, and a booked read through `appendUsage`, so the next activation reads back
   * exactly what this one persisted — which is the property recovery rests on.
   */
  function bootOnFile(existingFile?: string) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({}));
    const sm = existingFile ? SessionManager.open(existingFile, undefined, cwd) : SessionManager.create(cwd, join(cwd, "parent-sessions"));
    // A stamp written before the session's first flush never reaches the file, so open with one message.
    if (!existingFile) sm.appendMessage({ role: "user", content: [{ type: "text", text: "go" }] } as never);
    const { pi, tools, lifecycle } = makePi();
    pi.appendEntry.mockImplementation((customType: string, data: unknown) => { sm.appendCustomEntry(customType, data); });
    pi.appendUsage.mockImplementation((record: UsageRecord) => { sm.appendUsage(record.kind, record.provider, record.model, record.usage, record.note); });
    subagentsExtension(pi);
    const file = sm.getSessionFile();
    if (!file) throw new Error("parent session file was not written");
    return { pi, tools, lifecycle, sm, file };
  }

  /** The session_start context for an activation backed by `sm`. */
  function ctxOn(sm: SessionManager) {
    return { ...spawnCtx(cwd), hasUI: false, mode: "print", sessionManager: sm } as never;
  }

  type Lifecycle = Map<string, (event: unknown, ctx: unknown) => unknown>;

  async function start(lifecycle: Lifecycle, entries: SessionEntry[], reason = "startup", header?: unknown) {
    await lifecycle.get("session_start")?.({ type: "session_start", reason }, parentCtx(entries, header));
  }

  function accountedWrites(pi: { appendEntry: { mock: { calls: unknown[][] } } }) {
    return pi.appendEntry.mock.calls
      .filter((call) => call[0] === ACCOUNTED_ENTRY)
      .map((call) => call[1] as { v: number; agents: Record<string, { total: LifetimeUsage }> });
  }

  function booked(pi: { appendUsage: { mock: { calls: unknown[][] } } }): UsageRecord[] {
    return pi.appendUsage.mock.calls.map((call) => call[0] as UsageRecord);
  }

  describe("startup", () => {
    it("stamps a pre-#272 file with a seed per spawn and books nothing", async () => {
      // Catches the upgrade inflation: a file with ledger spawns and no stamp must not book every
      // surviving child's whole lifetime on its first start.
      const { pi, lifecycle } = bootOnFile();
      const file = childFile(usage(100, 50));

      await start(lifecycle, [spawnEntry("a", file)]);

      expect(accountedWrites(pi).at(-1)?.agents.a).toEqual({ total: lifetimeOnAccount(usage(100, 50)) });
      expect(booked(pi)).toEqual([]);
    });

    it("treats a marker-era v1 stamp as legacy: it seeds and books nothing", async () => {
      // A v1 stamp was written by a release that pooled spend and booked it later. Its claims are not
      // this build's grammar, and its file has spend this build never booked — so it is seeded whole,
      // exactly like a file with no stamp at all.
      const { pi, lifecycle } = bootOnFile();
      const file = childFile(usage(100, 50));
      const v1 = accountedEntry({ a: { total: lifetime(usage(10)) } }, LEDGER_VERSION);

      await start(lifecycle, [spawnEntry("a", file), v1]);

      expect(accountedWrites(pi).at(-1)?.v).toBe(ACCOUNTED_VERSION);
      expect(accountedWrites(pi).at(-1)?.agents.a?.total.input).toBe(100);
      expect(booked(pi)).toEqual([]);
    });

    it("books the gap between what the file booked and the child's file", async () => {
      // The stamped-file case: a seed covers the file as it stood, and everything after it is real
      // spend the parent was never told about.
      const { pi, lifecycle } = bootOnFile();
      const file = childFile(usage(300, 0));

      await start(lifecycle, [spawnEntry("a", file), accountedEntry({ a: { total: lifetimeOnAccount(usage(100)) } })]);

      const entries = booked(pi);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        kind: "subagent",
        provider: "faux",
        model: "faux-1",
        note: "a",
        usage: { input: 200, output: 0, totalTokens: 200 },
      });
      // A stamped file writes its own empty stamp, not a second seed.
      expect(accountedWrites(pi).at(-1)?.agents).toEqual({});
    });

    it("books only the gap left after the file's own usage entries", async () => {
      // The live sequence: a read booked 200 into the file as a usage entry, and the child's file
      // then grew to 300. Booking 200 again is the double count this sums away.
      const { pi, lifecycle } = bootOnFile();
      const file = childFile(usage(300, 0));
      const sm = SessionManager.create(cwd, join(cwd, "sessions"));
      sm.appendUsage("subagent", "faux", "faux-1", usage(200), "a");
      const bookedEntry = sm.getEntries().find((entry) => entry.type === "usage");
      if (!bookedEntry) throw new Error("booked entry was not written");

      await start(lifecycle, [spawnEntry("a", file), bookedEntry, accountedEntry({})]);

      expect(booked(pi)).toHaveLength(1);
      expect(booked(pi)[0].usage.input).toBe(100);
    });

    it("books nothing on a second start over its own booking", async () => {
      // Exactly-once is the whole contract: the entry this start wrote is read back by the next one.
      const first = bootOnFile();
      const file = childFile(usage(300, 0));
      await start(first.lifecycle, [spawnEntry("a", file), accountedEntry({ a: { total: lifetime(usage(100)) } })]);
      expect(booked(first.pi)).toHaveLength(1);

      const second = bootOnFile(first.file);
      await second.lifecycle.get("session_start")?.({ type: "session_start", reason: "startup" }, ctxOn(second.sm));

      expect(booked(second.pi)).toEqual([]);
    });

    it("files spend with no account under the model it was booked with, and reads it back as unattributed", async () => {
      // A delta whose breakdown is missing cannot name an account. It is booked under the record's
      // model with a marker in the note, so the next start does not read it back as that model's spend.
      const { pi, lifecycle } = bootOnFile();
      const file = join(cwd, "unattributed.jsonl");
      const sm = SessionManager.create(cwd, join(cwd, "sessions"));
      sm.appendMessage({ role: "user", content: [{ type: "text", text: "go" }] } as never);
      sm.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "read", content: [], isError: false, timestamp: new Date().toISOString(), usage: usage(40) } as never);
      writeFileSync(file, "");
      const walked = sm.getSessionFile();
      if (!walked) throw new Error("child file not written");

      await start(lifecycle, [spawnEntry("a", walked), accountedEntry({})]);

      const entries = booked(pi);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ provider: "subagents", model: "unattributed", note: "a unattributed" });
      expect(entries[0].usage.input).toBe(40);
      // A stamped file writes its own empty stamp, not a seed.
      expect(accountedWrites(pi).at(-1)?.agents).toEqual({});
    });

    it("writes its own stamp for a fork without recovering copied spawns", async () => {
      // A fork inherits its source's entries, but ownEntries drops entries no newer than its header.
      // It must stamp its own file so the copied ledger never looks legacy on the next start.
      const { pi, lifecycle } = bootOnFile();
      const copied = spawnEntry("source-agent", childFile(usage(100, 50)));
      const header = {
        type: "session",
        id: "fork-id",
        timestamp: "2099-01-01T00:00:00.000Z",
        parentSession: join(cwd, "source.jsonl"),
      };

      await start(lifecycle, [copied], "fork", header);

      expect(accountedWrites(pi).at(-1)?.agents).toEqual({});
      expect(booked(pi)).toEqual([]);
    });

    it("logs a failed format stamp and still runs session_start recovery", async () => {
      // A synchronous append failure here must not turn startup into an extension init failure.
      // The stamp may be lost (at most one later over-book), but recovery and tool use continue.
      const { pi, lifecycle } = bootOnFile();
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      pi.appendEntry.mockImplementation(() => { throw new Error("disk full"); });

      await expect(start(lifecycle, [])).resolves.toBeUndefined();

      expect(warning).toHaveBeenCalledWith(expect.stringContaining("accounted entry write failed"));
      expect(lifecycle.has("message_end")).toBe(true);
    });

    it("books nothing for a stamped file whose walk found nothing", async () => {
      const { pi, lifecycle } = bootOnFile();

      await start(lifecycle, [accountedEntry({})]);

      expect(booked(pi)).toEqual([]);
    });
  });

  describe("fork claims", () => {
    it("does not count the source's copied subagent entries as its own claims", () => {
      // A fork copies its source's entries. Reading the copied ones as booked would make the fork
      // skip spend its own copy of the ledger never got billed for, so ownEntries drops them before
      // bookedSubagentUsage sums anything.
      const header = {
        type: "session",
        id: "fork-id",
        timestamp: "2099-01-01T00:00:00.000Z",
        parentSession: join(cwd, "source.jsonl"),
      };
      const usageEntry = (id: string, input: number, timestamp: string): SessionEntry => ({
        type: "usage", id, parentId: null, timestamp,
        kind: "subagent", provider: "faux", model: "faux-1", usage: usage(input), note: "a",
      }) as SessionEntry;
      const copied = usageEntry("copied", 100, "2000-01-01T00:00:00.000Z");
      const own = usageEntry("own", 10, "2099-01-01T00:00:01.000Z");

      const booked = bookedSubagentUsage(ownEntries(header, [copied, own]));

      expect([...booked.keys()]).toEqual(["a"]);
      expect(booked.get("a")?.input).toBe(10);
    });
  });

  describe("resume of a stamped file", () => {
    /**
     * A parent file from an earlier run: its stamp, a spawn entry for a child whose file spent
     * `spent`, and optionally a usage entry for spend a live read already booked.
     */
    function parentFileWith(spent: Usage, bookedInput = 0, id = "a"): { file: string; childFile: string } {
      const child = SessionManager.create(cwd, join(cwd, "sessions"));
      child.appendMessage({ role: "user", content: [{ type: "text", text: "go" }] } as never);
      child.appendUsage("test", "faux", "faux-1", spent);
      const childSessionFile = child.getSessionFile();
      if (!childSessionFile) throw new Error("child session file was not written");

      const parent = SessionManager.create(cwd, join(cwd, "parent-sessions"));
      parent.appendMessage({ role: "user", content: [{ type: "text", text: "go" }] } as never);
      parent.appendCustomEntry(ACCOUNTED_ENTRY, { v: ACCOUNTED_VERSION, agents: {} });
      parent.appendCustomEntry("subagent-spawned", {
        v: LEDGER_VERSION, id, type: "general-purpose", description: id, sessionFile: childSessionFile,
        persistSession: true, spawnedAt: 1, ownerPid: 1,
      } satisfies SpawnedLedgerEntry);
      if (bookedInput > 0) parent.appendUsage("subagent", "faux", "faux-1", usage(bookedInput), id);
      const file = parent.getSessionFile();
      if (!file) throw new Error("parent session file was not written");
      return { file, childFile: childSessionFile };
    }

    it("books a child's file growth that no read booked", async () => {
      // The crash/resume path: the child's file has spend, the parent's has no entry for it. Booking
      // it once on the resume is what keeps a delegating session's total honest after a quit.
      const { file, childFile } = parentFileWith(usage(100, 50));
      const { pi, lifecycle, sm } = bootOnFile(file);

      await lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, ctxOn(sm));

      expect(booked(pi)).toHaveLength(1);
      expect(booked(pi)[0]).toMatchObject({
        kind: "subagent",
        provider: "faux",
        model: "faux-1",
        note: "a",
        usage: { input: 100, output: 50, totalTokens: 150 },
      });
      expect(existsSync(childFile)).toBe(true);
      // The resume wrote its own empty stamp again — not a legacy seed of the total it just booked.
      expect(accountedWrites(pi).at(-1)?.agents).toEqual({});
    });

    it("books only the growth past the entries the file already carries", async () => {
      // A live read booked 40 before the quit; the file grew to 100 after it. Booking 100 again is
      // the double count the entries exist to prevent.
      const { file } = parentFileWith(usage(100), 40);
      const { pi, lifecycle, sm } = bootOnFile(file);

      await lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, ctxOn(sm));

      expect(booked(pi)).toHaveLength(1);
      expect(booked(pi)[0].usage.input).toBe(60);
    });

    it("books nothing on a second resume over its own booking", async () => {
      // Exactly-once through the file: the entry the first resume wrote is read back by the second.
      const { file } = parentFileWith(usage(100));
      const first = bootOnFile(file);
      await first.lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, ctxOn(first.sm));
      expect(booked(first.pi)).toHaveLength(1);

      const second = bootOnFile(first.file);
      await second.lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, ctxOn(second.sm));

      expect(booked(second.pi)).toEqual([]);
    });
  });

  describe("removal", () => {
    /** A run that spends, settles, and leaves a session file behind for the removal path. */
    function settleWithFile(spent: Usage): string {
      const file = join(cwd, `settled-${Math.random()}.jsonl`);
      writeFileSync(file, "{}\n");
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
        const stats = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
        const session = {
          stats,
          getSessionStats: () => ({ tokens: { ...stats }, cost: stats.cost }),
          dispose: vi.fn(),
          subscribe: () => () => {},
          isStreaming: false,
          abort: vi.fn(),
          steer: vi.fn(),
          agent: { state: { isStreaming: false }, hasQueuedMessages: () => false },
          clearQueue: () => ({ steering: [], followUp: [] }),
          sessionManager: { getSessionId: () => "child", getSessionFile: () => file, getHeader: () => ({ type: "session" }), getEntries: () => [] },
        };
        options.onSessionCreated?.(session as never, attachSessionLifecycle(session as never));
        stats.input += spent.input;
        stats.output += spent.output;
        stats.cost += spent.cost.total;
        options.onUsage?.();
        return { responseText: "done", session: session as never, aborted: false, steered: false };
      });
      return file;
    }

    async function spawnRun(tools: Map<string, unknown>): Promise<void> {
      const agent = tools.get("Agent") as { execute(id: string, params: Record<string, unknown>, s?: unknown, u?: unknown, c?: unknown): Promise<unknown> };
      await agent.execute("tc-1", { prompt: "go", description: "spend", subagent_type: "general-purpose" }, undefined, undefined, spawnCtx(cwd));
      const manager = (globalThis as Record<symbol, { listAgents(): AgentRecord[] }>)[MANAGER_KEY];
      await manager.listAgents()[0]?.promise;
    }

    it("unlinks a settled child's file without writing an accounted entry first", async () => {
      // #272 removed the removal claim: a settled run's spend was booked at its last read, so nothing
      // has to be journaled before the only other copy goes.
      const { pi, tools, lifecycle } = bootOnFile();
      await start(lifecycle, []);
      const file = settleWithFile(usage(100, 50));
      await spawnRun(tools);
      const stamps = accountedWrites(pi).length;

      await lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, parentCtx([]));

      expect(accountedWrites(pi)).toHaveLength(stamps);
      expect(existsSync(file)).toBe(false);
    });
  });
});
