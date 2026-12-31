// The person whose agent types a chat is offered, for the worker (a chat's) and the server (a chat not made yet): their
// pi settings, their agent files as the shared rules take them, and whose home these are read in.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { reportWarning } from "@earendil-works/pi-roam/v1";
import { accountName, durableHost, type HostModels, type ModelSettings, PI_TOOL_NAMES, type PersonEnv, type PersonFiles, providerName, readProviderNaming, settingsUnreadText } from "./profile-rules.js";

/** The built-in tools a helper may inherit, as pi names them on this host. */
const BUILTIN_TOOL_NAMES = ["read", "write", "edit", "bash", ...PI_TOOL_NAMES, "codemode"];
/** This device's environments, by the id Pi Roam gives them. */
export const THIS_DEVICE = "node:local";

/** The person's pi settings: they say what a helper starts on when its file doesn't. A slice keeps a copy for Pi Roam
 * in ~/.config/pi; on a person's own computer they are pi's own file. `unread`: one is there and can't be read. */
function personSettings(): { settings: ModelSettings; unread?: true } {
  const own = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  let unread = false;
  for (const dir of [join(homedir(), ".config", "pi"), own]) {
    try {
      return { settings: JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) ?? {} };
    } catch (error) {
      // None kept here is no fault: a person may have none.
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) unread = true;
    }
  }
  return { settings: {}, ...(unread ? { unread: true as const } : {}) };
}

/** An agent file names a provider as the person does (`opencode-go`), and Pi Roam by an id it derives. `dir`: a worker's. */
export const hostModels = (dir: () => string): HostModels => ({
  providerOf: (name) => readProviderNaming(dir(), [name]).idOf(name),
  nameOf: (id) => providerName(dir(), id),
  accountOf: (id) => accountName(dir(), id),
  settings: () => personSettings().settings,
  get note() {
    return personSettings().unread === true ? settingsUnreadText("person") : undefined;
  },
});

/** Whether this agent file is the piercloud's own, unchanged. A piercloud names the folder it keeps them in; elsewhere none is. */
function shipped(name: string, text: string): boolean {
  const dir = process.env.PC_SHIPPED_AGENTS;
  if (!dir) return false;
  try {
    return readFileSync(join(dir, name), "utf8") === text;
  } catch {
    return false;
  }
}

const warned = new Set<string>();

/** The files are read again for every question, and the server's log needs each problem once. */
const warn = (message: string) => {
  if (warned.has(message)) return;
  warned.add(message);
  reportWarning(message);
};

/** The person's own agent files, on the machine their Pi runs on. */
export const filesHere = () => durableHost({ agentDir: (process.env.HOME ?? "") + "/.pi/agent", builtinToolNames: BUILTIN_TOOL_NAMES, warn });

/** The same, as they were read on another machine. */
export const filesThere = ({ agentDir, files }: PersonFiles) => durableHost({ agentDir, builtinToolNames: BUILTIN_TOOL_NAMES, files, shipped, warn });

export const machineIdOf = (env: PersonEnv): string => (env as unknown as { id: string }).id;

/** A slice: the agents work as a user who isn't the person, and a plugin asks the person about folders. */
export const onASlice = (): boolean => process.env.PC_PERSON_HOME !== undefined && process.env.PC_PERSON_HOME !== process.env.HOME;

/** The person's home where the agents work on this device as a user who isn't the person; undefined anywhere else. */
export function personHomeOnSlice(env: PersonEnv): string | undefined {
  const theirs = process.env.PC_PERSON_HOME;
  return machineIdOf(env) === THIS_DEVICE && theirs !== process.env.HOME ? theirs : undefined;
}
