/**
 * schedule.ts — `SubagentScheduler`: timer-driven dispatcher of scheduled subagents.
 *
 * Mirrors the engine shape of pi-cron-schedule/src/scheduler.ts:
 *   - two-Map split (jobs = croner Cron, intervals = setInterval/setTimeout)
 *   - addJob/removeJob/updateJob/scheduleJob/unscheduleJob/executeJob
 *   - static parsers for cron / "+10m" / "5m" / ISO formats
 *
 * Differences vs pi-cron-schedule:
 *   - Persistence is via ScheduleStore (PID-locked, session-scoped, atomic).
 *   - `executeJob` calls `manager.spawn(..., { bypassQueue: true })` instead
 *     of dispatching a user message — schedule fires bypass maxConcurrent so
 *     a 5-minute interval can't be deferred behind 4 long-running agents.
 *   - Result delivery is implicit: spawn → background completion → existing
 *     completion notification, delivered through the steering queue. No new
 *     delivery code.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { nanoid } from "nanoid";
import type { AgentManager } from "./agent-manager.js";
import { getAgentConfig, resolveSpawnType } from "./agent-types.js";
import { modelRuntimeOf, noApiKeyMessage, resolveModelPin } from "./model-resolver.js";
import type { ScheduleStore } from "./schedule-store.js";
import type { IsolationMode, ScheduledSubagent, SubagentType, ThinkingLevel } from "./types.js";

/**
 * Smallest armable interval. The parsers' smallest unit is one second, so a
 * sub-second value can only come from a corrupt store; the values closest to
 * zero are the ones Node clamps to ~1 ms.
 */
const MIN_ARMABLE_INTERVAL_MS = 1000;

/**
 * Largest delay `setTimeout`/`setInterval` accept. Node clamps anything above
 * this to ~1 ms and warns, so an out-of-range delay would hot-loop instead of
 * staying inert.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** True when a stored interval is a real integer the JS timer can hold. */
function isArmableInterval(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_ARMABLE_INTERVAL_MS &&
    value <= MAX_TIMER_DELAY_MS
  );
}

/** Event emitted on `pi.events` for cross-extension consumers. */
export type ScheduleChangeEvent =
  | { type: "added"; job: ScheduledSubagent }
  | { type: "removed"; jobId: string }
  | { type: "updated"; job: ScheduledSubagent }
  | { type: "fired"; jobId: string; agentId: string; name: string }
  | { type: "error"; jobId: string; error: string };

/** Params accepted at job creation — ID, timestamps, and state are derived. */
export interface NewJobInput {
  name: string;
  description: string;
  schedule: string;
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolation?: IsolationMode;
  /** Absolute, already checked by `normalizeSpawnCwd` at registration (#360). */
  cwd?: string;
}

/** Told when a fire fails before or while it spawns, so the main session's model hears of it (#360). */
export type FireErrorHandler = (job: ScheduledSubagent, error: string) => void;

export class SubagentScheduler {
  private jobs = new Map<string, Cron>();
  private intervals = new Map<string, NodeJS.Timeout>();
  private store: ScheduleStore | undefined;
  private pi: ExtensionAPI | undefined;
  private ctx: ExtensionContext | undefined;
  private manager: AgentManager | undefined;
  private onFireError: FireErrorHandler | undefined;

  /** Start the scheduler: bind to a session's store and arm enabled jobs. */
  start(pi: ExtensionAPI, ctx: ExtensionContext, manager: AgentManager, store: ScheduleStore, onFireError?: FireErrorHandler): void {
    this.pi = pi;
    this.ctx = ctx;
    this.manager = manager;
    this.store = store;
    this.onFireError = onFireError;
    store.onReclassified = ids => {
      for (const id of ids) this.unscheduleJob(id);
    };
    store.onPromoted = ids => this.armPromoted(ids);

    for (const job of store.list()) {
      if (job.enabled) this.scheduleJob(job);
    }
  }

  /** Stop all timers; drop refs. Safe to call repeatedly. */
  stop(): void {
    for (const cron of this.jobs.values()) cron.stop();
    this.jobs.clear();
    for (const t of this.intervals.values()) clearTimeout(t);
    this.intervals.clear();
    if (this.store) {
      this.store.onReclassified = undefined;
      this.store.onPromoted = undefined;
    }
    this.store = undefined;
    this.pi = undefined;
    this.ctx = undefined;
    this.manager = undefined;
    this.onFireError = undefined;
  }

  /** True if start() has bound a store and the scheduler is active. */
  isActive(): boolean {
    return this.store !== undefined;
  }

  list(): ScheduledSubagent[] {
    return this.store?.list() ?? [];
  }

  /**
   * Build a `ScheduledSubagent` from user input. Validates the schedule
   * format and tags `scheduleType`. Throws on invalid input.
   */
  buildJob(input: NewJobInput): ScheduledSubagent {
    const detected = SubagentScheduler.detectSchedule(input.schedule);
    return {
      id: nanoid(10),
      name: input.name,
      description: input.description,
      schedule: detected.normalized,
      scheduleType: detected.type,
      intervalMs: detected.intervalMs,
      subagent_type: input.subagent_type,
      prompt: input.prompt,
      model: input.model,
      thinking: input.thinking,
      max_turns: input.max_turns,
      isolation: input.isolation,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
    };
  }

  /** Add a job, persist, and arm if enabled. Returns the stored job. */
  addJob(input: NewJobInput): ScheduledSubagent {
    const store = this.requireStore();
    if (store.hasName(input.name)) {
      throw new Error(`A scheduled job named "${input.name}" already exists.`);
    }
    const job = this.buildJob(input);
    store.add(job);
    if (job.enabled) this.scheduleJob(job);
    // The arm guard can disable the fresh record; report what the store holds.
    const stored = store.get(job.id) ?? job;
    this.emit({ type: "added", job: stored });
    return stored;
  }

  removeJob(id: string): boolean {
    const store = this.requireStore();
    this.unscheduleJob(id);
    // No pre-check on store.get(id): an id reclassified out of the live set
    // still has a preserved record to purge, and store.remove() reports
    // whether anything was actually removed.
    const ok = store.remove(id);
    if (ok) this.emit({ type: "removed", jobId: id });
    return ok;
  }

  /** Toggle / mutate a job. Re-arms based on the new `enabled` state. */
  updateJob(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    const store = this.requireStore();
    const updated = store.update(id, patch);
    if (!updated) return undefined;
    this.unscheduleJob(id);
    if (updated.enabled) this.scheduleJob(updated);
    // The arm guard can disable the patched record; report what the store holds.
    const stored = store.get(id) ?? updated;
    this.emit({ type: "updated", job: stored });
    return stored;
  }

  /**
   * Next-run time as ISO, or undefined when there is none (disabled, unknown
   * type, or corrupt interval). A valid one-shot too distant for the JS timer
   * still reports its date — the store keeps it enabled for a later start.
   */
  getNextRun(jobId: string): string | undefined {
    const cron = this.jobs.get(jobId);
    if (cron) return cron.nextRun()?.toISOString();
    const job = this.store?.get(jobId);
    if (!job?.enabled) return undefined;
    if (job.scheduleType === "once") {
      if (typeof job.schedule !== "string") return undefined;
      const d = new Date(job.schedule);
      return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
    }
    if (job.scheduleType === "interval") {
      // The same armable predicate as scheduleJob: a record that cannot arm
      // has no next run to advertise.
      const intervalMs = job.intervalMs;
      if (!isArmableInterval(intervalMs)) return undefined;
      // Before the first fire there's no `lastRun`, so fall back to "now" —
      // accurate at create time (setInterval was just armed) and within
      // intervalMs of correct in any pre-first-fire view.
      const base = job.lastRun ? new Date(job.lastRun).getTime() : Date.now();
      const next = base + intervalMs;
      const d = new Date(next);
      if (Number.isNaN(d.getTime())) return undefined;
      return d.toISOString();
    }
    return undefined;
  }

  // ── Scheduling primitives ────────────────────────────────────────────

  /**
   * Arm records the store promoted back into the live set. Called from the
   * store after it released the mutation lock, so the arm guard's writes are
   * safe. A record this scheduler already holds a timer for is skipped, so a
   * promotion report cannot double-arm.
   */
  private armPromoted(ids: string[]): void {
    const store = this.store;
    if (!store) return; // stopped between the load and the drain
    for (const id of ids) {
      if (this.jobs.has(id) || this.intervals.has(id)) continue;
      const job = store.get(id);
      if (job?.enabled) this.scheduleJob(job);
    }
  }

  private scheduleJob(job: ScheduledSubagent): void {
    const store = this.store;
    if (!store) return;
    try {
      if (job.scheduleType === "interval") {
        const intervalMs = job.intervalMs;
        if (!isArmableInterval(intervalMs)) {
          // Outside the timer range and cannot be honored — Node clamps the
          // delay to ~1 ms, turning the job into a hot loop. Disable it and
          // mark it broken, mirroring the past-one-shot branch below.
          store.update(job.id, { enabled: false, lastStatus: "error" });
          this.emit({
            type: "error",
            jobId: job.id,
            error: `Interval ${job.intervalMs} is outside the armable range (${MIN_ARMABLE_INTERVAL_MS}–${MAX_TIMER_DELAY_MS} ms)`,
          });
        } else {
          const t = setInterval(() => this.executeJob(job.id), intervalMs);
          this.intervals.set(job.id, t);
        }
      } else if (job.scheduleType === "once") {
        const target = new Date(job.schedule).getTime();
        const delay = target - Date.now();
        if (delay > 0) {
          if (delay > MAX_TIMER_DELAY_MS) {
            // A valid but distant target: leave it enabled so a later start can
            // arm it once the target comes inside the timer range.
            this.emit({
              type: "error",
              jobId: job.id,
              error: `Scheduled time ${job.schedule} is more than ${MAX_TIMER_DELAY_MS} ms away — not armed`,
            });
          } else {
            const t = setTimeout(() => {
              try {
                this.executeJob(job.id);
                // Auto-disable one-shots after they fire (mirrors pi-cron-schedule)
                store.update(job.id, { enabled: false });
                const updated = store.get(job.id);
                if (updated) this.emit({ type: "updated", job: updated });
              } catch (err) {
                this.reportJobError(job.id, err);
              }
            }, delay);
            this.intervals.set(job.id, t);
          }
        } else {
          // Past timestamp — disable, mark error, never fire
          store.update(job.id, { enabled: false, lastStatus: "error" });
          this.emit({ type: "error", jobId: job.id, error: `Scheduled time ${job.schedule} is in the past` });
        }
      } else {
        const cron = new Cron(job.schedule, () => this.executeJob(job.id));
        this.jobs.set(job.id, cron);
      }
    } catch (err) {
      this.emit({ type: "error", jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private unscheduleJob(id: string): void {
    const cron = this.jobs.get(id);
    if (cron) {
      cron.stop();
      this.jobs.delete(id);
    }
    const t = this.intervals.get(id);
    if (t) {
      clearTimeout(t);
      clearInterval(t);
      this.intervals.delete(id);
    }
  }

  /**
   * Fire a job: persist running state, spawn (bypassing the concurrency
   * queue), persist completion. Fire-and-forget: the timer tick returns
   * immediately so other jobs keep firing. Never throws: this runs from a
   * bare timer callback, where an escaping error would be an uncaught
   * exception and take the host process down.
   */
  private executeJob(id: string): void {
    const store = this.store;
    const pi = this.pi;
    const ctx = this.ctx;
    const manager = this.manager;
    if (!store || !pi || !ctx || !manager) return;
    try {
      const job = store.get(id);
      if (!job?.enabled) return;

      // The registry can change after arming (e.g. the user disables default
      // agents, or deletes the agent a job names). Re-resolve at fire time with
      // the same decision point every other spawn path uses (#183), so the
      // project's `fallbackSubagent` policy applies here too — an unresolvable
      // type routes to the configured fallback, or is refused under `none`.
      // This does not reload from disk (the scheduler has no reason to rebuild
      // process-global state from a timer), so it catches changes that went
      // through /agents or an Agent call — not a file deleted directly from a
      // shell. A *persisted* job whose type was already unresolvable when the
      // store loaded never reaches this point: `sanitizeJob` rejects it on load
      // and the record is filed under `skipped`, so the policy below covers the
      // registry changes that happen while the job is armed.
      const dispatch = resolveSpawnType(job.subagent_type);
      if (!dispatch.ok) {
        // The fire aborts here, so stop the timer: an interval that keeps
        // ticking would outlive the record the store is about to reclassify
        // into `skipped`, and a later load could revive and fire it.
        this.unscheduleJob(id);
        this.reportFireError(id, dispatch.message);
        return;
      }

      // The spawn, the `fired` emit and the completion tracking, shared by the synchronous
      // (authed) and asynchronous (a pending `checkAuth`) branches. The `running` write is its
      // first statement, so a fire dropped after the auth await leaves the store as it was.
      const spawnAndTrack = (resolvedModel: Model<any> | undefined, thinkingLevel: ThinkingLevel | undefined): void => {
        // A missing record means the job vanished (removed elsewhere) between get() and
        // update() — abort.
        if (!store.update(id, { lastStatus: "running" })) return;

        const agentId = manager.spawn(pi, ctx, dispatch.type, job.prompt, {
          description: job.description,
          bypassQueue: true,
          model: resolvedModel,
          maxTurns: job.max_turns,
          thinkingLevel,
          isolation: job.isolation,
          // `spawn()` checks it again: a directory gone or no longer trusted fails this fire, and the job stays.
          cwd: job.cwd,
        });

        this.emit({ type: "fired", jobId: id, agentId, name: job.name });

        const finalize = (status: "success" | "error") => {
          try {
            const next = this.getNextRun(id);
            const current = store.get(id);
            store.update(id, {
              lastRun: new Date().toISOString(),
              lastStatus: status,
              runCount: (current?.runCount ?? 0) + 1,
              nextRun: next,
            });
          } catch (err) {
            this.reportJobError(id, err);
          }
        };

        const record = manager.getRecord(agentId);
        // AgentManager's promise resolves either way (its .catch returns ""), so we
        // can't infer success/failure from the promise — read record.status instead.
        // Terminal states: completed/steered = success; error/aborted/stopped = error.
        if (record?.promise) {
          record.promise
            .then(() => {
              const r = manager.getRecord(agentId);
              const failed = r?.status === "error" || r?.status === "aborted" || r?.status === "stopped" || r?.status === "interrupted";
              finalize(failed ? "error" : "success");
            })
            .catch(() => finalize("error"));
        } else {
          // Spawn returned without a promise (defensive — bypassQueue path always sets one).
          finalize("success");
        }
      };

      // Resolve the pin at fire time — registry contents may have changed since the job was
      // created (auth added/removed). The job stores frontmatter `thinking:` only, so the pin's
      // `:suffix` is derived again on every fire. A pin pi refuses is a job error, no spawn.
      const pin = job.model ?? getAgentConfig(dispatch.type)?.model;
      if (pin === undefined) {
        spawnAndTrack(undefined, job.thinking);
        return;
      }
      const resolved = resolveModelPin(ctx.modelRegistry, pin, job.thinking);
      if ("error" in resolved) {
        this.reportFireError(id, resolved.error);
        return;
      }
      if (resolved.hasAuth) {
        spawnAndTrack(resolved.model, resolved.thinkingLevel);
        return;
      }
      // Unauthed snapshot: pi's first-prompt predicate may still find a key (a `/login` in
      // another process). This await is the only one a fire adds, so the liveness check runs
      // after it, and the rejection path keeps the error inside the timer.
      const auth = modelRuntimeOf(ctx.modelRegistry)?.checkAuth(resolved.model.provider) ?? Promise.resolve(undefined);
      void auth
        .then((credential) => {
          // The scheduler was stopped meanwhile (`session_before_switch`, `session_shutdown`,
          // the scheduling-off toggle) and may since have restarted on a new store: drop the fire
          // before either branch reports into that store or emits on its events. `enabled` is
          // deliberately not re-checked — a one-shot's timer callback disables it the moment
          // executeJob returns.
          if (this.store !== store) return;
          if (credential === undefined) {
            this.reportFireError(id, noApiKeyMessage(resolved.model.provider, pin));
            return;
          }
          spawnAndTrack(resolved.model, resolved.thinkingLevel);
        })
        .catch((err) => {
          if (this.store !== store) return;
          this.reportFireError(id, err);
        });
    } catch (err) {
      this.reportFireError(id, err);
    }
  }

  /**
   * A fire that failed to spawn: reported like any job error, and handed to `onFireError` so the main session's
   * model is told at the moment it happened. Arm-time and post-run errors stay job errors only, so a session start
   * never takes an unprompted turn.
   */
  private reportFireError(id: string, err: unknown): void {
    this.reportJobError(id, err);
    const job = this.store?.get(id);
    if (!job || !this.onFireError) return;
    try {
      this.onFireError(job, err instanceof Error ? err.message : String(err));
    } catch {
      // The error event above already reported the failure.
    }
  }

  /** Mark a firing job errored and surface the failure; never rethrows. */
  private reportJobError(id: string, err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    try {
      this.store?.update(id, { lastRun: new Date().toISOString(), lastStatus: "error" });
    } catch {
      // Best effort — the error event below is the only reliable surface.
    }
    this.emit({ type: "error", jobId: id, error });
  }

  private emit(event: ScheduleChangeEvent): void {
    if (this.pi) this.pi.events.emit("subagents:scheduled", event);
  }

  private requireStore(): ScheduleStore {
    if (!this.store) throw new Error("Scheduler not started — no active session.");
    return this.store;
  }

  // ── Format detection / parsers (statics — pure) ──────────────────────

  /**
   * Sniff a schedule string and tag its type. Throws on invalid input.
   * Order matters: relative ("+10m") and interval ("5m") both match digit+unit;
   * relative requires the leading "+" to disambiguate.
   */
  static detectSchedule(s: string): { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string } {
    const trimmed = s.trim();
    // "+10m" — relative one-shot
    const rel = SubagentScheduler.parseRelativeTime(trimmed);
    if (rel !== null) return { type: "once", normalized: rel };
    // "5m" — interval
    const ivl = SubagentScheduler.parseInterval(trimmed);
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
    const cronCheck = SubagentScheduler.validateCronExpression(trimmed);
    if (cronCheck.valid) return { type: "cron", normalized: trimmed };
    throw new Error(
      `Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO).`
    );
  }

  /** 6-field cron — 'second minute hour dom month dow'. */
  static validateCronExpression(expr: string): { valid: boolean; error?: string } {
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
  static parseRelativeTime(s: string): string | null {
    const m = s.match(/^\+(\d+)(s|m|h|d)$/);
    if (!m) return null;
    const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
    const d = new Date(Date.now() + ms);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString();
  }

  /** "10s"/"5m"/"1h"/"2d" → milliseconds, or null when outside the Date range. */
  static parseInterval(s: string): number | null {
    const m = s.match(/^(\d+)(s|m|h|d)$/);
    if (!m) return null;
    const ms = parseInt(m[1], 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
    return Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? ms : null;
  }
}
