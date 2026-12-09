/** usage.ts — Token usage: shapes, accumulator operators, session-stats readers. */

import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { ownEntries } from "./session-role.js";

/**
 * Lifetime usage components: one session's cumulative spend. A record's value is read from
 * upstream `getSessionStats()`, which sums every usage bucket pi counts over the whole session
 * file, so compaction cannot shrink it. cacheRead is excluded from `getLifetimeTotal` because
 * each turn's cacheRead is the cumulative cached prefix re-read on that one
 * call — summing across turns counts the prefix N times. See issue #38.
 *
 * That exclusion is about this *display* total, not about what was billed: the
 * prefix really is re-read and re-charged on every call. So `cacheRead` is
 * accumulated here anyway, kept out of `getLifetimeTotal` and used only where
 * billing is the question — reporting to the parent session, whose own messages
 * pi counts the same way (`addUsageToTotals`). Reporting 0 there would make a
 * subagent's rows count differently from every other row in one total.
 *
 * `cost` is a plain sum for the same reason: it is what pi charged for that one
 * message (`usage.cost.total`, priced from the model's rates), not a cumulative
 * figure. Both are optional because a model with no pricing data reports no
 * cost, and because every accumulator predates them; absent reads as 0.
 *
 * `byModel` splits those same totals by the `provider/model` account that billed them (issue
 * #247): one subagent can rotate accounts, switch models, or roll up nested children on other
 * accounts, so one model per record cannot describe it. Every carrier of a LifetimeUsage — the
 * record and its DTO, a ledger claim, a booked usage entry — moves it by value, so the breakdown
 * rides along with no second channel. Absent means "no breakdown known" (a claim or hand-over from
 * an older release) or "nothing spent"; it is never an empty object, so a reader that finds it may
 * rely on it summing to the totals whenever every part was attributed. Keys are
 * `<provider>/<model>`, or `UNATTRIBUTED_USAGE_KEY` for spend pi recorded without either.
 */
export type LifetimeUsage = UsageTotals & { byModel?: Record<string, UsageTotals> };

/** The five accumulated fields: one account's share, or a whole session's. Split out so a breakdown cannot nest one. */
export type UsageTotals = { input: number; output: number; cacheWrite: number; cacheRead?: number; cost?: number };

/**
 * The `byModel` key for spend pi recorded with no provider or model: a compaction or branch
 * summary's `usage` and a tool result's own `usage`. Never `"model in effect"`: pi resolves a
 * virtual or routed selection to a physical model per summarization request
 * (`_getSummarizationRequestAuth`, agent-session.js:258-291 in pi 1.5.0), so the nearest
 * `model_change` can name the virtual model and the nearest assistant message another account,
 * and an extension-supplied summary has no model at all. A guess would bill an account that never
 * spent it; an explicit bucket keeps the total and admits what is unknown. pi tracks the missing
 * entry fields as earendil-works/pi#11090, and `summaryAccount` already reads them if present.
 *
 * Deliberately not pi's `"Tools/summaries"`: a tracker splits a key on `/` into a provider and a
 * model, and a key with no `/` cannot collide with an account.
 */
export const UNATTRIBUTED_USAGE_KEY = "unattributed";

/**
 * Sum of lifetime *token* components for DISPLAY, or 0 if undefined.
 * Deliberately excludes `cacheRead` (see above) and `cost` — that is money, not
 * tokens, and lives on the same object only because it accumulates on the same
 * events.
 */
export function getLifetimeTotal(u?: LifetimeUsage): number {
  return u ? u.input + u.output + u.cacheWrite : 0;
}

/** Accumulated cost in USD, or 0 when unpriced/undefined. */
export function getLifetimeCost(u?: LifetimeUsage): number {
  return u?.cost ?? 0;
}

/**
 * Add a usage delta into a target accumulator (mutates target). A delta that carries a breakdown
 * merges it key by key, which is also the nested roll-up: a descendant's account lands beside the
 * ancestor's own, never inside it, and two agents billed to one account add up under that key.
 *
 * Copy-on-write on the maps: the new breakdown is a fresh object with a fresh value for every key
 * the delta touched. The record's `lifetimeUsage`, `usageBaseline` and `foldedUsage` are shallow
 * copies of each other, so merging into a shared map would inflate the baseline and swallow the
 * record's next delta (the aliasing bug #218 fixed, one level down).
 *
 * A breakdown is all-or-nothing: the result keeps one only when it can still account for every
 * field it splits. A delta with a map added to totals that already spent without one would name
 * only the delta's accounts; a delta without one added to totals that have a map would leave that
 * map summing short. Both are reachable (a hand-over or claim from a release that predates #247, a
 * recovered ancestor whose folded child had none), so the map is dropped rather than shipped as a
 * partial claim. The one exception is totals that spent nothing yet: their map is empty by
 * definition, so the delta's is the whole truth and is adopted.
 *
 * Calling this on per-key totals, neither side has a map and nothing happens.
 */
export function addUsage(into: LifetimeUsage, delta: LifetimeUsage): void {
  const accounted = into.byModel !== undefined || isEmptyUsage(into);
  into.input += delta.input;
  into.output += delta.output;
  into.cacheWrite += delta.cacheWrite;
  if (delta.cacheRead) into.cacheRead = (into.cacheRead ?? 0) + delta.cacheRead;
  if (delta.cost) into.cost = (into.cost ?? 0) + delta.cost;
  if (delta.byModel && accounted) into.byModel = mergeByModel(into.byModel ?? {}, delta.byModel);
  else delete into.byModel;
}

/** Merge one breakdown into another, key by key. Never mutates either side's map or values. */
function mergeByModel(into: Record<string, UsageTotals>, delta: Record<string, UsageTotals>): Record<string, UsageTotals> {
  const merged: Record<string, UsageTotals> = { ...into };
  for (const [account, share] of Object.entries(delta)) {
    if (isEmptyUsage(share)) continue;
    const total = { ...(merged[account] ?? zeroUsage()) };
    addUsage(total, share);
    merged[account] = total;
  }
  return merged;
}

/**
 * Render an accumulator as a pi `Usage`, or undefined when nothing was spent —
 * callers attach nothing rather than a zero, so a consumer can tell "spent
 * nothing" from "never ran".
 *
 * `cacheRead` IS included, unlike in `getLifetimeTotal`: pi sums it across a
 * session's own assistant messages, and the prefix genuinely is re-read and
 * re-billed on every call. Only `total` is populated on the cost breakdown; pi
 * reads nothing else from it, and the per-kind split is not tracked.
 *
 * This is pi's own shape on purpose: every extension-facing payload that carries
 * spend takes a whole `Usage` (`AgentToolResult.usage`, `ToolResultEventResult`,
 * `AssistantMessage`, …), never a flattened cost — pi flattens only in computed
 * read APIs it expects you to render, like `SessionStats`. Handing over pi's own
 * type means `usage.cost.total` is where a listener already looks, and whatever
 * pi adds to `Usage` later arrives without a change here.
 */
export function toReportedUsage(u: LifetimeUsage): Usage | undefined {
  const { input, output, cacheWrite, cacheRead = 0, cost = 0 } = u;
  if (input === 0 && output === 0 && cacheWrite === 0 && cacheRead === 0 && cost === 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

/** Nothing spent: the identity of the accumulators below. */
function zeroUsage(): LifetimeUsage {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
}

/**
 * How far "now" is past "before", field by field, clamped at 0: a session file is append-only.
 * The breakdown grows per key the same way, and is kept only when it can still sum to the delta:
 * with a previous breakdown, or from an empty baseline. A non-empty baseline without one (a
 * hand-over from a release that predates #247) would make the whole growth look like one account's,
 * so the delta carries no breakdown and the record keeps its honest "unknown" instead.
 */
export function excessUsage(now: LifetimeUsage, before: LifetimeUsage): LifetimeUsage {
  const growth = (a: number | undefined, b: number | undefined) => Math.max(0, (a ?? 0) - (b ?? 0));
  const grown: LifetimeUsage = {
    input: growth(now.input, before.input),
    output: growth(now.output, before.output),
    cacheWrite: growth(now.cacheWrite, before.cacheWrite),
    cacheRead: growth(now.cacheRead, before.cacheRead),
    cost: growth(now.cost, before.cost),
  };
  if (now.byModel && (before.byModel || isEmptyUsage(before))) {
    const merged: Record<string, UsageTotals> = {};
    for (const [account, share] of Object.entries(now.byModel)) {
      const part = excessUsage(share, before.byModel?.[account] ?? { input: 0, output: 0, cacheWrite: 0 });
      if (!isEmptyUsage(part)) merged[account] = part;
    }
    if (Object.keys(merged).length > 0) grown.byModel = merged;
  }
  return grown;
}

/** The five accumulated fields, or undefined when the value is malformed. Absent splits read as 0. */
function readUsageTotals(value: unknown): UsageTotals | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { input, output, cacheWrite, cacheRead, cost } = value as Record<string, unknown>;
  const fields = [input, output, cacheWrite, cacheRead ?? 0, cost ?? 0];
  if (!fields.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  return { input: input as number, output: output as number, cacheWrite: cacheWrite as number, cacheRead: cacheRead as number, cost: cost as number };
}

/**
 * A usage accumulator read from a ledger entry or a DTO, or undefined when it is malformed.
 * Absent splits read as 0. A malformed (or empty) breakdown drops the whole `byModel` rather than
 * keeping a partial map: the totals are still right, and the invariant that a present breakdown
 * sums to them is what a consumer keys its accounting off.
 */
export function readLifetimeUsage(value: unknown): LifetimeUsage | undefined {
  const totals = readUsageTotals(value);
  if (!totals) return undefined;
  const byModel = readByModel((value as { byModel?: unknown }).byModel);
  return byModel ? { ...totals, byModel } : totals;
}

/** A breakdown read from a totals object: every value through the five-field reader, or nothing at all. */
function readByModel(value: unknown): Record<string, UsageTotals> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const byModel: Record<string, UsageTotals> = {};
  for (const [account, share] of Object.entries(value)) {
    const parsed = readUsageTotals(share);
    if (!parsed) return undefined;
    if (!isEmptyUsage(parsed)) byModel[account] = parsed;
  }
  return Object.keys(byModel).length > 0 ? byModel : undefined;
}

/** The usage `kind` this extension books its subagent spend under: `pi.appendUsage({ kind: ... })`. */
export const SUBAGENT_USAGE_KIND = "subagent";

/** The word a booked entry's `note` ends with when the child never named the account that billed it. */
export const UNATTRIBUTED_NOTE = "unattributed";

/**
 * The spend this session's own `kind: "subagent"` usage entries already booked, summed per agent id.
 *
 * Each booking appends one entry per account (pi.appendUsage, #272), noted with the agent's id; its
 * readings — since the agent's last booking, at its settle, its removal, its adoption into a reloaded
 * activation, or a shutdown — land together, so an entry is a window, not one read. Spend the child
 * never attributed is noted `<id> unattributed`. Reading them back is what makes an entry and a
 * walked child total comparable: recovery books only the difference between the file and this sum, so
 * a restart cannot re-book what a live read already took. The entries are keyed the way
 * `sessionFileUsage` keys a child's file, so both sides of that subtraction name the same accounts.
 *
 * A fork copies its source's entries, so the caller filters them (`ownEntries` in session-role.ts).
 */
export function bookedSubagentUsage(entries: readonly SessionEntry[]): Map<string, LifetimeUsage> {
  const booked = new Map<string, LifetimeUsage>();
  for (const entry of entries) {
    if (entry.type !== "usage" || entry.kind !== SUBAGENT_USAGE_KIND || !entry.note) continue;
    const id = entry.note.split(" ", 1)[0];
    if (!id) continue;
    const share = usageToLifetime(entry.usage);
    const account = entry.note === `${id} ${UNATTRIBUTED_NOTE}` ? UNATTRIBUTED_USAGE_KEY : `${entry.provider}/${entry.model}`;
    const total = booked.get(id) ?? zeroUsage();
    addUsage(total, { ...share, byModel: { [account]: share } });
    booked.set(id, total);
  }
  return booked;
}

/** One pi Usage as a lifetime accumulator, so a file walk and a live read compare like for like. */
function usageToLifetime(usage: Usage): LifetimeUsage {
  return { input: usage.input, output: usage.output, cacheWrite: usage.cacheWrite, cacheRead: usage.cacheRead, cost: usage.cost.total };
}

/**
 * The account a compaction or branch summary was billed to. pi 1.5.0 writes their `usage` with no
 * provider or model; if a later release adds the fields (earendil-works/pi#11090), read them
 * rather than ignore them. Until then the spend is the explicit unattributed bucket.
 */
function summaryAccount(entry: object): string {
  const { provider, model } = entry as { provider?: unknown; model?: unknown };
  return typeof provider === "string" && provider !== "" && typeof model === "string" && model !== ""
    ? `${provider}/${model}`
    : UNATTRIBUTED_USAGE_KEY;
}

/**
 * A session file's whole-file totals, mirroring pi's own getSessionStats() bucket for bucket:
 * usage entries, a compaction or branch summary's usage, and the usage of a toolResult or an
 * assistant message. A session with no live AgentSession has no stats reader, and pi exports
 * none, so this is the one place that re-derives pi's sum. A pi release that adds a bucket
 * fails the test that compares this with a real session rather than silently under-recovering.
 *
 * The same walk builds `byModel` (#247), keyed the way pi's own `getUsageCostBreakdown` keys its
 * `/session` table: an assistant message to `<provider>/<responseModel ?? model>` (a routed request
 * is billed to the model that answered), a `usage` entry (a cache warm) to its own
 * `<provider>/<model>`, and a summary or a tool result to `UNATTRIBUTED_USAGE_KEY`. One walk, so a
 * live session and a file-only one cannot disagree, and a key with nothing spent is omitted so the
 * map never carries a zero entry.
 */
export function sessionFileUsage(entries: readonly SessionEntry[]): LifetimeUsage {
  const totals = zeroUsage();
  const byModel: Record<string, UsageTotals> = {};
  const add = (usage: Usage, account: string): void => {
    const share = usageToLifetime(usage);
    addUsage(totals, share);
    let bucket = byModel[account];
    if (!bucket) {
      bucket = zeroUsage();
      byModel[account] = bucket;
    }
    addUsage(bucket, share);
  };
  for (const entry of entries) {
    if (entry.type === "usage") add(entry.usage, `${entry.provider}/${entry.model}`);
    else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) add(entry.usage, summaryAccount(entry));
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "toolResult" && message.usage) add(message.usage, UNATTRIBUTED_USAGE_KEY);
    else if (message.role === "assistant") add(message.usage, `${message.provider}/${message.responseModel ?? message.model}`);
  }
  for (const [account, share] of Object.entries(byModel)) if (isEmptyUsage(share)) delete byModel[account];
  if (Object.keys(byModel).length > 0) totals.byModel = byModel;
  return totals;
}

/**
 * Minimal shape we read from upstream `getSessionStats()`. pi always reports `cacheRead` and
 * `cost`; both are optional here because a stats-only fixture omits them, and an absent value
 * reads as 0.
 */
export type SessionStatsLike = {
  tokens: { input: number; output: number; cacheRead?: number; cacheWrite: number };
  cost?: number;
  contextUsage?: { percent: number | null; contextWindow?: number | null };
};
/**
 * A session's readable entries, which is where the per-account breakdown comes from: pi exposes
 * no per-model stats reader, but `AgentSession.sessionManager` is public and `getSessionStats()`
 * walks the same entries. Optional because a stats-only fixture has none, and then the read simply
 * reports no breakdown rather than a guessed one.
 *
 * `getHeader` is what tells a fork from a session that started its own file: a header naming a
 * `parentSession` means the entries before that timestamp were copied from it (#267).
 */
export type SessionLike = {
  getSessionStats(): SessionStatsLike;
  sessionManager?: { getEntries(): readonly SessionEntry[]; getHeader?(): SessionHeader | null };
};

/** A session's whole-file totals as a lifetime accumulator. The cost is pi's own `usage.cost.total` sum, never ours. */
function statsToLifetime(stats: SessionStatsLike): LifetimeUsage {
  const { tokens, cost = 0 } = stats;
  return { input: tokens.input, output: tokens.output, cacheWrite: tokens.cacheWrite, cacheRead: tokens.cacheRead ?? 0, cost };
}

/**
 * One session's cumulative spend, plus the growth since a baseline.
 *
 * An absent baseline is a seed, not a zero: `delta` is all zero, so no caller can book history it
 * did not watch accrue. Otherwise every field's delta is clamped at 0 — a session file is
 * append-only, so a shrinking total is a bug, and the clamp keeps that bug from ever subtracting
 * from a record or from the parent's pool.
 *
 * The totals stay pi's own `getSessionStats()` (#218); the breakdown of those same totals comes
 * from `sessionFileUsage` over the entries pi just walked, so a live session and a file-only
 * recovery produce it with one function. The session is bound at a single read, so this cannot
 * catch a file that is a message ahead or behind its own stats.
 *
 * A fork is the exception (#267 D8): `getSessionStats()` sums the whole file, and a fork's file
 * holds its parent's prefix, so pi's number would bill the child for history it never spent and fold
 * that into every ancestor. A session whose header names a `parentSession` is read over its own
 * entries at one boundary (`ownEntries`) — the seed, every growth delta and the settle read alike,
 * because they all come through here.
 */
export function readSessionUsage(session: SessionLike, baseline?: LifetimeUsage): { stats: LifetimeUsage; delta: LifetimeUsage } {
  const entries = session.sessionManager?.getEntries();
  const header = session.sessionManager?.getHeader?.() ?? null;
  const fileUsage = entries === undefined ? undefined : sessionFileUsage(ownEntries(header, entries));
  const stats = header?.parentSession && fileUsage ? fileUsage : statsToLifetime(session.getSessionStats());
  if (fileUsage?.byModel) stats.byModel = fileUsage.byModel;
  if (!baseline) return { stats, delta: { input: 0, output: 0, cacheWrite: 0 } };
  return { stats, delta: excessUsage(stats, baseline) };
}

/**
 * A breakdown as the `subagents:usage` event carries it: one pi `Usage` per account, the same
 * shape the event's aggregate takes. Undefined when there is no breakdown or every key spent
 * nothing, so the event omits the key rather than attaching an empty object.
 */
export function toReportedByModel(byModel: Record<string, UsageTotals> | undefined): Record<string, Usage> | undefined {
  if (!byModel) return undefined;
  const reported: Record<string, Usage> = {};
  for (const [account, share] of Object.entries(byModel)) {
    const usage = toReportedUsage(share);
    if (usage) reported[account] = usage;
  }
  return Object.keys(reported).length > 0 ? reported : undefined;
}

/** Whether a value carries no spend at all (absent fields count as 0). */
export function isEmptyUsage(u: LifetimeUsage): boolean {
  return u.input === 0 && u.output === 0 && u.cacheWrite === 0 && !u.cacheRead && !u.cost;
}

/**
 * Session-scoped token count: input + output + cacheWrite as reported by
 * upstream `getSessionStats().tokens`, which sums every entry of the session
 * file — compaction entries included — so this is the session's whole
 * lifetime, not the current context window.
 *
 * A record's spend is the same number (`readSessionUsage`); this reader stays
 * for surfaces that hold only a session.
 *
 * Avoids upstream's `tokens.total` field, which sums per-turn `cacheRead`
 * and so counts the cumulative cached prefix N times across N turns
 * (issue #38).
 */
export function getSessionTokens(session: SessionLike | undefined): number {
  if (!session) return 0;
  try {
    const t = session.getSessionStats().tokens;
    return t.input + t.output + t.cacheWrite;
  } catch { return 0; }
}

/**
 * Context-window utilization (0–100), or null when unavailable
 * (no model contextWindow, or post-compaction before the next response).
 */
export function getSessionContextPercent(session: SessionLike | undefined): number | null {
  if (!session) return null;
  try {
    const percent = session.getSessionStats().contextUsage?.percent;
    // A non-finite/negative percent would render `Context: NaN%` (or a nonsense
    // negative) in the tool text and skew the fleet/viewer thresholds.
    return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 ? percent : null;
  } catch { return null; }
}

/** Format a context-window size for the report: "1.0M" at ≥1M, else "NNNk". */
function formatContextWindow(contextWindow: number): string {
  return contextWindow >= 1_000_000 ? "1.0M" : `${(contextWindow / 1000).toFixed(0)}k`;
}

/**
 * Context-window utilization as `<percent>% of <window>` (e.g. "61.0% of 200k"),
 * or null when unavailable (no model contextWindow, post-compaction, a
 * disposed/throwing session, a non-finite/negative percent, or a non-finite
 * window ≤ 0). A real 0.0% renders — the percent gate is not 0.
 */
export function formatSessionContext(session: SessionLike | undefined): string | null {
  if (!session) return null;
  try {
    const usage = session.getSessionStats().contextUsage;
    const percent = usage?.percent;
    const contextWindow = usage?.contextWindow;
    if (percent == null || !Number.isFinite(percent) || percent < 0) return null;
    if (contextWindow == null || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
    return `${percent.toFixed(1)}% of ${formatContextWindow(contextWindow)}`;
  } catch { return null; }
}
