/**
 * project-trust.ts — the shared folder-trust rule (`shared/project-trust.ts`) on pi's trust store.
 */

import { piHost } from "./pi-host.js";
import { targetTrustRefusal as sharedTargetTrustRefusal } from "./shared/project-trust.js";

/** The refusal for a `cwd` pi would not trust, or undefined when it would. */
export function targetTrustRefusal(target: string): string | undefined {
  return sharedTargetTrustRefusal(piHost, target);
}
