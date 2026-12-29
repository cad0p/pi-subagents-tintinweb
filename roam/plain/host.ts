// How the worker half fits a Pi Roam that a person installed themselves, in the place of roam/host.ts:
//
// - An agent gets these tools only while Pi Roam's own subagents are off (their switch, wherever the chat is).
// - The engine holds parts of one Pi Roam version, so on another one the plugin gives nothing; Settings says why.
// - No approvals plugin asks here, so an agent file runs as in the pi CLI: a person's own at once, a project's when the
//   CLI trusts that folder.
// - Pi Roam's own list of an agent's tools is coarser than an agent file, so each call is checked against the file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type FacetSelf, withTicks } from "@earendil-works/pi-roam/v1";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { defineExtension, type Extension, PI_ROAM_CODE } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, HarnessPlugins, HeldThings } from "@earendil-works/pi-roam/v1/worker/harness";
import { folderRefusal, helperPartsNow } from "./engine.js";
import { fits } from "./fits.ts";
import type { OwnFiles } from "./own-files.ts";

/** Whether the engine runs on this Pi Roam at all. */
export const runsHere = (): boolean => fits(JSON.parse(readFileSync(join(PI_ROAM_CODE.root, "package.json"), "utf8")).version);

/** A call as a hook sees it, and what the hook reads of the chat it is made in. */
type Api = { readonly conversationId: unknown; readonly registry: unknown; snapshot(doc: unknown, context: unknown): Promise<object | undefined> };

/**
 * An agent's own list of tools, checked at each call. Pi Roam keeps a list by tool and by whole namespace, and none when
 * a tool has no name it can be asked by; the agent file can say more. A script's own calls come here too, so the tool
 * that runs scripts needs no check itself.
 */
const limits = defineExtension({
  name: "pc.subagents.limits",
  hooks: [
    {
      task: "pi.tool",
      handlers: {
        beforeTool: async (call: { name: string }, api: Api, context: unknown) => {
          if (call.name === "codemode") return undefined;
          // Only the engine's rows are read, which are empty before the first agent.
          const rows = { doc: async (doc: unknown) => (await api.snapshot(doc, context)) ?? { rows: {} } };
          const parts = await helperPartsNow(rows as never, api.conversationId as never, api.registry as never);
          if (parts === undefined || parts === null || parts.tools.some(({ name }) => name === call.name)) return undefined;
          return { block: "This agent's file doesn't give it the tool " + call.name + "." };
        },
      },
    },
  ] as never,
});

/** Gives every conversation of the session the engine, with its tools only while Pi Roam's own subagents are off. */
export function offer(self: FacetSelf, engine: Extension, beside: readonly Extension[]): void {
  const on = [engine, ...beside, limits];
  // The tasks and hooks stay: an agent that works when the switch turns finishes without these tools, and its result
  // still arrives. Scheduled jobs go on too.
  const { name, tasks, hooks } = engine;
  const off = [defineExtension({ name, tasks, hooks } as never), limits];
  const held = self.registry(HeldThings);
  /** Pi Roam's own subagents as this session's agents have them: the nearest one, as Pi Roam's own part takes it. */
  const theirs = () => withTicks(held.value?.things.get(SubagentToolsKind.name)?.at(-1)?.ref as never, "use" as never) as { enabled: { value: boolean } } | undefined;
  // Only a switch that says off: hidden, not given to agents or just loading is not a choice for these.
  const ours = () => theirs()?.enabled.value === false;
  const tools = self.writable(ours());
  let stop: (() => void) | undefined;
  const follow = () => {
    stop?.();
    const switched = theirs();
    stop = switched === undefined ? undefined : againWhen([switched.enabled] as never, (now) => now)(follow);
    if (tools.value !== ours()) tools.set(ours());
  };
  follow();
  self.on(held, follow);
  self.open(
    async () => undefined,
    () => stop?.(),
  );
  self.contribute(
    HarnessPlugins,
    self.derive([tools], ([now]) => (now ? on : off)),
  );
}

/** `<folder>` of a project's agent file. */
const projectOf = (file: string): string | undefined => /^(.*)\/\.(?:pi|agents)\/agents\/[^/]+$/s.exec(file)?.[1];

export const ownFiles = (): OwnFiles => {
  type Place = { env: unknown; agentDir: string };
  /** By folder, then by machine: a session can work in the same path on two. */
  const places = new Map<string, Map<string, Place>>();
  return {
    seen: (folder, place) => {
      const there = places.get(folder) ?? new Map<string, Place>();
      places.set(folder, there.set(String((place.env as { id: unknown }).id), place));
    },
    allowed: async ({ type, file }, context) => {
      const all = [...places.values()].flatMap((there) => [...there.values()]);
      // One of the person's own.
      if (all.some(({ agentDir }) => dirname(file) === agentDir + "/agents")) return true;
      const folder = projectOf(file);
      const there = folder === undefined ? [] : [...(places.get(folder)?.values() ?? [])];
      /** Whether the CLI would trust the folder on that machine. One that can't be asked about is not trusted. */
      const trusts = async (place: Place) =>
        folder + "/.pi/agent" === place.agentDir ||
        (await folderRefusal(place as never, folder!, context as never).catch(() => "")) === undefined;
      // The question doesn't say which machine: every one that has this folder must trust it.
      if (there.length > 0 && (await Promise.all(there.map(trusts))).every(Boolean)) return true;
      return {
        refusal:
          `Agent type "${type}" comes from a file of this project (${file}) that replaces the instructions agents work by, or leaves the person's steering rules out. ` +
          "It runs only once the person trusts that folder, with /trust in a pi CLI session there, on every machine this chat has used it on, so no agent was started. Use another type, or do the work yourself.",
      };
    },
  };
};
