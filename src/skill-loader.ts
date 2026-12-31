/** skill-loader.ts — preloaded skills (`shared/skill-loader.ts`) from this process's own files. */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ownFiles } from "./own-files.js";
import { type PreloadedSkill, preloadSkills as preloadFrom } from "./shared/skill-loader.js";

export type { PreloadedSkill };

/** `withheld`: the person doesn't trust `cwd`, so its own skills are left out. */
export const preloadSkills = (skillNames: string[], cwd: string, withheld = false): PreloadedSkill[] => preloadFrom(ownFiles, getAgentDir(), skillNames, cwd, withheld);
