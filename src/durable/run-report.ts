/**
 * run-report.ts — the CLI's run cap on pi-durable: every `maxBackgroundWait` minutes an agent is asked to report to its
 * owner, and when no report came the tool it runs is cut and it is asked again. Nothing here ends a run.
 *
 * One stored task per life of a helper: from the message that starts it, or wakes it after its report, until it has
 * reported. The sleep is stored, so the count goes on over a restart. An agent that only waits, for a timer or for its own
 * helpers, is asked too, as in the CLI: a forgotten timer would keep it for ever otherwise.
 */
import { readBackgroundWorkPolicy } from "@cad0p/pi-background-work/policy";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { Host } from "../shared/host.js";
import { CAP_REPORT_NOTICE, CAP_REPORT_STEER } from "../shared/tool-texts.js";
import { dropUnread, unreadSaying } from "./report.js";

export const RUN_REPORT = "pc.subagents.report";

/** `life`: which one of the helper's lives this counts for, as its row names it. `from`: when that began. */
type Input = { life: number; from: number };
type Interval = { capMs: number; due: number };
type State =
  | { phase: "begin" }
  | ({ phase: "ask" } & Interval)
  | ({ phase: "check"; asked: number } & Interval)
  | ({ phase: "cut"; tools: number[] } & Interval);
type Runtime = TaskRuntime<Input, State, null, object>;

/** What the engine knows of the helper. */
export type RunReportEngine = {
  /** The person's `maxBackgroundWait` where the helper works, in milliseconds. */
  capMs(helper: ConversationId, runtime: object, context: Context): Promise<number>;
  /** "over": this life has ended. "ending": it works on nothing any more, and its report is on its way. */
  life(tx: Tx, helper: ConversationId, life: number): Promise<"on" | "ending" | "over">;
  /** When the helper last sent its owner a message. */
  reportedAt(tx: Tx, helper: ConversationId): Promise<number | undefined>;
  abortTool(task: number, context: Context): void;
  now(): number;
};

/** `maxBackgroundWait` in minutes for an agent in `cwd`, as the CLI reads it, through the host's view of the person's files. */
export function maxBackgroundWait(host: Host, cwd: string): number {
  const { policy, warnings } = readBackgroundWorkPolicy({ cwd, agentDir: host.agentDir(), readFile: (path) => host.files.read(path) });
  for (const warning of warnings) host.warn(warning);
  return policy.maxBackgroundWait;
}

const MINUTE = 60_000;
/** How soon it looks again at a helper that is about to end, and at one whose tool waits for a person (as in the CLI). */
const ENDING_MS = 5_000;
const HELD_MS = 30_000;

/** The CLI's: asked two minutes before the end and cut one minute before it; shorter caps by halves and quarters. */
const leadOf = (capMs: number) => (capMs >= 3 * MINUTE ? 2 * MINUTE : capMs / 2);
const gapOf = (capMs: number) => (capMs >= 3 * MINUTE ? MINUTE : capMs / 4);

const DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const asleep = (until: number, checkpoint: State) => ({ status: "sleeping", until, checkpoint }) as const;

/**
 * The helper's own tool calls that are under way, and whether one is `held` at a gate, as an approval a person hasn't
 * answered holds it: that one hasn't begun. A tool that sleeps by itself has, and is cut like any other.
 */
async function toolsOf(tx: Tx, helper: ConversationId): Promise<{ calls: number[]; held: boolean }> {
  const calls: number[] = [];
  let held = false;
  for (const status of ["running", "pending", "sleeping", "waiting"] as const) {
    let cursor: Parameters<Tx["scanTasks"]>[2];
    do {
      const page = await tx.scanTasks({ kind: "pi.tool", status }, 100, cursor);
      for (const { id, conversationId, input, state } of page.items) {
        if (conversationId !== helper) continue;
        if (status !== "pending" && (state as { checkpoint?: { phase?: string } }).checkpoint?.phase === "call") held = true;
        // A script's own calls end with the script.
        if ((input as { kind?: string }).kind !== "nested") calls.push(Number(id));
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }
  return { calls, held };
}

export function runReportTask(engine: RunReportEngine) {
  const next = ({ capMs, due }: Interval, now: number) => {
    const then = { capMs, due: due + capMs > now ? due + capMs : now + capMs };
    return asleep(then.due - leadOf(capMs), { phase: "ask", ...then });
  };
  const say = async (runtime: Runtime, tx: Tx, chat: any, content: string, what: string) =>
    chat?.admit(tx, { type: "input", content, whenBusy: "steer", requestId: [RUN_REPORT, runtime.taskId, what].join(":") });
  return {
    definition: {
      name: RUN_REPORT,
      version: 1,
      initial: (): State => ({ phase: "begin" }),
      phases: {
        begin: async (task: any, runtime: Runtime, context: Context) => {
          const { from } = task.input as Input;
          const capMs = await engine.capMs(runtime.conversationId, runtime, context);
          await runtime.commit(() => asleep(from + capMs - leadOf(capMs), { phase: "ask", capMs, due: from + capMs }), context);
        },
        ask: async (task: any, runtime: Runtime, context: Context) => {
          const { capMs, due } = task.state.checkpoint as Interval;
          const chat = await runtime.conversation(runtime.conversationId, context);
          await runtime.commit(async (tx) => {
            const life = await engine.life(tx, runtime.conversationId, task.input.life);
            if (life === "over") return DONE;
            if (life === "ending") return asleep(runtime.now() + ENDING_MS, task.state.checkpoint);
            await say(runtime, tx, chat, CAP_REPORT_STEER, "ask:" + due);
            return asleep(runtime.now() + gapOf(capMs), { phase: "check", asked: engine.now(), capMs, due });
          }, context);
        },
        check: async (task: any, runtime: Runtime, context: Context) => {
          const { asked, capMs, due } = task.state.checkpoint as Interval & { asked: number };
          const chat = await runtime.conversation(runtime.conversationId, context);
          await runtime.commit(async (tx) => {
            const life = await engine.life(tx, runtime.conversationId, task.input.life);
            if (life === "over") return DONE;
            if (((await engine.reportedAt(tx, runtime.conversationId)) ?? 0) >= asked) return next({ capMs, due }, runtime.now());
            if (life === "ending") return asleep(runtime.now() + ENDING_MS, task.state.checkpoint);
            const { calls, held } = await toolsOf(tx, runtime.conversationId);
            if (held) return asleep(runtime.now() + HELD_MS, task.state.checkpoint);
            // Before the cut, in the commit that names the tools: the next request has the notice behind their results, in
            // place of the first text when that wasn't read yet. Both would get two reports.
            const unread = await unreadSaying(tx, runtime.conversationId, CAP_REPORT_STEER);
            await say(runtime, tx, chat, CAP_REPORT_NOTICE, "notice:" + due);
            await dropUnread(tx, runtime.conversationId, unread);
            return { status: "running", checkpoint: { phase: "cut", tools: calls, capMs, due } };
          }, context);
        },
        cut: async (task: any, runtime: Runtime, context: Context) => {
          const { tools, ...interval } = task.state.checkpoint as Interval & { tools: number[]; phase: "cut" };
          // Not waited for: a tool that doesn't heed its signal would hold the next report back.
          for (const tool of tools) engine.abortTool(tool, context);
          await runtime.commit(() => next(interval, runtime.now()), context);
        },
      },
      abort: async (_task: unknown, runtime: Runtime, context: Context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  };
}
