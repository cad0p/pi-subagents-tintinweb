// How the worker half fits a Pi Roam that a person installed themselves, in the place of roam/host.ts:
//
// - An agent gets these tools only while Pi Roam's own subagents are off (their switch, wherever the chat is).
// - The engine holds parts of one Pi Roam version, so on another one the plugin gives nothing; Settings says why.
// - No approvals plugin asks here, so an agent file runs as in the pi CLI: a person's own at once, a project's when the
//   CLI trusts that folder.
// - What an agent file leaves out is gone for that agent (whole.ts); each call is checked against the file as well.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type FacetSelf, withTicks } from "@earendil-works/pi-roam/v1";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { defineExtension, type Extension, PI_ROAM_CODE } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, HarnessPlugins, HeldThings, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { agentFileFolder, agentFileRefusalText, helperPartsNow, projectOfAgentFile } from "./engine.js";
import { fits } from "./fits.ts";
import type { OwnFiles } from "./own-files.ts";
import { canKeepWhole, keepWhole } from "./whole.ts";

/** Whether the engine runs on this Pi Roam at all. */
export const runsHere = (): boolean => fits(JSON.parse(readFileSync(join(PI_ROAM_CODE.root, "package.json"), "utf8")).version);

/** A call as a hook sees it, and what the hook reads of the chat it is made in. */
type Api = { readonly conversationId: unknown; readonly registry: unknown; snapshot(doc: unknown, context: unknown): Promise<object | undefined> };

/**
 * An agent's own list of tools, checked at each call too, whatever its conversation's stored choice says by then. A
 * script's own calls come here as well, so the tool that runs scripts needs no check itself.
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
  const harness = self.registry(SessionHarness);
  /** Whether the session's agents are held to their files. Also with these tools off: an agent may still be at work. */
  const holds = () => {
    const durable = harness.value?.durable;
    if (durable === undefined || !canKeepWhole(durable)) return false;
    keepWhole(durable);
    return true;
  };
  // Only a switch that says off: hidden, not given to agents or just loading is not a choice for these.
  const ours = () => holds() && theirs()?.enabled.value === false;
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
  self.on(harness, follow);
  self.open(
    async () => undefined,
    () => stop?.(),
  );
  self.contribute(
    HarnessPlugins,
    self.derive([tools], ([now]) => (now ? on : off)),
  );
}

export const ownFiles = (): OwnFiles => {
  type Place = { env: unknown; agentDir: string };
  /** By folder, then by machine: a session can work in the same path on two. */
  const places = new Map<string, Map<string, Place>>();
  return {
    seen: (folder, place) => {
      const there = places.get(folder) ?? new Map<string, Place>();
      places.set(folder, there.set(String((place.env as { id: unknown }).id), place));
    },
    allowed: async ({ type, file, why }, context, copies) => {
      const all = [...places.values()].flatMap((there) => [...there.values()]);
      // One of the person's own.
      if (all.some(({ agentDir }) => dirname(file) === agentDir + "/agents")) return true;
      const project = projectOfAgentFile(file);
      const there = project === undefined ? [] : [...(places.get(project)?.values() ?? [])];
      let folder: string | undefined = there.length === 0 ? (project ?? file) : undefined;
      // The question doesn't say which machine: every one that has this folder must trust it. One that can't be asked
      // about is not trusted.
      for (const place of there)
        folder ??= await agentFileFolder(place as never, file, copies, context as never).catch(() => project);
      if (folder === undefined) return true;
      return {
        refusal: agentFileRefusalText(
          { type, file, folder, why },
          "Nobody can be asked from here. The user allows it with /trust in a pi CLI session in that folder, on every machine this chat has used it on.",
        ),
      };
    },
  };
};
