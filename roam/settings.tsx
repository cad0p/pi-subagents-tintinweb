// What this plugin puts into Pi Roam's Settings: nothing on a piercloud, whose pi.json has the switch.
// The npm package has roam/plain/settings.tsx in its place (scripts/pack-pc.mjs --folder).
import type { FacetSelf } from "@earendil-works/pi-roam/v1";

export function ownSettings(_self: FacetSelf): void {}
