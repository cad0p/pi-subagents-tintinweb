/** Builds dist/durable/engine.js before the suite: the engine's tests import the bundle a host would load. */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function setup(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  execFileSync(process.execPath, ["scripts/build-durable.mjs"], { cwd: root });
}
