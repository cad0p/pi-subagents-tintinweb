/**
 * stop.ts — an agent that is stopped takes everything below it with it, as in the CLI: its agents and theirs, their
 * timers, their open questions, and those still waiting for a place. Nothing of it wakes the stopped one again.
 *
 * One stored task per stop, on the chat's main conversation, made in the commit that says who is stopped. Each step may
 * run twice, so a stop that a restart cuts in the middle is carried on to its end.
 */
import type { Context } from "@earendil-works/chord/context";
import type { TaskRuntime, Tx } from "@earendil-works/pi-durable";

export const STOP = "pc.subagents.stop";

/** Those stopped below an agent, and the timers of all. */
export type Halted = { below: string[]; wakes: number[] };
/** `call`: the TaskStop call that asked for it, which finds it again after a restart. Left out: a person's Stop. */
export type StopInput = Halted & { helper: string; call?: number };
/** `kept`: a question to the person could not be taken back. */
export type StopResult = { kept: boolean };
/** `seen`, `timers`: all of them so far, this round's too. */
type Known = { seen: string[]; timers: number[]; kept: boolean };
type State = (Halted & Known & { phase: "stop" }) | (Known & { phase: "clean" });
type Runtime = TaskRuntime<StopInput, State, StopResult, object>;

export type StopEngine = {
  /** Before a round: the engine takes in what the stop's own commit wrote. */
  begin(runtime: object, context: Context): Promise<void>;
  /** Ends what would wake `conversation` again besides its timers. Answers false when a question stays open. */
  hush(conversation: string, runtime: object, context: Context): Promise<boolean>;
  abortTimer(task: number, context: Context): Promise<unknown>;
  /** Ends the run of `conversation` that is older than the stop, or that one of `wakes` started since. */
  abortRun(conversation: string, stop: number, wakes: readonly number[], runtime: object, context: Context): Promise<void>;
  /** What was started below `helper` while it was being stopped, marked as stopped too: agents not `seen`, and timers. */
  late(tx: Tx, helper: string, stop: number, seen: readonly string[]): Promise<Halted>;
  /** After the runs are over: `stopped`'s own copies of the repo are cleaned up. */
  clean(stopped: readonly string[], runtime: object, context: Context): Promise<void>;
};

export function stopTask(engine: StopEngine) {
  return {
    definition: {
      name: STOP,
      version: 1,
      initial: ({ below, wakes }: StopInput): State => ({ phase: "stop", below, wakes, seen: below, timers: wakes, kept: false }),
      phases: {
        stop: async (task: any, runtime: Runtime, context: Context) => {
          const { helper } = task.input as StopInput;
          const { below, wakes, seen, timers, kept } = task.state.checkpoint as Extract<State, { phase: "stop" }>;
          const stop = Number(runtime.taskId);
          const all = [helper, ...below];
          await engine.begin(runtime, context);
          await Promise.all(wakes.map((wake) => engine.abortTimer(wake, context)));
          const hushed = await Promise.all(all.map((one) => engine.hush(one, runtime, context)));
          await Promise.all(all.map((one) => engine.abortRun(one, stop, timers, runtime, context)));
          await runtime.commit(async (tx) => {
            const found = await engine.late(tx, helper, stop, seen);
            const late = { below: found.below, wakes: found.wakes.filter((wake) => !timers.includes(wake)) };
            const known = { seen: [...seen, ...late.below], timers: [...timers, ...late.wakes], kept: kept || hushed.includes(false) };
            const over = late.below.length === 0 && late.wakes.length === 0;
            return { status: "running", checkpoint: over ? { phase: "clean", ...known } : { phase: "stop", ...late, ...known } };
          }, context);
        },
        clean: async (task: any, runtime: Runtime, context: Context) => {
          const { seen, kept } = task.state.checkpoint as Extract<State, { phase: "clean" }>;
          await engine.clean(seen, runtime, context);
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { kept } } }), context);
        },
      },
      abort: async (_task: unknown, runtime: Runtime, context: Context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  };
}
