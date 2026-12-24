/**
 * cache-miss.ts — when an answer re-billed prompt tokens the request before it had cached, why, and the sentence for it.
 *
 * pi's own rule (`dist/core/cache-stats.js`) and notice (`addCacheMissNotice`, `dist/modes/interactive/interactive-mode.js`),
 * which pi does not export, over a history any host can describe: its answers, its resets and its cache refreshes.
 * `test/cache-miss.test.ts` holds the result against pi's own on the same entries.
 */

/** pi's prompt-cache TTL: an idle gap past it is named as the likely cause. */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** Per-turn misses at or below this are cache breakpoint granularity noise. */
const NOISE_FLOOR_TOKENS = 1024;
/** pi's notice threshold: either one is enough. */
const NOTICE_TOKENS = 20_000;
const NOTICE_COST = 0.1;

/** A counted cache miss on one answer: pi's `CacheMiss`. */
export interface CacheMiss {
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  modelChanged: boolean;
  /** Set when the request was the first after a rewind past a compaction or a clear. */
  rewoundPast?: RewoundPast;
}

/** What a rewind went back over: the marker that had started the context anew. */
export type RewoundPast = "compaction" | "clear";

/** A request's prompt tokens, by where they came from. */
export interface PromptUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What the rule reads of an answer; pi's `AssistantMessage` satisfies it. Costs are in dollars, `timestamp` in ms. */
export interface CacheAnswer {
  provider: string;
  model: string;
  /** The model that served the request, when the provider names it. */
  responseModel?: string;
  timestamp: number;
  usage: PromptUsage & { cost: PromptUsage };
}

/**
 * What happened in a conversation, as far as its prompt cache goes. `reset`: the context legitimately changed (a
 * compaction, a rewind), so the next prompt is new content, not re-billed content. `refresh`: a cache refresh.
 * `rewind`: the context is again the one `answer` ended, from before a compaction or a clear, so what that request had
 * cached is paid again. pi has no such notice (it treats every rewind as a reset); a host that says it reports this event.
 */
export type CacheEvent =
  | { kind: "answer"; answer: CacheAnswer }
  | { kind: "reset" }
  | { kind: "rewind"; past: RewoundPast; answer: CacheAnswer }
  | { kind: "refresh"; provider: string; model: string; timestamp: number; usage: PromptUsage };

/** The pricing lookup the detection needs, satisfied by pi's `ModelRuntime`. Cost is $/million tokens. */
export interface ModelPriceSource {
  getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

interface PreviousRequest {
  promptTokens: number;
  modelKey: string;
  timestamp: number;
  reportedCache: boolean;
  rewoundPast?: RewoundPast;
}

const promptOf = (usage: PromptUsage): number => usage.input + usage.cacheRead + usage.cacheWrite;

/** The model that served the request, so configured and served ids spelled differently do not read as a switch. */
const servedModelKey = (answer: CacheAnswer): string => `${answer.provider}/${answer.responseModel ?? answer.model}`;

/** The last request a new answer is measured against: pi's `scan(...).prev`. A model switch is no reset: it re-bills the full prompt. */
function previousRequest(before: Iterable<CacheEvent>): PreviousRequest | undefined {
  let prev: PreviousRequest | undefined;
  for (const event of before) {
    if (event.kind === "reset") {
      prev = undefined;
      continue;
    }
    const usage = event.kind === "refresh" ? event.usage : event.answer.usage;
    const promptTokens = promptOf(usage);
    if (promptTokens <= 0) continue;
    prev = event.kind === "refresh"
      ? { promptTokens, modelKey: `${event.provider}/${event.model}`, timestamp: event.timestamp, reportedCache: true }
      : {
        promptTokens,
        modelKey: servedModelKey(event.answer),
        timestamp: event.answer.timestamp,
        reportedCache: prev?.reportedCache === true || usage.cacheRead + usage.cacheWrite > 0,
        ...(event.kind === "rewind" ? { rewoundPast: event.past } : {}),
      };
  }
  return prev;
}

/** The miss `answer` paid, measured against the request before it. `before` is the history up to it, oldest first. */
export function findCacheMiss(before: Iterable<CacheEvent>, answer: CacheAnswer, models: ModelPriceSource): CacheMiss | undefined {
  const prev = previousRequest(before);
  const { usage } = answer;
  const promptTokens = promptOf(usage);
  // A zero-cache turn only counts when cache activity was reported before: on a cache-read-only provider that is a
  // total miss, on one that never reports caching it means nothing.
  if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) return undefined;
  const missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
  if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;
  // Missed tokens land in the input or cacheWrite buckets, so the paid rate comes from this answer's own breakdown.
  const paidTokens = usage.input + usage.cacheWrite;
  const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
  const readPerToken = usage.cacheRead > 0
    ? usage.cost.cacheRead / usage.cacheRead
    : (models.getModel(answer.provider, answer.model)?.cost.cacheRead ?? 0) / 1_000_000;
  return {
    missedTokens,
    missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
    idleMs: Math.max(0, answer.timestamp - prev.timestamp),
    modelChanged: servedModelKey(answer) !== prev.modelKey,
    ...(prev.rewoundPast === undefined ? {} : { rewoundPast: prev.rewoundPast }),
  };
}

/**
 * pi's `notices.cacheMisses` from the texts of its settings files, the global one first and a later one winning; off
 * unless a file switches it on. For a host without pi's `SettingsManager`. A text that is no JSON object is skipped.
 */
export function cacheMissesShown(...settings: (string | null | undefined)[]): boolean {
  let shown = false;
  for (const text of settings) {
    let file: { notices?: { cacheMisses?: unknown }; showCacheMissNotices?: unknown } | null;
    try {
      file = JSON.parse(text ?? "{}");
    } catch {
      continue;
    }
    // `showCacheMissNotices` is the setting's old name, which pi still reads.
    const said = file?.notices?.cacheMisses ?? file?.showCacheMissNotices;
    if (typeof said === "boolean") shown = said;
  }
  return shown;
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
 * pi's cache-miss notice, or undefined below pi's own threshold (20k tokens or $0.10): "Cache miss after 7m idle: 45k
 * tokens re-billed (~$0.12)". With `agentRef` it names the agent that paid: "Cache miss in agent <ref> after …".
 * A rewind past a compaction or a clear is named before pi's own causes: it is what made the request pay.
 */
export function cacheMissText(miss: CacheMiss, agentRef?: string): string | undefined {
  if (miss.missedTokens < NOTICE_TOKENS && miss.missedCost < NOTICE_COST) return undefined;
  const who = agentRef === undefined ? "" : ` in agent ${agentRef}`;
  const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
  const cause = miss.rewoundPast !== undefined
    ? ` after a rewind past a ${miss.rewoundPast}`
    : miss.modelChanged
      ? " after model switch"
      : miss.idleMs >= CACHE_TTL_MS
        ? ` after ${Math.round(miss.idleMs / 60_000)}m idle`
        : "";
  return `Cache miss${who}${cause}: ${formatTokens(miss.missedTokens)} tokens re-billed${cost}`;
}
