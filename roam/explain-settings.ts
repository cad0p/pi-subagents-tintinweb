// What the button "Ask an agent" (ask-page.tsx) sends along: the person sees a chip, the agent reads explain-settings.md
// (worker.ts). A mention of this plugin's own and no skill: a skill is found in folders only, and its description would be in
// the prompt of every chat, the pi CLI's too. It names nothing, so whoever sends it can't choose what the agent reads.
import { obj } from "@earendil-works/pi-roam/v1";
import { defineMentionType } from "@earendil-works/pi-roam/v1/mentions";
import { subagentsPlugin } from "./plugin.ts";

export const ExplainSettings = defineMentionType(subagentsPlugin.id("explain-settings"), obj({}));
/** The chip's word, and the file's name. */
export const EXPLAIN = "explain-settings";
