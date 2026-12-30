/**
 * The built engine (dist/durable/engine.js) in a bare pi-durable harness over a SQLite store, with a model that answers
 * from a function. Run by itself (`node roam-engine-bench.ts <dir>`) it starts a helper and kills its own process while
 * the helper is mid-answer: the crash test's first half.
 */
import { mkdirSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  CodemodeSandbox,
  createCodemodeExtension,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  Harness,
} from "@earendil-works/pi-roam/v1/worker";
import { createRoamEngine, depthOf, helpersOf, readRows } from "../../dist/durable/engine.js";

const context: any = BACKGROUND_CONTEXT;
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The model's reply to the newest message: words, a script to run (`{ code }`), or a tool call (`{ call, args }`). */
/** A model's turn: words, a script to run (`{ code }`), or the tool calls it makes (one, or several at once). */
export type Respond = (
  text: string,
  model: string,
  /** All the words it was given, the newest message's too. */
  given: string,
) =>
  | Promise<string | { code: string } | { call: string; args: object } | { calls: { call: string; args: object }[] }>
  | string
  | { code: string }
  | { call: string; args: object }
  | { calls: { call: string; args: object }[] };

/** A direct tool call, the CLI's shape: the model names the tool, not a script. */
export const call = (name: string, args: object) => ({ call: name, args });

/** A script calling subagent tool `action`. */
export const act = (action: string, args: object) => ({
  code: `return await tools.pi__subagents__tools__${action}(${JSON.stringify(args)});`,
});

export async function openBench(
  dir: string,
  respond: Respond,
  options?: {
    rowWaitMs?: number;
    heldPollMs?: number;
    helperStarted?: (helper: any, runtime: any, context: any) => Promise<void> | void;
    trust?: any;
    offList?: (conversation: string, model: any) => Promise<boolean>;
    /** Pi Roam's own session things, for what only they refuse. */
    session?: any;
    /** What the model says after a tool's result, from all the words it was given; left out: "ok". */
    afterTool?: (given: string) => ReturnType<Respond>;
    /** One more extension of the conversations, beside the engine. */
    extension?: any;
  },
) {
  mkdirSync(dir, { recursive: true });
  /** Every model call: the newest message, and all the words the model was given. */
  const requests: { model: string; text: string; given: string }[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: "faux", models: [{ id: "main-model" }, { id: "helper-model" }] });
  models.setProvider(faux.provider);
  const reply = async (request: any, _options: any, _state: any, model: any) => {
    const last = request.messages.findLast((message: any) => message.role !== "system");
    const words = ({ content }: any): string =>
      typeof content === "string" ? content : content.map((part: any) => part.text ?? "").join("");
    const text = words(last);
    requests.push({ model: model.id, text, given: request.messages.map(words).join("\n") });
    // After a script's result the model has nothing to add.
    const said =
      last.role === "toolResult" ? ((await options?.afterTool?.(requests.at(-1)!.given)) ?? "ok") : await respond(text, model.id, requests.at(-1)!.given);
    if (typeof said === "string") return fauxAssistantMessage([fauxText(said)]);
    // A turn with several calls is what a model does when it starts a fan-out: the calls are made together.
    if ("calls" in said)
      return fauxAssistantMessage(
        said.calls.map(({ call: named, args }) => fauxToolCall(named, args as any)),
        { stopReason: "toolUse" },
      );
    const [name, args] = "code" in said ? ["codemode", said] : [said.call, said.args];
    return fauxAssistantMessage([fauxToolCall(name, args as any)], { stopReason: "toolUse" });
  };
  faux.setResponses(Array.from({ length: 300 }, () => reply) as any);

  const registry = createRegistry();
  registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), inlineBudget: 0 } as any));
  const engine = createRoamEngine({ heldPollMs: 50, ...options });
  registry.install(engine);
  if (options?.extension !== undefined) registry.install(options.extension);
  const reports: string[] = [];
  const storage = await openNodeSqliteStorage(`${dir}/harness.db`);
  const harness: any = await Harness.open(
    storage,
    { models, registry, onReport: (report: any) => reports.push(`${report.kind}: ${report.error}`) } as any,
    context,
  );
  const agent = { model: { provider: "faux", modelId: "main-model" } };
  const root: any = await harness.root(context, { agent } as any);

  const rows = () => readRows(harness, context);
  /** A conversation's stored agent (its cwd, model and tools). */
  const agentOf = async (of: any) => (await harness.snapshot(AgentDoc, of.id, context)) ?? {};
  const conversation = async (name: string) => {
    const found = Object.entries<any>(await rows()).find(([, row]) => row.name === name);
    if (found === undefined) throw new Error(`no helper is named ${name}`);
    return harness.conversation(Number(found[0]), context);
  };
  /** Every message of a conversation, as `role: text`. */
  const transcript = async (of: any): Promise<string[]> => {
    const page = await of.entries({ order: "ascending" }, 200, undefined, context);
    return page.items
      .filter((entry: any) => entry.kind !== "pi.system")
      .flatMap((entry: any) => entry.model ?? [])
      .map(({ role, content }: any) => {
        const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
        return `${role}: ${parts.map((part: any) => part.text ?? `<${part.type}>`).join(" ")}`;
      });
  };
  const underWay = (): Promise<any[]> =>
    harness.commit(async (tx: any) => {
      // The bundle's own names: the engine renames Roam's maker, so its carriers are pc.subagents.*
      const page = await tx.scanTasks({ kind: "pc.subagents.reporter" }, 100);
      return page.items.filter((task: any) => task.state.status !== "terminal");
    }, context);
  const messagesUnderWay = async () => (await underWay()).length;
  /** Until `count` messages are in their helpers' conversations and wait for the answer. */
  const delivered = async (count: number, ms = 5000) => {
    const end = Date.now() + ms;
    while ((await underWay()).filter((task) => task.state.checkpoint?.phase === "settled").length < count) {
      if (Date.now() > end) throw new Error(`fewer than ${count} messages arrived in ${ms} ms`);
      await sleep(20);
    }
  };
  return {
    harness,
    root,
    engine,
    context,
    requests,
    reports,
    rows,
    agentOf,
    depthOf,
    helpersOf,
    conversation,
    transcript,
    messagesUnderWay,
    delivered,
    thread: () => harness.createConversation({ ownership: { kind: "ownerless" }, agent } as any, context),
    ask: async (of: any, content: string) =>
      (await (await of.submit({ type: "input", content }, context)).wait(context)).status as string,
    /** Until no message to a helper is under way and `threads` rest; false when that takes longer than `ms`. */
    quiet: async (threads: any[] = [root], ms = 8000) => {
      const end = Date.now() + ms;
      while ((await messagesUnderWay()) > 0) {
        if (Date.now() > end) return false;
        await sleep(20);
      }
      for (const thread of threads) await thread.waitForIdle(context);
      return true;
    },
    close: () => harness.close(context),
  };
}

if (process.argv[1]?.endsWith("roam-engine-bench.ts")) {
  const bench = await openBench(process.argv[2]!, async (text) => {
    if (text.includes("start slow work")) return act("spawn", { name: "slow", task: "Think long" });
    if (text.includes("Think long")) {
      await sleep(100);
      process.kill(process.pid, "SIGKILL");
    }
    return "ok";
  });
  await bench.ask(bench.root, "start slow work");
  await sleep(10_000);
}
