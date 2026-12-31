// The server's half of /agents → Settings: what `subagents.json` says, Global and a project's, and one value of it changed.
// Unlike an agent file, a project's settings don't replace the global ones: each value counts by itself.
import { AGENT_FILE, type OwnersFiles, projectWord, type Reached, type Saved, typesIn } from "./profile-files.ts";
import type { AgentSettings } from "./contract.ts";
import { filesThere, onASlice, personHomeOnSlice } from "./person.ts";
import { agentPlace, DEFAULT_SETTINGS, FORK_TYPE, IMPLICIT_FALLBACK, implicitFallbackProblem, isFallbackResolvableIn, NO_FALLBACK, NUMBER_RANGES, type PersonEnv, SETTING_KEYS, type SettingKey, settingPatch, settingsFiles, settingText, toSingleLine } from "./profile-rules.js";
import { type FileEnv, putFile } from "./project-file.ts";

const NOTHING = "Nothing was changed.";

async function read(there: Reached | undefined, folder: string, context: unknown) {
  const types = await typesIn(there, folder, context);
  if ("refusal" in types) throw new Error(types.refusal);
  return { ...types, both: settingsFiles(filesThere(types.files), types.files.cwd) };
}

function rangeOf(key: SettingKey) {
  if (!(key in NUMBER_RANGES)) return {};
  const [least, most] = NUMBER_RANGES[key as keyof typeof NUMBER_RANGES];
  return { range: { least, most } };
}

const said = (value: unknown) => (value === undefined ? undefined : String(value));

export async function settingsOf(there: Reached | undefined, folder: string, context: unknown): Promise<AgentSettings> {
  const { both, registry, files, word } = await read(there, folder, context);
  const gone = (place: "global" | "project") => {
    const named = both[place].says.fallbackSubagent ?? both.global.says.fallbackSubagent;
    // Nothing said is general-purpose, which can be turned off.
    if (named === undefined) return implicitFallbackProblem(registry) !== undefined;
    return named.toLowerCase() !== NO_FALLBACK && !isFallbackResolvableIn(registry, named);
  };
  return {
    rows: SETTING_KEYS.map((key) => {
      const [global, project] = [said(both.global.says[key]), folder === "" ? undefined : said(both.project.says[key])];
      return {
        key,
        ...(global === undefined ? {} : { global }),
        ...(project === undefined ? {} : { project }),
        ...rangeOf(key),
        otherwise: key === "fallbackSubagent" ? IMPLICIT_FALLBACK : String(DEFAULT_SETTINGS[key]),
      };
    }),
    profiles: [...registry].filter(([name, { enabled }]) => enabled !== false && name !== FORK_TYPE && toSingleLine(name) === name).map(([name, config]) => ({ name, from: agentPlace(config) })),
    gone: (["global", "project"] as const).filter((place) => (place === "global" || folder !== "") && gone(place)),
    ...(files.withheld === undefined ? {} : { held: word === "unknown" ? "asks" : "no" }),
  };
}

export type SetAsked = { readonly place: "global" | "project"; readonly key: string; readonly was?: string; readonly value?: string };

/** One value, over the file as it is now. The rest of the file stays: the CLI may have saved another setting meanwhile. */
export async function setSetting(there: Reached | undefined, folder: string, { place, key: asked, was, value }: SetAsked, by: string, context: unknown): Promise<Saved> {
  const key = SETTING_KEYS.find((each) => each === asked) as SettingKey | undefined;
  if (key === undefined) return { refusal: `pi has no such setting. ${NOTHING}` };
  const { both, files, word } = await read(there, folder, context);
  if (there === undefined) return { refusal: "This machine can't be reached now." };
  if (place === "project") {
    if (folder === "") return { refusal: "This chat has no folder to keep settings in." };
    if (word === "no" || files.withheld !== undefined) return { refusal: `This folder's own settings don't count here now. ${NOTHING}` };
  }
  const { path, says } = both[place];
  if (said(says[key]) !== was) return { changed: true };
  const now = files.files.read(path);
  // Bytes that aren't UTF-8 were read as this sign, and would be written back as it.
  if (now?.includes("\uFFFD")) return { refusal: `The settings file has characters that can't be read here. Change it in the terminal. ${NOTHING}` };
  const patch = settingPatch(key, value);
  let text: string;
  try {
    text = settingText(filesThere(files), now, patch);
  } catch (error) {
    return { refusal: `${error instanceof Error ? error.message : String(error)} ${NOTHING}` };
  }
  if (place === "global" && personHomeOnSlice(there.env) !== undefined) {
    // The agents' user and this server only read that file, so root's door writes it, as the person.
    const door = (globalThis as Record<symbol, unknown>)[AGENT_FILE] as OwnersFiles | undefined;
    return (await door?.saveSetting?.({ by, key, was: says[key], value: patch[key] })) ?? { refusal: `This piercloud can't change your agent settings now. ${NOTHING}` };
  }
  const inside = place === "global" ? undefined : files.cwd;
  const answer = await putFile(there.env as PersonEnv & FileEnv, path, { text, was: now ?? undefined, inside }, context);
  switch (answer.is) {
    case "changed":
    case "exists":
      return { changed: true };
    case "outside":
      return { refusal: `This folder's settings are kept outside of it, so they can't be changed here. ${NOTHING}` };
    case "failed":
      return { refusal: `The settings couldn't be written: ${answer.why}. ${NOTHING}` };
    case "unsure":
      return { refusal: "I don't know whether that was saved: the answer did not come. Open the settings again before you change them." };
    case "done":
      if (answer.unconfirmed) return { refusal: "It is saved, but the disk hasn't confirmed it. After a power cut the old value could be back." };
      return inside === undefined || !onASlice() || (await projectWord(there, files.cwd, word, context)) === "yes" ? {} : { waits: true };
  }
}
