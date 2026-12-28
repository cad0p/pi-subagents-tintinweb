/**
 * schedule.ts — the Agent tool's `schedule` on pi-durable: a job is a record in its chat's own document and one stored
 * task that sleeps until the job is due, starts the agent as the Agent tool would, and sleeps again.
 *
 * The sleep is stored, so a job goes on after a restart, and also while nobody has the chat open. A run that was due
 * while the host was down comes once, as soon as it is back.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { type DetectedSchedule, detectSchedule, missedRuns, nextRunAfter } from "../shared/schedule.js";
import { missedRunsText, SCHEDULING_OFF, scheduleFailedText } from "../shared/tool-texts.js";

/** Where a person or the model finds a job on this host, which has no /agents menu. */
export const MANAGE_JOBS = "ListAgents shows it, and TaskStop with its id cancels it.";

/** What the job's agent is started with: the call's own fields, read again at each run. */
export type JobCall = { subagent_type: string; prompt: string; description: string; max_turns?: number; isolation?: string; cwd?: string };

export type Job = {
  id: string;
  /** Its description, as in the CLI: one job per name in a chat. */
  name: string;
  schedule: string;
  scheduleType: DetectedSchedule["type"];
  intervalMs?: number;
  call: JobCall;
  /** When it is due next, in epoch milliseconds. */
  due: number;
  lastRun?: number;
  runCount: number;
  /**
   * How many of its own due times the run that started last stood for, and when the first of those was due (Pier,
   * 2026-12-25: "if the automation is the same every 5 minutes we only want to launch the latest one, aware of the
   * fact that previous didn't run"). Absent on a run that came on time; kept so the run's agent is told once, in its
   * own prompt, how much it is standing in for.
   */
  missed?: number;
  missedSince?: number;
  /** The stored task that sleeps for it. */
  task: string;
};

export const JobsDoc = defineDoc<{ jobs: Record<string, Job> }>({
  kind: "pc.subagent-schedules",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

type Input = { job: string };
type State = { phase: "wait" } | { phase: "due" } | { phase: "start"; run: number };
type Runtime = TaskRuntime<Input, State, null, object>;
type Conversation = Runtime["conversationId"];

const DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const ABORTED = { status: "terminal", outcome: { status: "aborted" } } as const;
const asleep = (until: number) => ({ status: "sleeping", until, checkpoint: { phase: "due" } }) as const;

/** What the engine gives it. */
export type ScheduleEngine = {
  /**
   * Starts the job's agent in this chat, past the cap. Answers why it couldn't. `missedNote` is the one line a run
   * that stands for missed ones is started with: its own, never part of the call's prompt — the engine puts it at the
   * head of the task AFTER it has expanded a task that names a skill, so a scheduled `/skill:x` job keeps its skill.
   */
  start(job: Pick<Job, "id" | "call"> & { missedNote?: string }, runtime: object, context: Context): Promise<string | undefined>;
  /** A message to this chat, from no person: it reaches a busy chat at its next step and wakes an idle one. */
  draft(text: string, requestId: string): object;
};

/** The task over `engine`. */
export function scheduleTask(engine: ScheduleEngine) {
  return {
    definition: {
      name: "pc.subagents.schedule",
      version: 1,
      initial: (): State => ({ phase: "wait" }),
      phases: {
        wait: (task: any, runtime: Runtime, context: Context) =>
          runtime.commit(async (tx) => {
            const job = (await tx.doc(JobsDoc, runtime.conversationId)).jobs[task.input.job];
            return job === undefined ? DONE : asleep(job.due);
          }, context),
        due: (task: any, runtime: Runtime, context: Context) =>
          runtime.commit(async (tx) => {
            const doc = await tx.doc(JobsDoc, runtime.conversationId);
            const job = doc.jobs[task.input.job];
            if (job === undefined) return DONE;
            const now = runtime.now();
            if (now < job.due) return asleep(job.due);
            // Read before it moves: every beat that came and went while nothing ran is a run this one stands for.
            const missed = missedRuns({ type: job.scheduleType, intervalMs: job.intervalMs, schedule: job.schedule }, job.due, now);
            job.runCount += 1;
            job.lastRun = now;
            const next = nextRunAfter({ type: job.scheduleType, intervalMs: job.intervalMs, schedule: job.schedule }, job.due, now);
            if (missed > 0) {
              job.missed = missed;
              job.missedSince = job.due;
            } else {
              delete job.missed;
              delete job.missedSince;
            }
            if (next !== undefined) job.due = next;
            return { status: "running", checkpoint: { phase: "start", run: job.runCount } };
          }, context),
        start: async (task: any, runtime: Runtime, context: Context) => {
          const { run } = task.state.checkpoint;
          const job = ((await runtime.snapshot(JobsDoc, runtime.conversationId, context)) as { jobs: Record<string, Job> } | undefined)
            ?.jobs[task.input.job];
          if (job === undefined) return runtime.commit(() => DONE, context);
          // A restart in the middle of a start comes back here: a second agent for the same run would be worse than none.
          const begun = "run-" + run;
          let error: string | undefined;
          if ((await runtime.memo(begun, context)) !== undefined) error = "a restart cut it off; ListAgents says whether its agent is there";
          else {
            await runtime.memo(begun, true, context);
            // A run that stands for missed ones says so at the head of its task, in one line: how many, since when, and
            // that this is the latest. The job's own call is never rewritten — the line is its own field — so a prompt
            // that names a skill still starts with "/skill:" and is expanded before the line joins it.
            const started =
              job.missed !== undefined && job.missedSince !== undefined
                ? { ...job, missedNote: missedRunsText(job, job.missed, job.missedSince) }
                : job;
            error = await engine.start(started, runtime, context).catch((thrown) => {
              if (runtime.signal.aborted) throw thrown;
              return thrown instanceof Error ? thrown.message : String(thrown);
            });
          }
          const once = job.scheduleType === "once";
          // Switched off since: a job with more runs waits and says nothing, as the CLI's timers do.
          if (error === SCHEDULING_OFF && !once) error = undefined;
          const chat = error === undefined ? undefined : await runtime.conversation(runtime.conversationId, context);
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(JobsDoc, runtime.conversationId);
            const kept = doc.jobs[job.id];
            if (error !== undefined)
              await chat?.admit(
                tx,
                engine.draft(
                  scheduleFailedText(job, error, once ? "It had one run, so nothing is scheduled any more." : "The job is kept. " + MANAGE_JOBS),
                  "pc.subagents.schedule:" + String(runtime.taskId) + ":" + run,
                ) as never,
              );
            if (once) delete doc.jobs[job.id];
            return once || kept === undefined ? DONE : asleep(kept.due);
          }, context);
        },
      },
      abort: async (task: any, runtime: Runtime, context: Context) => {
        await runtime.commit(async (tx) => {
          delete (await tx.doc(JobsDoc, runtime.conversationId)).jobs[task.input.job];
          return ABORTED;
        }, context);
      },
    },
  };
}

/** Writes a job and its task in one commit. Throws, in the CLI's words, on a schedule it can't read and a taken name. */
export async function addJob(tx: Tx, chat: Conversation, task: object, call: JobCall, schedule: string, now: number): Promise<Job> {
  const { type, intervalMs, normalized } = detectSchedule(schedule);
  const doc = await tx.doc(JobsDoc, chat);
  const name = call.description;
  if (Object.values(doc.jobs).some((job) => job.name === name)) throw new Error(`A scheduled job named "${name}" already exists.`);
  const due = type === "once" ? new Date(normalized).getTime() : nextRunAfter({ type, intervalMs, schedule: normalized }, now, now);
  if (due === undefined) throw new Error(`Schedule "${schedule}" never comes.`);
  const id = "job-" + crypto.randomUUID().slice(0, 8);
  const made = await tx.createTask(task as never, { job: id } as never, {
    ownership: { kind: "conversation" },
    conversationId: chat,
    background: true,
  });
  const job: Job = {
    id,
    name,
    schedule: normalized,
    scheduleType: type,
    ...(intervalMs === undefined ? {} : { intervalMs }),
    call: JSON.parse(JSON.stringify(call)),
    due,
    runCount: 0,
    task: String(made),
  };
  doc.jobs[id] = job;
  return structuredClone(job);
}

/** The jobs as ListAgents lists them, under the agents. */
export function jobLines(jobs: readonly Job[]): string {
  return [...jobs]
    .sort((a, b) => a.due - b.due)
    .map((job) =>
      [
        `Scheduled: ${job.name}`,
        `Id: ${job.id}`,
        `Type: ${job.call.subagent_type}`,
        `Schedule: ${job.schedule}`,
        `Next run: ${new Date(job.due).toISOString()}`,
        `Last run: ${job.lastRun === undefined ? "-" : new Date(job.lastRun).toISOString()}`,
        `Runs: ${job.runCount}`,
      ].join(" | "),
    )
    .join("\n");
}
