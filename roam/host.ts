// How this plugin's worker half fits the Pi Roam it runs in. This file is a piercloud's: Pi Roam's own subagents are off
// there in pi.json, the image holds the one Pi Roam it was built for, and the approvals plugin asks about agent files.
// The npm package has roam/plain/host.ts in its place (scripts/pack-pc.mjs --folder).
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import type { Extension } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import type { OwnFiles } from "./own-files.ts";

/** Whether the engine runs on this Pi Roam at all. */
export const runsHere = (): boolean => true;

/** Gives every conversation of the session the engine and the tools beside it. */
export function offer(self: FacetSelf, engine: Extension, beside: readonly Extension[]): void {
  self.contribute(HarnessPlugins, [engine, ...beside]);
}

/** Who says whether an agent file that changes the session's rules may run; undefined: the approvals plugin. */
export const ownFiles: (() => OwnFiles) | undefined = undefined;
