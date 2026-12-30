// The server half: the agent profiles of a chat that isn't made yet. A chat's own worker answers for it (worker.ts); before
// the first message there is none, and the folder it will work in can still change.
import { join } from "node:path";
import { allow, constant, defineFacet, deny, type KindName, reportWarning } from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, givesTo, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { placeAccess } from "@earendil-works/pi-roam/v1/server/files";
import { NewChatProfiles } from "./contract.ts";
import { filesThere, hostModels, machineIdOf, onASlice, personHomeOnSlice, THIS_DEVICE } from "./person.ts";
import { labelOf, listOf, type Offers, type RunsAs, stepOf } from "./profile-answers.ts";
import { DEFAULT_PROFILE, nextPick, type PersonEnv, personRules, pickedModels, type ProfilePick, readPersonFiles } from "./profile-rules.js";

type Word = "yes" | "no" | "unknown";
/** Answered by the slice's approvals plugin on the server: whether the person let a folder bring agents and settings of its own. */
const FOLDER_TRUST = Symbol.for("pc.approvals.folder-trust");

/** What the person said about `folder` (its real path). Nobody to ask, or a store that can't be read: "no". */
async function folderWord(env: PersonEnv, home: string, folder: string, context: unknown): Promise<Word> {
  const machine = machineIdOf(env);
  const ask = (globalThis as Record<symbol, unknown>)[FOLDER_TRUST] as ((question: object) => Promise<Word>) | undefined;
  try {
    // Another machine's own pi list counts for its folders, so the plugin reads it there.
    // Here it is asked with the agents' home, as a chat's worker does: no card's yes counts for that folder.
    const word = await ask?.({ machine, folder, files: true, ...(machine === THIS_DEVICE ? { home: process.env.HOME ?? "" } : { home, env, context }) });
    return word === "yes" || word === "unknown" ? word : "no";
  } catch (error) {
    reportWarning("pc.subagents: whether " + folder + " may bring agents of its own could not be asked — " + (error instanceof Error ? error.message : String(error)));
    return "no";
  }
}

/** `env` as a chat in `folder` has it. */
function at(env: PersonEnv, folder: string): PersonEnv {
  return {
    cwd: folder,
    readTextFile: (path, context) => env.readTextFile(path, context),
    listDir: (path, context) => env.listDir(path, context),
    fileInfo: (path, context) => env.fileInfo(path, context),
    canonicalPath: (path, context) => env.canonicalPath(path, context),
    exec: (command, options, context) => env.exec(command, options, context),
  };
}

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
        const there = await machines.value.reach(machine, kind as KindName, context as never);
        if (there === undefined) return { refusal: "This machine can't be reached now, so your agent types can't be read." };
        const env = there.env as unknown as PersonEnv;
        const theirs = personHomeOnSlice(env);
        const home = theirs ?? there.home;
        let word: Word = "yes";
        let cwd = folder === "" ? there.home : folder;
        // The folder the yes is asked for is the one that is read, also when its name is made to lead elsewhere meanwhile.
        const asksHere = onASlice();
        const real = !asksHere || folder === "" ? undefined : await env.canonicalPath(folder, context);
        if (real?.ok) cwd = real.value;
        // As in a chat: on a slice a folder's own agents wait for the person's yes, asked here and never by the page.
        const project = async () => {
          if (folder === "") return false;
          word = real?.ok ? await folderWord(env, home, real.value, context) : "no";
          return word === "yes";
        };
        const files = await readPersonFiles(at(env, cwd), context, { home, ...(asksHere || folder === "" ? { project } : {}) });
        if ("refusal" in files) return files;
        const { registry } = personRules(filesThere(files), files.cwd);
        const last = picks.at(-1);
        const known = (name: string) => name === DEFAULT_PROFILE || registry.has(name);
        const gone = last === undefined || known(last) ? undefined : files.withheld !== undefined && (word as Word) === "unknown" ? "asks" : "no";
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
          if ("refusal" in now) return { name: "", label: "" };
          return { ...(await labelOf(now, on, models, offers(), context)), ...(now.gone === undefined ? {} : { gone: now.gone }) };
        },
        step: async ({ picks, now: on, back }, context) => {
          const now = await chat(picks, context);
          return "refusal" in now ? { said: now.refusal } : stepOf(now, on, back, models, offers(), context);
        },
      };
    },
    {
      admit: ({ workspace, machine }, principal, self) => {
        const caller = callerOfPrincipal(principal);
        if (caller.kind !== "person") return constant(deny("pc.subagents: a new chat's profiles are for a person"));
        return self.derive([givesTo(self, workspace, caller), placeAccess({ workspace, machine }, caller, self)], ([given, access]) => {
          if (access.kind === "none") return deny(access.denial.text, access.denial.message);
          if (access.kind === "read") return deny("pc.subagents: this machine's files are not this person's to use here");
          return allow({ kind: given[machine]!.kind as string });
        });
      },
    },
  );
});
