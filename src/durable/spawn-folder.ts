/**
 * spawn-folder.ts — the folder an `Agent` call names (`cwd`), checked on the machine of the chat that calls.
 *
 * The rule and its sentences are the CLI's (`shared/spawn-cwd.ts`), and so is the list of trusted folders: the
 * person's `~/.pi/agent/trust.json`, read by the CLI's own file (`pi-cli-tools`). Nothing here writes to that list.
 */
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "pi-cli-tools";
import { assertSpawnCwdExists, type HostFiles, normalizeSpawnCwd, type PersonEnv, readOn, type SpawnCwdContext, type TrustHost, targetTrustRefusal } from "../shared/index.js";
import { type Machine, onMachine } from "./pi-tools-machine.js";

/** What `rule` says with the files and the list of trusted folders of the machine of `env`. */
function withTrust<T>(env: PersonEnv, agentDir: string, context: Context, rule: (host: TrustHost) => T): Promise<T> {
  const home = dirname(dirname(agentDir));
  return readOn(env, home, context, (machine) => {
    const files: HostFiles = {
      read: (path) => machine.read(path) ?? null,
      list: () => [],
      exists: (path) => machine.real(path) !== undefined,
      isDirectory: (path) => machine.isDirectory(path),
      real: (path) => machine.real(path) ?? path,
    };
    const trust = {
      override: () => undefined,
      decision: (dir: string) => new ProjectTrustStore(agentDir).get(dir),
      needsDecision: (dir: string) => hasTrustRequiringProjectResources(dir),
      trustedByDefault: () => JSON.parse(machine.read(agentDir + "/settings.json") ?? "{}")?.defaultProjectTrust === "always",
      howToTrust: `/trust in a pi CLI session there, by the person whose home is ${home}. Pi Roam can't do that from a chat yet.`,
    };
    return onMachine({ env: env as unknown as Machine, home, context, files: machine }, () => rule({ files, trust }));
  });
}

/** The absolute folder `cwd` names, or the refusal, thrown. `agentDir` is the person's (`<home>/.pi/agent`). */
export const spawnFolder = (env: PersonEnv, agentDir: string, cwd: unknown, call: SpawnCwdContext, context: Context): Promise<string | undefined> =>
  withTrust(env, agentDir, context, (host) => normalizeSpawnCwd(host, cwd, call));

/** Why an agent may not go on in `folder`, by the list as it is now; undefined: it may. Thrown when it is gone. */
export const folderRefusal = (env: PersonEnv, agentDir: string, folder: string, context: Context): Promise<string | undefined> =>
  withTrust(env, agentDir, context, (host) => {
    assertSpawnCwdExists(folder, host.files);
    return targetTrustRefusal(host, folder);
  });
