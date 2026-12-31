/**
 * spawn-folder.ts — the folder an `Agent` call names (`cwd`), checked on the machine of the chat that calls.
 *
 * The rule and its sentences are the CLI's (`shared/spawn-cwd.ts`), and so is the list of trusted folders: the
 * person's `~/.pi/agent/trust.json`, read by the CLI's own file (`pi-cli-tools`). Nothing here writes to that list.
 *
 * On a slice the agents' tools run as a user who may not open that file, so the host brings its text (`TrustFiles`).
 * There the host can also ask the person, on a card: `folderToAsk` says which folder a call needs their yes for.
 */
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "pi-cli-tools";
import { assertSpawnCwdExists, folderWithoutYes, type HostFiles, type MachineFiles, normalizeSpawnCwd, type PersonEnv, readOn, type SpawnCwdContext, type TrustHost, targetTrustRefusal } from "../shared/index.js";
import { type Machine, onMachine } from "./pi-tools-machine.js";

/** The two files the rule needs of the person's own, brought by the host: their text, null for one that isn't there. */
export type TrustFiles = { readonly list: string | null; readonly settings: string | null };

/** Whose list it is, and the machine it is asked on. */
export type TrustPerson = {
  readonly env: PersonEnv;
  /** `<home>/.pi/agent`. */
  readonly agentDir: string;
  /** Left out: the machine's own files are read. Throws when it can't bring them, and then no folder is opened. */
  readonly trustFiles?: () => Promise<TrustFiles>;
  /** Whether this host asks the person when they haven't answered yet (`folderToAsk`). */
  readonly asks?: boolean;
};

/** The machine's files with the brought ones in the place of its own. */
function withBrought(machine: MachineFiles, agentDir: string, brought: TrustFiles | undefined): MachineFiles {
  if (brought === undefined) return machine;
  const texts = new Map([
    [agentDir + "/trust.json", brought.list],
    [agentDir + "/settings.json", brought.settings],
  ]);
  return {
    ...machine,
    read: (path) => (texts.has(path) ? (texts.get(path) ?? undefined) : machine.read(path)),
    real: (path) => (texts.has(path) ? (texts.get(path) === null ? undefined : path) : machine.real(path)),
  };
}

/** What `rule` says with the files and the list of trusted folders of the machine of `env`. */
async function withTrust<T>(person: TrustPerson, context: Context, rule: (host: TrustHost) => T): Promise<T> {
  const { env, agentDir } = person;
  const home = dirname(dirname(agentDir));
  const brought = await person.trustFiles?.();
  return readOn(env, home, context, (own) => {
    const machine = withBrought(own, agentDir, brought);
    const files: HostFiles = {
      read: (path) => machine.read(path) ?? null,
      list: () => [],
      exists: (path) => machine.real(path) !== undefined,
      isDirectory: (path) => machine.isDirectory(path),
      real: (path) => machine.real(path) ?? path,
    };
    const decision = (dir: string) => new ProjectTrustStore(agentDir).get(dir);
    const trust = {
      override: () => undefined,
      decision,
      needsDecision: (dir: string) => hasTrustRequiringProjectResources(dir),
      trustedByDefault: () => JSON.parse(machine.read(agentDir + "/settings.json") ?? "{}")?.defaultProjectTrust === "always",
      howToTrust: (dir: string) =>
        brought === undefined || ((machine.real(dir) ?? dir) + "/").startsWith(home + "/")
          ? `/trust in a pi CLI session there, by the person whose home is ${home}. Pi Roam can't do that from a chat yet.`
          : `here only folders in ${home} can be trusted, also if the person trusted this one in the pi CLI. Agents work in a container that has ` +
            "only that home in common with the piercloud, so the same path there is another folder. Move or copy the project into that home.",
      ...(brought === undefined || person.asks !== true
        ? {}
        : {
            refusal: (dir: string) =>
              `No agent can work in "${dir}" now: the folder brings its own instructions and skills, and ` +
              (decision(dir) === false
                ? `the person whose home is ${home} said no to it or to a folder above it. Don't ask again; only they change that, with "Ask me again" in Pi Roam's Settings (Folders, their rules and pictures) if it was a card, or with /trust in a pi CLI session. `
                : `the person whose home is ${home} hasn't said yes to it. Pi Roam asks them when an agent in one of their own chats calls Agent with this cwd. `) +
              "Without that, start the agent without cwd and tell it in the prompt to work in that directory.",
          }),
    };
    return onMachine({ env: env as unknown as Machine, home, context, files: machine }, () => rule({ files, trust }));
  });
}

/** The absolute folder `cwd` names, or the refusal, thrown. */
export const spawnFolder = (person: TrustPerson, cwd: unknown, call: SpawnCwdContext, context: Context): Promise<string | undefined> =>
  withTrust(person, context, (host) => normalizeSpawnCwd(host, cwd, call));

/**
 * The real path of the folder a call can't use only because the person hasn't answered for it. Undefined: the call may
 * go on, or is refused for another reason, also for a no of theirs.
 */
export const folderToAsk = (person: TrustPerson, cwd: unknown, call: SpawnCwdContext | undefined, context: Context): Promise<string | undefined> =>
  withTrust(person, context, (host) => {
    let folder: string | undefined;
    try {
      const { trust } = host;
      const trusting = { ...host, trust: { ...trust, override: () => true } };
      folder = call === undefined ? String(cwd) : normalizeSpawnCwd(trusting, cwd, call);
      if (folder === undefined || targetTrustRefusal(host, folder) === undefined || trust.decision(folder) !== null) return undefined;
    } catch {
      return undefined;
    }
    return host.files.real(folder);
  });

/** Why an agent may not go on in `folder`, by the list as it is now; undefined: it may. Thrown when it is gone. */
export const folderRefusal = (person: TrustPerson, folder: string, context: Context): Promise<string | undefined> =>
  withTrust(person, context, (host) => {
    assertSpawnCwdExists(folder, host.files);
    return targetTrustRefusal(host, folder);
  });

/** The folder whose yes a project's agent file still needs, by the shared rule on the CLI's list; undefined: it has it. */
export const agentFileFolder = (
  person: TrustPerson,
  file: string,
  copies: readonly (readonly [copy: string, from: string])[],
  context: Context,
): Promise<string | undefined> =>
  withTrust(person, context, (host) => folderWithoutYes({ ...host, agentDir: () => person.agentDir }, file, { copies }));
