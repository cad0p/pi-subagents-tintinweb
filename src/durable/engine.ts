/**
 * Pi Roam's subagent engine as a plain pi-durable extension, for a host that keeps many top-level conversations in one
 * store (bb's threads).
 *
 * The engine's source is used unchanged. It expects one main conversation per session and reads its helpers from a
 * session registry; here it is made once per PARENT conversation, over that parent's helpers alone, so what the engine
 * calls "main" is always the conversation that started the helper. That is what sends each answer to its own thread,
 * lets two threads use the same helper name, and lets a helper have helpers.
 *
 * The registry is `RowsDoc`: who each helper's parent is, its name and its choices. The rules (`depthOf`) and any view
 * (`helpersOf`) read the same document, so neither needs the engine.
 *
 * Install one engine per open harness: `registry.install(createRoamEngine())`. No other wiring: every call brings the
 * harness it runs in (its `api` or `runtime`).
 */
import { type Context, createContextKey, withContextValue } from "@earendil-works/chord/context";
import {
  AgentDoc,
  AssistantEntry,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  type Extension,
  LiveDoc,
  type RegistrySnapshot,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { Anchor, allowedTools, carrier, installedTool, subagentTools, withChordHost } from "roam-engine";
import type { TrustStore } from "../shared/host.js";
import { normalizeSpawnCwd } from "../shared/spawn-cwd.js";

type ModelChoice = { provider: string; model: string; thinking?: string };

/** One helper: its parent conversation, its name (unique among that parent's helpers not archived) and its choices. */
export type HelperRow = {
  parent: string;
  name: string;
  archived?: boolean;
  /** The folder it works in, when it was started somewhere other than its parent's. */
  cwd?: string;
  /** Left out or `null`: its parent's. */
  model?: ModelChoice | null;
  /** Left out or `null`: everything its parent may give. */
  tools?: string[] | null;
};

/** The helpers of a store, by conversation id. */
export type HelperRows = Readonly<Record<string, HelperRow>>;

export const RowsDoc = defineDoc<{ rows: Record<string, HelperRow> }>({
  kind: "pc.subagent-rows",
  version: 1,
  scope: "session",
  initial: () => ({ rows: {} }),
  checkpointWhen: () => true,
});

/** How far below a person's conversation `conversation` is: 0 for a top-level one, 1 for its helper, and so on. */
export function depthOf(rows: HelperRows, conversation: ConversationId | string): number {
  let depth = 0;
  for (let at = rows[String(conversation)]?.parent; at !== undefined; at = rows[at]?.parent) depth++;
  return depth;
}

/** The helpers `conversation` started, oldest first; archived ones only when asked. */
export function helpersOf(
  rows: HelperRows,
  conversation: ConversationId | string,
  options: { archived?: boolean } = {},
): (HelperRow & { conversation: string })[] {
  return Object.entries(rows)
    .filter(([, row]) => row.parent === String(conversation) && (options.archived === true || row.archived !== true))
    .map(([id, row]) => ({ ...row, conversation: id }));
}

/** What a tool call's `api` and a task phase's `runtime` have in common. */
type Api = {
  readonly conversationId: ConversationId;
  readonly registry: RegistrySnapshot;
  commit(change: (tx: Tx) => any, context: Context): Promise<any>;
  snapshot(token: any, ...rest: any[]): Promise<any>;
};
const ApiKey = createContextKey<Api>("pc.subagent-api");

/** The rows as the store has them now (none yet: empty). */
export async function readRows(api: Pick<Api, "snapshot">, context: Context): Promise<HelperRows> {
  return structuredClone((await api.snapshot(RowsDoc, context))?.rows ?? {});
}

/** A value the engine watches (its `RegistryValue` and `NativeWatchable`). */
class Cell<T> {
  readonly #subs = new Set<(value: T) => void>();
  constructor(public value: T) {}
  set(value: T): void {
    this.value = value;
    for (const sub of this.#subs) sub(value);
  }
  async watch(context: Context) {
    const first = this.value;
    let sub: ((value: T) => void) | undefined;
    const closed = new Promise<{ kind: "aborted" }>((resolve) => {
      const signal = context.abortSignal;
      if (signal?.aborted === true) resolve({ kind: "aborted" });
      else signal?.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
    });
    return {
      value: first,
      closed,
      start: (tell: (call: { kind: "value"; value: T }) => void) => {
        sub = (value) => void tell({ kind: "value", value });
        this.#subs.add(sub);
        if (this.value !== first) sub(this.value);
      },
      stop: async () => {
        if (sub !== undefined) this.#subs.delete(sub);
      },
    };
  }
}

/** How long a new helper's first message waits for its row: past it, the process died between the two commits. */
const ROW_WAIT_MS = 60_000;
/** How often a report held for a helper's own helpers looks again. */
const HELD_POLL_MS = 500;
/** The actions on helpers of one's own; the others may also name a sibling or `main`. */
const OWN_ACTIONS = new Set(["spawn", "update", "stop"]);

type Run = { kind: "busy" | "idle" | "failed" | "stopped" };
/** The engine as one conversation sees it. */
type Scope = { publish(): void; tools: Map<string, ToolRegistration<any, any, any>>; phases: Record<string, Phase> };
type Phase = (task: any, runtime: any, context: Context) => Promise<void>;

/** One helper about to receive its first message: who started it, its name and its task. */
export type HelperStarted = {
  parent: string;
  conversation: string;
  name: string;
  task: string;
  model?: ModelChoice | null;
};

export function createRoamEngine(
  options: {
    rowWaitMs?: number;
    heldPollMs?: number;
    /**
     * Which folders a helper may be started in (#360's rule, the CLI's own shared code): the host's trust facts,
     * asked per folder. Left out, a `location` is refused: a host that has not said which folders are trusted must
     * not guess.
     */
    trust?: TrustStore;
    /** Called when a helper's first message is about to be delivered. The host may write its own journal line
     * (a chat to open); a second call for the same helper is possible after a crash and must be harmless. */
    helperStarted?: (helper: HelperStarted, runtime: any, context: Context) => Promise<void> | void;
  } = {},
): Extension {
  const rowWaitMs = options.rowWaitMs ?? ROW_WAIT_MS;
  const heldPollMs = options.heldPollMs ?? HELD_POLL_MS;
  let rows: Record<string, HelperRow> = {};
  let loading: Promise<void> | undefined;
  const scopes = new Map<string, Scope>();
  const runs = new Map<string, Run>();
  /**
   * The folder a helper being started was told to work in, by its parent and its name: the spawn call resolves and checks it,
   * then Roam's own spawn writes the helper's row through `addAgent`, which is where the conversation's agent is
   * configured. Keyed by the pair because one script may start several helpers at once.
   */
  const wantedCwd = new Map<string, string>();
  const wantedKey = (parent: string, name: string) => parent + "\u0000" + name;

  /** `context` for the engine's code: its host and the `api` of this call, with the rows loaded. */
  const enter = async (api: Api, context: Context): Promise<Context> => {
    loading ??= readRows(api, context).then((stored) => {
      rows = { ...stored, ...rows };
      for (const made of scopes.values()) made.publish();
    });
    try {
      await loading;
    } catch (error) {
      loading = undefined;
      throw error;
    }
    const root = (run: (context: Context) => unknown, inner: Context) => run(inner);
    return withContextValue(ApiKey, api, withChordHost({ root }, context));
  };
  const apiOf = (context: Context): Api => {
    const api = context.value(ApiKey);
    if (api === undefined) throw new Error("roam-engine: called outside a tool or a task");
    return api;
  };

  /** Writes a helper's row and its agent in one commit, then tells the parent's scope and the helper's. */
  const change = async (
    conversation: string,
    patch: Partial<HelperRow>,
    agent: Parameters<typeof configure>[2] | undefined,
    context: Context,
  ) => {
    let written: HelperRow | undefined;
    // The callback answers nothing: a task's commit takes an answer for its next state.
    await apiOf(context).commit(async (tx) => {
      const doc = await tx.doc(RowsDoc);
      const row = JSON.parse(JSON.stringify({ ...doc.rows[conversation], ...patch })) as HelperRow;
      doc.rows[conversation] = row;
      if (agent !== undefined) await configure(tx, idOf(conversation), agent);
      written = structuredClone(row);
    }, context);
    rows = { ...rows, [conversation]: written! };
    for (const made of scopes.values()) made.publish();
  };
  /**
   * The folder a `location` names, checked by the CLI's own rule (`normalizeSpawnCwd`, #360): relative to the
   * calling conversation's folder, real folder only, never the conversation's own, and only a folder the host trusts.
   * Pi Roam's `location` also names a machine; a store has one, so naming another is refused rather than ignored.
   */
  const folderOf = async (location: any, me: string, context: Context): Promise<string> => {
    const raw = typeof location === "string" ? location : location?.folder;
    if (typeof raw !== "string" || raw === "") throw new Error('subagents: location must name a folder: { folder: "/the/folder" }');
    if (typeof location === "object" && location?.machine != null)
      throw new Error("subagents: a helper works on this machine; leave machine out of location");
    if (options.trust === undefined) throw new Error("subagents: this host has not said which folders are trusted, so a helper stays in your folder");
    const base = (await apiOf(context).snapshot(AgentDoc, idOf(me), context))?.cwd ?? "/";
    const cwd = normalizeSpawnCwd(
      { trust: options.trust },
      raw,
      { baseCwd: base, isolation: undefined, fileIsolation: undefined, type: String(), fork: false, worktreeIsolation: false },
    );
    return cwd ?? base;
  };
  const toolsFor = (allowed: string[] | null | undefined, context: Context) => {
    const { registry } = apiOf(context);
    const codemode = registry.tools().find(({ tool }) => tool.name === "codemode")?.extension;
    return { tools: allowedTools(allowed ?? null, registry, codemode ?? { name: "" }).tools };
  };

  /** The model of `parent` as it is now: what a helper that gives up its own goes back to. */
  const inherited = async (parent: string, context: Context): Promise<Parameters<typeof configure>[2]> => {
    const { model, thinkingLevel } = (await apiOf(context).snapshot(AgentDoc, idOf(parent), context)) ?? {};
    return { model: model ?? null, thinkingLevel: thinkingLevel ?? null };
  };

  /** The engine over `shown`'s helpers; `main` is who it reports to and calls "main". */
  const makeScope = (main: string, shown: () => [string, HelperRow][]): Scope => {
    const settings = new Cell<unknown>(undefined);
    const publish = () =>
      settings.set({ known: true, ended: false, main, model: null, location: null, conversations: new Map(shown()) });
    publish();
    const listed = (archived: boolean) =>
      new Cell({
        rows: shown()
          .filter(([, row]) => (row.archived === true) === archived)
          .map(([conversation, { name, model, cwd }]) => ({
            conversation,
            name,
            archived,
            run: runs.get(conversation) ?? { kind: "idle" },
            model: model ?? null,
            location: cwd === undefined ? null : { folder: cwd },
          })),
      });
    const agent = {
      granted: new Set(["spawn", "archive", "configure"]),
      addAgent: ({ conversation, name, model, tools }: HelperRow & { conversation: string }, context: Context) => {
        const cwd = wantedCwd.get(wantedKey(main, name));
        return change(
          conversation,
          { parent: main, name, model, tools, ...(cwd === undefined ? {} : { cwd }) },
          { ...(model == null ? {} : modelOf(model)), ...toolsFor(tools, context), ...(cwd === undefined ? {} : { cwd }) },
          context,
        );
      },
      archiveAgent: ({ conversation, archived }: { conversation: string; archived: boolean }, context: Context) =>
        change(conversation, { archived }, undefined, context),
      setModel: async ({ conversation, model }: { conversation: string; model: ModelChoice | null }, context: Context) =>
        change(conversation, { model }, model === null ? await inherited(main, context) : modelOf(model), context),
      setTools: ({ conversation, tools }: { conversation: string; tools: string[] | null }, context: Context) =>
        change(conversation, { tools }, toolsFor(tools, context), context),
      get subagents() {
        return listed(false);
      },
      get archivedSubagents() {
        return listed(true);
      },
    };
    const objects = { here: undefined, agent };
    const harness = new Cell({
      objects,
      closing: false,
      ready: async () => {},
      location: async () => undefined,
      // Asked when a helper's row could not be written: its first message then ends by itself (`ROW_WAIT_MS`).
      durable: { abortTask: async () => {} },
    });
    const sources = { settings, harness, given: new Cell(objects) };
    return {
      publish,
      tools: new Map(subagentTools(objects, sources, Carrier).map((tool) => [tool.name, tool])),
      phases: carrier(sources).definition.phases as unknown as Record<string, Phase>,
    };
  };
  const scoped = (key: string, make: () => Scope): Scope => {
    let made = scopes.get(key);
    if (made === undefined) {
      made = make();
      scopes.set(key, made);
    }
    return made;
  };
  const childrenOf = (parent: string) => Object.entries(rows).filter(([, row]) => row.parent === parent);
  const scopeOf = (parent: string) => scoped(parent, () => makeScope(parent, () => childrenOf(parent)));
  /** What a helper lists: its own helpers, and its siblings. */
  const viewOf = (me: string, parent: string) =>
    scoped(`view:${me}`, () => makeScope(parent, () => [...childrenOf(me), ...childrenOf(parent)]));

  /**
   * Whether the answer of helper `helper` has to wait: it is still in a run, or a message to one of ITS OWN helpers is
   * under way. A message to a sibling doesn't count: two helpers that write to each other would wait for ever.
   */
  const busy = async (tx: Tx, helper: ConversationId, self: unknown): Promise<boolean> => {
    if ((await tx.doc(LiveDoc, helper)).run !== undefined) return true;
    const query = { kind: like.name, conversationId: undefined, order: "descending" } as const;
    for (const status of ["running", "sleeping", "waiting", "pending"] as const) {
      let cursor: Parameters<Tx["scanTasks"]>[2];
      do {
        const page = await tx.scanTasks({ kind: query.kind, order: query.order, status } as never, 100, cursor);
        for (const task of page.items) {
          const { to } = task.input as { to: ConversationId };
          if (task.id !== self && rows[String(to)]?.parent === String(helper)) return true;
        }
        cursor = page.next;
      } while (cursor !== undefined);
    }
    return false;
  };

  /** One stored task kind for every scope; each phase runs in the scope of whoever started the helper. */
  const like = carrier({ settings: new Cell(undefined), harness: new Cell(undefined), given: new Cell(undefined) })
    .definition;
  const parentOf = ({ to, from, author }: { to: ConversationId; from?: unknown; author: { conversation: string } }) =>
    rows[String(to)]?.parent ?? (from === undefined ? String(author.conversation) : undefined);
  const routed =
    (phase: string): Phase =>
    async (task, runtime, outer) => {
      const context = await enter(runtime, outer);
      if (phase === "setup" && !(await rowThere(String(task.input.to), runtime.signal)))
        return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      const parent = parentOf(task.input);
      if (parent === undefined) throw new Error(`roam-engine: no helper is conversation ${task.input.to}`);
      if (phase === "setup" && task.input.first === true && options.helperStarted !== undefined) {
        await options.helperStarted(
          {
            parent: String(parent),
            conversation: String(task.input.to),
            name: String(task.input.name),
            task: String(task.input.text),
            model: rows[String(task.input.to)]?.model ?? null,
          },
          runtime,
          context,
        );
      }
      if (phase !== "settled") return scopeOf(parent).phases[phase](task, runtime, context);
      // A helper is done when its own helpers are: its report waits for them, and carries its newest answer.
      let newest: number | undefined;
      let held = false;
      await runtime.commit(async (tx: Tx) => {
        held = await busy(tx, task.input.to, runtime.taskId);
        if (held)
          return { status: "sleeping", until: runtime.now() + heldPollMs, checkpoint: task.state.checkpoint };
        newest = await newestAnswer(tx, task.input.to);
        return undefined;
      }, context);
      if (!held) await scopeOf(parent).phases[phase](task, answering(runtime, newest), context);
    };
  const rowThere = async (conversation: string, signal: AbortSignal): Promise<boolean> => {
    const end = Date.now() + rowWaitMs;
    while (rows[conversation] === undefined && Date.now() < end && !signal.aborted)
      await new Promise((resolve) => setTimeout(resolve, 20));
    return rows[conversation] !== undefined;
  };
  const Carrier = {
    definition: {
      ...like,
      phases: Object.fromEntries(Object.keys(like.phases).map((phase) => [phase, routed(phase)])),
    },
  } as unknown as ReturnType<typeof carrier>;

  const template = subagentTools({}, { settings: new Cell(undefined) }, Carrier);
  const tools = template.map((given) => {
    // Pi Roam keeps spawn, update and stop to the main conversation; here the depth rule decides who has helpers.
    const { scope: _mainOnly, ...tool } = given as typeof given & { scope?: "main" };
    const action = tool.name.split("__").at(-1)!;
    return installedTool({
      ...tool,
      execute: async (args: any, api: any, outer: any) => {
        if (args.schema !== undefined) throw new Error("subagents: schema is not available here; ask for JSON in the task");
        const context = await enter(api, outer);
        const me = String(api.conversationId);
        const key = args.location == null ? undefined : wantedKey(me, String(args.name ?? args.to));
        if (args.location != null) {
          if (action === "update")
            throw new Error("subagents: a helper's folder is set when it starts; leave location out of update");
          wantedCwd.set(key!, await folderOf(args.location, me, context));
        }
        // The entry lives only as long as this call: Roam's spawn writes the helper's row inside it, and a refusal
        // (a taken name, a bad task) must not leave a folder waiting for the next helper of that name.
        try {
          const parent = rows[me]?.parent;
          const name = args.name ?? args.to;
          const mine = parent === undefined || OWN_ACTIONS.has(action) || childrenOf(me).some(([, row]) => row.name === name);
          let scope = scopeOf(mine ? me : parent);
          if (action === "list") {
            if (parent !== undefined) scope = viewOf(me, parent);
            for (const [conversation, row] of Object.entries(rows))
              if (row.parent === me || row.parent === parent) runs.set(conversation, await runOf(api, conversation, context));
          }
          // The folder is already resolved and checked above: Roam resolves a `location` through its own places
          // ("your folder on your machine"), which a store has none of, so the call goes down without one and the
          // helper's row and agent carry the folder instead.
          return await scope.tools.get(tool.name)!.execute(key === undefined ? args : { ...args, location: null }, api, context as never);
        } finally {
          if (key !== undefined) wantedCwd.delete(key);
        }
      },
    });
  });
  return defineExtension({ name: "pi.subagents.tasks", tasks: [Anchor, Carrier], tools });
}

function idOf(conversation: string): ConversationId {
  return Number(conversation) as ConversationId;
}

/** A model choice as pi-durable stores it. */
function modelOf(model: ModelChoice): Parameters<typeof configure>[2] {
  const thinkingLevel = model.thinking as never;
  return { model: { provider: model.provider, modelId: model.model }, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

/** What helper `conversation` is doing now. */
async function runOf(api: Api, conversation: string, context: Context): Promise<Run> {
  const live = await api.snapshot(LiveDoc, idOf(conversation), context);
  if (live?.run !== undefined) return { kind: "busy" };
  if (live?.runFailure === undefined) return { kind: "idle" };
  return { kind: live.runFailure.reason === "aborted" ? "stopped" : "failed" };
}

/** The entry of the newest thing `conversation` answered. */
async function newestAnswer(tx: Tx, conversation: ConversationId): Promise<number | undefined> {
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 20, cursor);
    const found = page.items.find((entry) => AssistantEntry.is(entry));
    if (found !== undefined) return found.id;
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

/** `runtime`, whose settled answer is `newest` when that came later than the one that settled the message. */
function answering(runtime: any, newest: number | undefined): unknown {
  return new Proxy(runtime, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      if (key !== "readSignal") return value.bind(target);
      return async (...args: unknown[]) => {
        const read = await value.apply(target, args);
        const settled = read?.kind === "value" ? read.value : undefined;
        if (settled?.status !== "done" || newest === undefined || newest <= settled.answer) return read;
        return { ...read, value: { ...settled, answer: newest } };
      };
    },
  });
}
