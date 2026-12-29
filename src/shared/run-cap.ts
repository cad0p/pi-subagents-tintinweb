/**
 * run-cap.ts — how often an agent reports to its owner, as a host without `@cad0p/pi-background-work` reads it: the same
 * file, key and order as that package's `readBackgroundWorkPolicy`, through the host's view of the person's files.
 */
import { join } from "node:path";
import type { Host } from "./host.js";

export const POLICY_FILE = "background-work.json";
const DEFAULT_MINUTES = 30;

/** `maxBackgroundWait` in minutes: the project's, then the person's, then 30. A value that is no time at all is passed over. */
export function maxBackgroundWait(host: Host, cwd: string): number {
  for (const path of [join(cwd, ".pi", POLICY_FILE), join(host.agentDir(), POLICY_FILE)]) {
    const text = host.files.read(path);
    if (text === null) continue;
    try {
      const value = (JSON.parse(text) as { maxBackgroundWait?: unknown } | null)?.maxBackgroundWait;
      if (value === undefined) continue;
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
      host.warn(`Ignoring maxBackgroundWait in ${path}: must be a finite number greater than 0.`);
    } catch (error) {
      host.warn(`Ignoring ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return DEFAULT_MINUTES;
}
