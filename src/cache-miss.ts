/**
 * cache-miss.ts — a child's cache miss, as pi detects and words it on the main session (#372).
 *
 * pi shows a "Cache miss" notice when an assistant message re-bills prompt tokens the previous request had cached, but
 * only in the session that paid it: a subagent's miss is visible in its own view, never on the main session where the
 * user usually is. pi exports neither the detection (`detectCacheMiss`, `dist/core/cache-stats.js`) nor the notice
 * (`addCacheMissNotice`, `dist/modes/interactive/interactive-mode.js`), so both are ported here, rule for rule;
 * `test/cache-miss.test.ts` holds the detection against pi's own on the same entries.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** pi's prompt-cache TTL: an idle gap past it is named as the likely cause. */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** Per-turn misses at or below this are cache breakpoint granularity noise. */
const NOISE_FLOOR_TOKENS = 1024;

/** A counted cache miss on one assistant message: pi's `CacheMiss`. */
export interface CacheMiss {
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  modelChanged: boolean;
}

/** The pricing lookup the detection needs, satisfied by pi's `ModelRuntime`. Cost is $/million tokens. */
export interface ModelPriceSource {
  getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

interface PreviousRequest {
  promptTokens: number;
  modelKey: string;
  timestamp: number;
  reportedCache: boolean;
}

/** The model that served the request, so configured and served ids spelled differently do not read as a switch. */
function servedModelKey(message: AssistantMessage): string {
  return `${message.provider}/${message.responseModel ?? message.model}`;
}

function detectMiss(prev: PreviousRequest | undefined, message: AssistantMessage, models: ModelPriceSource): CacheMiss | undefined {
  const usage = message.usage;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  // A zero-cache turn only counts when cache activity was reported before: on a cache-read-only provider that is a
  // total miss, on one that never reports caching it means nothing.
  if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) return undefined;
  const missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
  if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;
  // Missed tokens land in the input or cacheWrite buckets, so the paid rate comes from this message's own breakdown.
  const paidTokens = usage.input + usage.cacheWrite;
  const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
  const readPerToken = usage.cacheRead > 0
    ? usage.cost.cacheRead / usage.cacheRead
    : (models.getModel(message.provider, message.model)?.cost.cacheRead ?? 0) / 1_000_000;
  return {
    missedTokens,
    missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
    idleMs: Math.max(0, message.timestamp - prev.timestamp),
    modelChanged: servedModelKey(message) !== prev.modelKey,
  };
}

function asPreviousRequest(message: AssistantMessage, reportedCache: boolean): PreviousRequest | undefined {
  const usage = message.usage;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  if (promptTokens <= 0) return undefined;
  return { promptTokens, modelKey: servedModelKey(message), timestamp: message.timestamp, reportedCache: reportedCache || usage.cacheRead + usage.cacheWrite > 0 };
}

/** The last request a new message is measured against: pi's `scan(...).prev`. */
function previousRequest(entries: readonly SessionEntry[]): PreviousRequest | undefined {
  let prev: PreviousRequest | undefined;
  for (const entry of entries) {
    // The context legitimately changed; a model switch is not exempt, it re-bills the full prompt.
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      prev = undefined;
    } else if (entry.type === "usage" && entry.kind === "cache_warm") {
      const promptTokens = entry.usage.input + entry.usage.cacheRead + entry.usage.cacheWrite;
      if (promptTokens > 0) prev = { promptTokens, modelKey: `${entry.provider}/${entry.model}`, timestamp: Date.parse(entry.timestamp), reportedCache: true };
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      prev = asPreviousRequest(entry.message, prev?.reportedCache ?? false) ?? prev;
    }
  }
  return prev;
}

/**
 * pi's `detectCacheMiss`: the miss a just-completed assistant message paid, measured against the request before it.
 * `entries` must not contain `message`; one that already does is measured against the request before it all the same.
 */
export function detectCacheMiss(entries: readonly SessionEntry[], message: AssistantMessage, models: ModelPriceSource): CacheMiss | undefined {
  const before = entries.filter((entry) => !(entry.type === "message" && entry.message === message));
  return detectMiss(previousRequest(before), message, models);
}

/** pi's footer `formatTokens`. */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/**
 * pi's cache-miss notice for an agent, or undefined below pi's own threshold (20k tokens and $0.10): "Cache miss in
 * agent <ref>: 45k tokens re-billed (~$0.12)", with pi's cause after the ref when it names one.
 */
export function cacheMissNoticeText(agentRef: string, miss: CacheMiss): string | undefined {
  if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return undefined;
  const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
  const cause = miss.modelChanged
    ? " after model switch"
    : miss.idleMs >= CACHE_TTL_MS
      ? ` after ${Math.round(miss.idleMs / 60_000)}m idle`
      : "";
  return `Cache miss in agent ${agentRef}${cause}: ${formatTokens(miss.missedTokens)} tokens re-billed${cost}`;
}
