/**
 * cache-miss.test.ts — the port of pi's cache-miss detection and notice (#372).
 *
 * pi exports neither `detectCacheMiss` nor its notice, so src/shared/cache-miss.ts carries both. The detection is held
 * against pi's own (`dist/core/cache-stats.js` in the installed pi) on the same entries, so a pi change that the port
 * missed fails here; the notice is pinned against pi's wording (`addCacheMissNotice`) with the agent named.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type SessionEntry, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { detectCacheMiss as piDetectCacheMiss } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-stats.js";
import { detectCacheMiss } from "../src/cache-miss.js";
import { type CacheMiss, cacheMissesShown, cacheMissText, findCacheMiss } from "../src/shared/cache-miss.js";

const MINUTE = 60_000;

/** Prices in $/million tokens: input 3, cache write 3.75, cache read 0.3 (an Anthropic Sonnet-class price). */
const models = { getModel: () => ({ cost: { cacheRead: 0.3 } }) };

interface Usage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function assistant(usage: Usage, timestamp: number, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const cost = { input: (input * 3) / 1e6, output: 0, cacheRead: (cacheRead * 0.3) / 1e6, cacheWrite: (cacheWrite * 3.75) / 1e6, total: 0 };
  cost.total = cost.input + cost.cacheRead + cost.cacheWrite;
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet",
    usage: { input, output: 100, cacheRead, cacheWrite, totalTokens: input + cacheRead + cacheWrite + 100, cost },
    stopReason: "stop",
    timestamp,
    ...extra,
  } as AssistantMessage;
}

let seq = 0;
const entry = (message: AssistantMessage): SessionEntry =>
  ({ type: "message", id: `m${seq++}`, parentId: null, timestamp: new Date(message.timestamp).toISOString(), message }) as SessionEntry;
const compaction = (): SessionEntry =>
  ({ type: "compaction", id: `c${seq++}`, parentId: null, timestamp: new Date(0).toISOString(), summary: "s", firstKeptEntryId: "x", tokensBefore: 1 }) as unknown as SessionEntry;
const cacheWarm = (promptTokens: number, timestamp: number): SessionEntry =>
  ({
    type: "usage",
    kind: "cache_warm",
    id: `u${seq++}`,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    provider: "anthropic",
    model: "claude-sonnet",
    usage: { input: 0, output: 1, cacheRead: promptTokens, cacheWrite: 0, totalTokens: promptTokens + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }) as unknown as SessionEntry;

/** A warm first turn: 50k prompt tokens written to the cache. */
const warm = entry(assistant({ input: 200, cacheWrite: 50_000 }, 0));

/** Every case: the entries before the message, and the message pi's `message_end` hands over. */
const cases: Record<string, { entries: SessionEntry[]; message: AssistantMessage }> = {
  "the first turn": { entries: [], message: assistant({ input: 50_000 }, 0) },
  "a full hit": { entries: [warm], message: assistant({ input: 300, cacheRead: 50_000 }, MINUTE) },
  "a total miss after a warm turn": { entries: [warm], message: assistant({ input: 300, cacheWrite: 50_200 }, MINUTE) },
  "a cache-read-only provider's zero-cache turn": {
    entries: [entry(assistant({ input: 200, cacheRead: 50_000 }, 0))],
    message: assistant({ input: 50_300 }, MINUTE),
  },
  "a provider that never reports caching": {
    entries: [entry(assistant({ input: 50_000 }, 0))],
    message: assistant({ input: 50_300 }, MINUTE),
  },
  "a miss at the noise floor": { entries: [warm], message: assistant({ input: 300, cacheRead: 49_200, cacheWrite: 1_024 }, MINUTE) },
  "a miss just above the noise floor": { entries: [warm], message: assistant({ input: 300, cacheRead: 48_700, cacheWrite: 1_524 }, MINUTE) },
  "a miss after an idle gap past the TTL": { entries: [warm], message: assistant({ input: 300, cacheWrite: 50_200 }, 7 * MINUTE) },
  "a miss after a model switch": {
    entries: [warm],
    message: assistant({ input: 300, cacheWrite: 50_200 }, MINUTE, { model: "claude-opus" }),
  },
  "a served id spelled another way, which is no switch": {
    entries: [entry(assistant({ input: 200, cacheWrite: 50_000 }, 0, { responseModel: "claude-sonnet-x" }))],
    message: assistant({ input: 300, cacheWrite: 50_200 }, MINUTE, { model: "claude-sonnet-alias", responseModel: "claude-sonnet-x" }),
  },
  "a turn after a compaction": { entries: [warm, compaction()], message: assistant({ input: 300, cacheWrite: 20_000 }, MINUTE) },
  "a turn after a cache warm": { entries: [warm, cacheWarm(60_000, 2 * MINUTE)], message: assistant({ input: 300, cacheWrite: 60_000 }, 3 * MINUTE) },
  "a miss priced from the model when nothing was read": { entries: [warm], message: assistant({ cacheWrite: 50_000 }, MINUTE) },
};

describe("detectCacheMiss, held against pi's own", () => {
  for (const [name, { entries, message }] of Object.entries(cases)) {
    it(`agrees with pi on ${name}`, () => {
      expect(detectCacheMiss(entries, message, models)).toEqual(piDetectCacheMiss(entries, message, models));
    });
  }

  it("counts what pi counts, so the cases above are not all empty", () => {
    const floor = cases["a miss at the noise floor"];
    expect(detectCacheMiss(floor.entries, floor.message, models)).toBeUndefined();
    const above = cases["a miss just above the noise floor"];
    expect(detectCacheMiss(above.entries, above.message, models)?.missedTokens).toBe(1_500);
    const counted = Object.values(cases).filter(({ entries, message }) => detectCacheMiss(entries, message, models) !== undefined);
    expect(counted.length).toBeGreaterThanOrEqual(5);
    const total = cases["a total miss after a warm turn"];
    expect(detectCacheMiss(total.entries, total.message, models)).toMatchObject({ missedTokens: 50_200, modelChanged: false, idleMs: MINUTE });
  });

});

describe("cacheMissesShown, held against pi's SettingsManager", () => {
  const on = '{"notices":{"cacheMisses":true}}';
  const off = '{"notices":{"cacheMisses":false}}';
  const files: Record<string, [global: string | undefined, project: string | undefined]> = {
    "no file": [undefined, undefined],
    "other settings only": ['{"theme":"dark","notices":{"cacheWarming":true}}', undefined],
    "on in the global file": [on, undefined],
    "on globally, off in the project": [on, off],
    "off globally, on in the project": [off, on],
    "the old name": ['{"showCacheMissNotices":true}', undefined],
    "the old name against the new one": ['{"showCacheMissNotices":true,"notices":{"cacheMisses":false}}', undefined],
    "a file that is no JSON": ["{", undefined],
  };
  for (const [name, [global, project]] of Object.entries(files)) {
    it(`agrees with pi on ${name}`, () => {
      const root = mkdtempSync(join(tmpdir(), "cache-misses-shown-"));
      try {
        const agentDir = join(root, "agent");
        const cwd = join(root, "project");
        mkdirSync(agentDir);
        mkdirSync(join(cwd, ".pi"), { recursive: true });
        if (global !== undefined) writeFileSync(join(agentDir, "settings.json"), global);
        if (project !== undefined) writeFileSync(join(cwd, ".pi", "settings.json"), project);
        const pi = SettingsManager.create(cwd, agentDir, { projectTrusted: true }).getNotices().cacheMisses;
        expect(cacheMissesShown(global, project)).toBe(pi);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("findCacheMiss after a rewind past a compaction or a clear", () => {
  const anchor = assistant({ input: 200, cacheRead: 150_000 }, 0);
  const rewound = [{ kind: "reset" }, { kind: "rewind", past: "compaction", answer: anchor }] as const;

  it("measures the request against the one the context went back to, and names the rewind before pi's causes", () => {
    const miss = findCacheMiss(rewound, assistant({ input: 300, cacheRead: 4_000, cacheWrite: 147_000 }, 60 * MINUTE, { model: "claude-opus" }), models)!;
    expect(miss).toMatchObject({ missedTokens: 146_200, rewoundPast: "compaction" });
    expect(cacheMissText(miss)).toBe("Cache miss after a rewind past a compaction: 146k tokens re-billed (~$0.50)");
    expect(cacheMissText({ ...miss, rewoundPast: "clear" }, "reviewer")).toBe("Cache miss in agent reviewer after a rewind past a clear: 146k tokens re-billed (~$0.50)");
  });

  it("is silent while the old cache still lives", () => {
    expect(findCacheMiss(rewound, assistant({ input: 900, cacheRead: 150_000 }, MINUTE), models)).toBeUndefined();
  });

  it("names it once: the request after that is measured against its own", () => {
    const paid = { kind: "answer", answer: assistant({ input: 300, cacheWrite: 151_000 }, MINUTE) } as const;
    const next = findCacheMiss([...rewound, paid], assistant({ input: 151_500 }, 2 * MINUTE), models)!;
    expect(next.missedTokens).toBe(151_300);
    expect(next).not.toHaveProperty("rewoundPast");
  });
});

describe("cacheMissText", () => {
  const miss = (over: Partial<CacheMiss>): CacheMiss => ({ missedTokens: 45_000, missedCost: 0.12, idleMs: MINUTE, modelChanged: false, ...over });

  it("words a miss as pi does, naming the agent", () => {
    expect(cacheMissText(miss({}), "reviewer")).toBe("Cache miss in agent reviewer: 45k tokens re-billed (~$0.12)");
  });

  it("words the main agent's own miss as pi's notice, with no agent named", () => {
    expect(cacheMissText(miss({}))).toBe("Cache miss: 45k tokens re-billed (~$0.12)");
    expect(cacheMissText(miss({ modelChanged: true }))).toBe("Cache miss after model switch: 45k tokens re-billed (~$0.12)");
    expect(cacheMissText(miss({ idleMs: 7 * MINUTE }))).toBe("Cache miss after 7m idle: 45k tokens re-billed (~$0.12)");
  });

  it("names pi's causes: a model switch first, then an idle gap past the TTL", () => {
    expect(cacheMissText(miss({ modelChanged: true, idleMs: 10 * MINUTE }), "a1b2c3")).toBe(
      "Cache miss in agent a1b2c3 after model switch: 45k tokens re-billed (~$0.12)",
    );
    expect(cacheMissText(miss({ idleMs: 7 * MINUTE }), "a1b2c3")).toBe("Cache miss in agent a1b2c3 after 7m idle: 45k tokens re-billed (~$0.12)");
  });

  it("stays silent below pi's threshold, and drops a cost under a cent", () => {
    expect(cacheMissText(miss({ missedTokens: 19_999, missedCost: 0.09 }), "r")).toBeUndefined();
    expect(cacheMissText(miss({ missedTokens: 20_000, missedCost: 0.005 }), "r")).toBe("Cache miss in agent r: 20k tokens re-billed");
    expect(cacheMissText(miss({ missedTokens: 5_000, missedCost: 0.1 }), "r")).toBe("Cache miss in agent r: 5.0k tokens re-billed (~$0.10)");
    expect(cacheMissText(miss({ missedTokens: 1_500_000, missedCost: 4.5 }), "r")).toBe("Cache miss in agent r: 1.5M tokens re-billed (~$4.50)");
  });
});
