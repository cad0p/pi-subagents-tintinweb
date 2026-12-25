/**
 * schedule.ts — when a scheduled agent runs: the formats a `schedule` takes, read the same way on every host. Who
 * keeps the jobs and wakes for them is the host's: timers and a file in the CLI (`src/schedule.ts`), stored tasks on
 * pi-durable (`src/durable/schedule.ts`).
 *
 * Not re-exported by `index.ts`: it needs croner, and a host that schedules nothing shouldn't have to install it.
 */
import { Cron } from "croner";

/**
 * Smallest armable interval. The parsers' smallest unit is one second, so a
 * sub-second value can only come from a corrupt store; the values closest to
 * zero are the ones Node clamps to ~1 ms.
 */
export const MIN_ARMABLE_INTERVAL_MS = 1000;

/**
 * Largest delay `setTimeout`/`setInterval` accept. Node clamps anything above
 * this to ~1 ms and warns, so an out-of-range delay would hot-loop instead of
 * staying inert.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** True when a stored interval is a real integer the JS timer can hold. */
export function isArmableInterval(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_ARMABLE_INTERVAL_MS &&
    value <= MAX_TIMER_DELAY_MS
  );
}

/** A `schedule` as it was understood. */
export type DetectedSchedule = { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string };

/**
 * Sniff a schedule string and tag its type. Throws on invalid input.
 * Order matters: relative ("+10m") and interval ("5m") both match digit+unit;
 * relative requires the leading "+" to disambiguate.
 */
export function detectSchedule(s: string): DetectedSchedule {
  const trimmed = s.trim();
  // "+10m" — relative one-shot
  const rel = parseRelativeTime(trimmed);
  if (rel !== null) return { type: "once", normalized: rel };
  // "5m" — interval
  const ivl = parseInterval(trimmed);
  if (ivl !== null) {
    if (!isArmableInterval(ivl)) {
      throw new Error(
        `Interval "${trimmed}" is not armable — use between ${MIN_ARMABLE_INTERVAL_MS} ms (1s) and ${MAX_TIMER_DELAY_MS} ms (about 24.8 days).`,
      );
    }
    return { type: "interval", intervalMs: ivl, normalized: trimmed };
  }
  // ISO timestamp — one-shot. Reject past timestamps upfront so we never
  // create a dead-on-arrival record (scheduleJob's safety net still catches
  // micro-races from `+0s`-style relatives).
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) {
      if (d.getTime() <= Date.now()) {
        throw new Error(`Scheduled time ${d.toISOString()} is in the past.`);
      }
      return { type: "once", normalized: d.toISOString() };
    }
  }
  // Cron — 6-field
  const cronCheck = validateCronExpression(trimmed);
  if (cronCheck.valid) return { type: "cron", normalized: trimmed };
  throw new Error(
    `Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO).`
  );
}

/** 6-field cron — 'second minute hour dom month dow'. */
export function validateCronExpression(expr: string): { valid: boolean; error?: string } {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 6) {
    return {
      valid: false,
      error: `Cron must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 0 9 * * 1" for 9am every Monday.`,
    };
  }
  try {
    // Validate without arming: a Cron constructed with a callback schedules
    // itself and would keep the process alive until stopped.
    new Cron(expr, { paused: true }, () => {}).stop();
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e instanceof Error ? e.message : "Invalid cron expression" };
  }
}

/** "+10s"/"+5m"/"+1h"/"+2d" → ISO timestamp. */
export function parseRelativeTime(s: string): string | null {
  const m = s.match(/^\+(\d+)(s|m|h|d)$/);
  if (!m) return null;
  const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  const d = new Date(Date.now() + ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** "10s"/"5m"/"1h"/"2d" → milliseconds, or null when outside the Date range. */
export function parseInterval(s: string): number | null {
  const m = s.match(/^(\d+)(s|m|h|d)$/);
  if (!m) return null;
  const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  return Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? ms : null;
}

/**
 * How many of a job's due times a single run stands for: the ones after `due` that came and went by `now`. A run
 * that starts late is itself the first miss, so an interval's answer is every beat between `due` and `now`, and a
 * cron's is every match after `due` up to it. A one-shot has none: it had one run.
 */
export function missedRuns(job: Pick<DetectedSchedule, "type" | "intervalMs"> & { schedule: string }, due: number, now: number): number {
  if (now <= due) return 0;
  if (job.type === "interval") {
    const every = job.intervalMs!;
    return Math.floor((now - due) / every);
  }
  if (job.type !== "cron") return 0;
  const cron = new Cron(job.schedule, { paused: true });
  let missed = 0;
  for (let next = cron.nextRun(new Date(due))?.getTime(); next !== undefined && next <= now; ) {
    missed += 1;
    next = cron.nextRun(new Date(next))?.getTime();
  }
  return missed;
}

/**
 * When a job that was due at `due` runs next, in epoch milliseconds: an interval keeps its beat and leaves out what
 * has passed by `now`; a one-shot has no next.
 */
export function nextRunAfter(job: Pick<DetectedSchedule, "type" | "intervalMs"> & { schedule: string }, due: number, now: number): number | undefined {
  if (job.type === "interval") {
    const every = job.intervalMs!;
    return due + every * Math.max(1, Math.ceil((now + 1 - due) / every));
  }
  if (job.type === "cron") return new Cron(job.schedule, { paused: true }).nextRun(new Date(now))?.getTime();
  return undefined;
}
