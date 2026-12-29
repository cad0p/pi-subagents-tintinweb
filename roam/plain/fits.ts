// Which Pi Roam this package's engine was built from. It holds parts of that version's own engine, so it runs there only.
// scripts/pack-pc.mjs writes made-for.ts from the Pi Roam it was built with ("1.12").
import { MADE_FOR } from "./made-for.ts";

/** Whether Pi Roam `version` is a patch of the one the engine was built from. */
export const fits = (version: string): boolean => version === MADE_FOR || version.startsWith(MADE_FOR + ".");
