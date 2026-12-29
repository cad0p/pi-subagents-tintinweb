/**
 * The CLI's turn limit on pi-durable. A conversation's own `maxTurns` stops it at once, so a host sets that to
 * `turnLimitOf(...).stopAt` and contributes these: after the round `wrapUpAt` the agent reads that it has to wrap up. A run that ends in an answer has no
 * such round, so it is never asked again.
 *
 * The message goes into the running turn, behind the results of that round and before the next request. Every round from
 * there on asks for it, so a round whose hook failed loses nothing; its request id is the run's, so it is taken once.
 */
import type { Context } from "@earendil-works/chord/context";
import { type HookApi, hookTask, type InputEntry, LiveDoc, type Task, type TaskRuntime } from "@earendil-works/pi-durable";
import { afterTurn, type TurnLimit, WRAP_UP_TEXT } from "../shared/turn-limit.js";

/** The task's name in a conversation's registry. */
export const WRAP_UP = "pc.subagents.wrap-up";

type Input = { run: string };
type State = { phase: "tell" };
type Runtime = TaskRuntime<Input, State, null, object>;

export function turnLimit(host: {
  /** This conversation's limit; undefined: it has none. */
  limit(api: HookApi, context: Context): Promise<TurnLimit | undefined>;
  /** What the message is stored as; left out: a user message. */
  entry?: InputEntry;
}) {
  const ended = { status: "terminal", outcome: { status: "completed", result: null } } as const;
  const task = {
    definition: {
      name: WRAP_UP,
      version: 1,
      initial: (): State => ({ phase: "tell" }),
      phases: {
        tell: async (told: { input: Input }, runtime: Runtime, context: Context) => {
          const chat = await runtime.conversation(runtime.conversationId, context);
          await runtime.commit(async (tx) => {
            await chat?.admit(tx, {
              type: "input",
              content: WRAP_UP_TEXT,
              whenBusy: "steer",
              requestId: WRAP_UP + ":" + told.input.run,
              ...(host.entry === undefined ? {} : { entry: host.entry }),
            });
            return ended;
          }, context);
        },
      },
      abort: async (_task: unknown, runtime: Runtime, context: Context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  } as unknown as Task<Input, State, null, object>;
  return {
    task,
    /** For the `afterTools` hook of `pi.generation`. */
    afterTools: async (_assistant: unknown, _results: unknown, api: HookApi, context: Context) => {
      const limit = await host.limit(api, context);
      if (limit === undefined) return undefined;
      const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
      // The run's first entry names it: its task id changes from round to round.
      if (run?.first === undefined) return undefined;
      const next = afterTurn({ count: run.turns, calledTools: true, told: false }, limit);
      return next === "wrap-up" ? { tasks: [hookTask(task, { run: String(run.first) })] } : undefined;
    },
  };
}
