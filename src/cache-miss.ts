/**
 * cache-miss.ts — a child's cache miss on the main session (#372), read from a pi session's entries.
 *
 * pi shows a "Cache miss" notice when an assistant message re-bills prompt tokens the previous request had cached, but
 * only in the session that paid it: a subagent's miss is visible in its own view, never on the main session where the
 * user usually is. The rule and the sentence are `src/shared/cache-miss.ts`; this file says what pi's entries mean to it.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type CacheEvent, type CacheMiss, findCacheMiss, type ModelPriceSource } from "./shared/cache-miss.js";

function* cacheEvents(entries: readonly SessionEntry[]): Generator<CacheEvent> {
  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "branch_summary") yield { kind: "reset" };
    else if (entry.type === "usage" && entry.kind === "cache_warm")
      yield { kind: "refresh", provider: entry.provider, model: entry.model, timestamp: Date.parse(entry.timestamp), usage: entry.usage };
    else if (entry.type === "message" && entry.message.role === "assistant") yield { kind: "answer", answer: entry.message };
  }
}

/**
 * pi's `detectCacheMiss`: the miss a just-completed assistant message paid, measured against the request before it.
 * `entries` must not yet contain `message`: pi calls `message_end` listeners before it persists the message.
 */
export function detectCacheMiss(entries: readonly SessionEntry[], message: AssistantMessage, models: ModelPriceSource): CacheMiss | undefined {
  return findCacheMiss(cacheEvents(entries), message, models);
}
