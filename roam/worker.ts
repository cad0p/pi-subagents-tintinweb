/**
 * The Pi Roam half of @cad0p/pi-subagents-tintinweb: the CLI's four subagent tools (Agent, SendMessage, ListAgents,
 * TaskStop) on Pi Roam's own engine, in every chat of the session.
 *
 * WHAT IT DOES NOT DRAW: Pi Roam's subagents plugin keeps the bar, the list and each helper's tab, and they read the
 * session's agent thing — so a helper this engine starts IS a chat that page shows, with its own composer and its own
 * Stop. What changes here is who writes the rows and who answers the model: the tool names, fields and sentences are
 * the CLI's, from the shared half, and the built-in subagent tools are switched off in pi.json so a model never sees
 * two sets.
 */
import { contribute, defineFacet, reportWarning, withTicks } from "@earendil-works/p4/v1";
import {
  HarnessPlugins,
  SessionHarness,
  SessionSettings,
  type SessionObjects,
} from "@earendil-works/p4/v1/worker/harness";
import { Cell, createRoamEngine, durableHost } from "./engine.js";
import { subagentsPlugin } from "./plugin.ts";

/** The built-in tools a helper may inherit, as pi names them on this host. */
const BUILTIN_TOOL_NAMES = ["read", "write", "edit", "bash", "codemode"];

/** One tick of the session's agent thing, as Roam's own tools take it. */
type Ticked = {
  addAgent(row: object, context: unknown): Promise<unknown>;
  archiveAgent(change: object, context: unknown): Promise<unknown>;
  setModel(change: object, context: unknown): Promise<unknown>;
  setTools(change: object, context: unknown): Promise<unknown>;
};

export default defineFacet((host, self) => {
  contribute(host, subagentsPlugin.id("engine"), (self) => {
    const settings = self.registry(SessionSettings);
    const harness = self.registry(SessionHarness);
    /** The session's objects as the last call had them; the engine reads the agent thing through this. */
    const given = new Cell<SessionObjects | undefined>(undefined);

    const objects = (): SessionObjects | undefined => {
      const now = harness.value?.objects;
      if (now !== undefined) given.set(now);
      return now;
    };

    // THE CARRIER WAITS FOR THESE, so they are given as soon as the harness has them, not when a tool call happens to
    // ask: Roam's carrier setup waits on `given` for the session's objects before it starts its helper's first
    // conversation (`until(sources.given, () => open.objects !== undefined)`). MEASURED with only the lazy setting
    // above: a spawn answered the CLI's sentence and the helper's row appeared in the bar — and its conversation never
    // ran (ListAgents said "idle" for ever, no request left the worker).
    objects();
    self.on(harness, () => void objects());

    /** The agent thing as this call may use it, narrowed to one tick (Roam's own rule, withTicks). */
    const agentFor = (tick: "spawn" | "archive" | "configure"): Ticked => {
      const agent = objects()?.agent as unknown;
      if (agent === undefined) throw new Error("pc.subagents: this chat has no agent thing");
      const narrowed = withTicks(agent as never, tick as never);
      if (narrowed === undefined)
        throw new Error("pc.subagents: this chat's agents may no longer " + tick + " its helpers (ask a person)");
      return narrowed as unknown as Ticked;
    };

    const engine = createRoamEngine({
      session: {
        settings,
        harness,
        given,
        agent: {
          get granted() {
            const agent = objects()?.agent as unknown as { granted?: ReadonlySet<string> } | undefined;
            return agent?.granted;
          },
          addAgent: (row, context) => agentFor("spawn").addAgent(row, context),
          archiveAgent: (change, context) => agentFor("archive").archiveAgent(change, context),
          setModel: (change, context) => agentFor("configure").setModel(change, context),
          setTools: (change, context) => agentFor("configure").setTools(change, context),
          get subagents() {
            return objects()?.agent?.subagents;
          },
          get archivedSubagents() {
            return objects()?.agent?.archivedSubagents;
          },
        },
      },
      rules: {
        host: durableHostFor(),
        cwd: () => process.env.HOME ?? "/",
      },
    });

    // The engine's own tasks (the anchor and the carrier that resumes after a restart) and its four tools, in every
    // conversation of the session.
    self.contribute(HarnessPlugins, [engine]);
  });
});

/** The person's own agent files, on the machine their Pi runs on. */
function durableHostFor() {
  return durableHost({
    agentDir: (process.env.HOME ?? "") + "/.pi/agent",
    builtinToolNames: BUILTIN_TOOL_NAMES,
    warn: (message: string) => reportWarning(message),
  });
}
