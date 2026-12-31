// The server half: the agent profiles of a chat that isn't made yet, and the files behind every chat's. A chat's own worker
// says which it has (worker.ts); before the first message there is none, and the folder it will work in can still change.
import { join } from "node:path";
import { type AdmitSelf, allow, constant, defineFacet, deny, type KindName, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, givesTo, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { placeAccess } from "@earendil-works/pi-roam/v1/server/files";
import { AgentFiles, NewChatProfiles } from "./contract.ts";
import { settingsOf, setSetting } from "./agent-settings.ts";
import { hostModels } from "./person.ts";
import { labelOf, listOf, offered, type Offers, type RunsAs, stepOf } from "./profile-answers.ts";
import { mayChange, openAgent, reachedOf, saveAgent, turnedOff, typesIn, unsaidOf, whereOf } from "./profile-files.ts";
import { DEFAULT_PROFILE, modelList, nextPick, pickedModels, type ProfilePick, READ_ONLY_TOOLS } from "./profile-rules.js";

/** Whoever may use that machine there, with its kind from the server's own answer. */
const usesMachine = <T extends { readonly kind: string }>(what: string, admitted: (kind: string, person: string) => T) =>
  ({ workspace, machine }: { workspace: WorkspaceId; machine: MachineId }, principal: Parameters<typeof callerOfPrincipal>[0], self: AdmitSelf) => {
    const caller = callerOfPrincipal(principal);
    if (caller.kind !== "person") return constant(deny(`pc.subagents: ${what} are for a person`));
    return self.derive([givesTo(self, workspace, caller), placeAccess({ workspace, machine }, caller, self)], ([given, access]) => {
      if (access.kind === "none") return deny(access.denial.text, access.denial.message);
      if (access.kind === "read") return deny("pc.subagents: this machine's files are not this person's to use here");
      return allow(admitted(given[machine]!.kind as string, String(caller.person)));
    });
  };

export default defineFacet((host) => {
  host.serve(
    NewChatProfiles,
    ({ workspace, machine, folder }, _principal, { kind }, self) => {
      const machines = self.registry(MachineConnections);
      const runtime = self.registry(ServerRuntime);
      // A worker's folder, which the store is found from; no file of it is read.
      const dir = () => join(runtime.value.dataDir, "workers", "server");
      const models = hostModels(dir);
      const offers = (): Offers => ({ host: runtime.value.host as never, dir: dir(), of: { workspace, agents: "new" } });

      /** What the chat will run as, with its picks: the files are read at each call, as the worker does. */
      const chat = async (picks: readonly string[], context: unknown): Promise<(RunsAs & { gone?: "no" | "asks" }) | { refusal: string }> => {
        const types = await typesIn(reachedOf(await machines.value.reach(machine, kind as KindName, context as never)), folder, context);
        if ("refusal" in types) return types;
        const { registry, files, word } = types;
        const last = picks.at(-1);
        const known = (name: string) => name === DEFAULT_PROFILE || registry.has(name);
        const gone = last === undefined || known(last) ? undefined : files.withheld !== undefined && word === "unknown" ? "asks" : "no";
        let pick: ProfilePick | undefined;
        if (gone === undefined) for (const name of picks) if (known(name)) pick = nextPick(pick, name, registry.get(name));
        return {
          registry,
          main: true,
          name: pick?.name ?? DEFAULT_PROFILE,
          patterns: pickedModels(pick, registry) ?? models.settings().enabledModels ?? [],
          ...(gone === undefined ? {} : { gone }),
        };
      };
      return {
        list: async (_asked, context) => {
          const now = await chat([], context);
          return "refusal" in now ? { profiles: [], refusal: now.refusal } : { profiles: listOf(now, models) };
        },
        label: async ({ picks, now: on }, context) => {
          const now = await chat(picks, context);
          // The name stays, and a press on it says why the files can't be read.
          if ("refusal" in now) return { name: picks.at(-1) ?? DEFAULT_PROFILE, label: picks.at(-1) ?? DEFAULT_PROFILE };
          return { ...(await labelOf(now, on, models, offers(), context)), ...(now.gone === undefined ? {} : { gone: now.gone }) };
        },
        step: async ({ picks, now: on, back }, context) => {
          const now = await chat(picks, context);
          return "refusal" in now ? { said: now.refusal } : stepOf(now, on, back, models, offers(), context);
        },
      };
    },
    { admit: usesMachine("a new chat's profiles", (kind) => ({ kind })) },
  );
  host.serve(
    AgentFiles,
    ({ workspace, machine, folder }, _principal, { kind, person }, self) => {
      const machines = self.registry(MachineConnections);
      const runtime = self.registry(ServerRuntime);
      const dir = () => join(runtime.value.dataDir, "workers", "server");
      const models = hostModels(dir);
      const there = async (context: unknown) => reachedOf(await machines.value.reach(machine, kind as KindName, context as never));
      const allowed = async (context: unknown) => {
        if (!(await mayChange(person, context))) throw new Error("Only the owner of this piercloud changes its agent files.");
      };
      return {
        rules: async (_asked, context) => ({ may: await mayChange(person, context), readOnlyTools: READ_ONLY_TOOLS }),
        off: async (_asked, context) => {
          await allowed(context);
          return turnedOff(await there(context), folder, context);
        },
        open: async ({ name, from }, context) => {
          await allowed(context);
          return openAgent(await there(context), folder, name, from, models, context);
        },
        where: async ({ name }, context) => {
          await allowed(context);
          return whereOf(await there(context), folder, name, context);
        },
        unsaid: async (_asked, context) => {
          await allowed(context);
          return unsaidOf(await there(context), folder, models, context);
        },
        settings: async (_asked, context) => {
          await allowed(context);
          return settingsOf(await there(context), folder, context);
        },
        set: async (asked, context) => {
          await allowed(context);
          return setSetting(await there(context), folder, asked, person, context);
        },
        models: async ({ patterns }, context) => {
          await allowed(context);
          const rows = await offered({ host: runtime.value.host as never, dir: dir(), of: { workspace, agents: "new" } }, context);
          return { ...modelList(patterns, rows, dir()), settings: [...(models.settings().enabledModels ?? [])] } as never;
        },
        save: async (asked, context) => {
          await allowed(context);
          return saveAgent(await there(context), folder, asked, person, models, context);
        },
      };
    },
    { admit: usesMachine("agent files", (kind, person) => ({ kind, person })) },
  );
});
