// The server half, in the npm package only: it tells the owners' Settings which Pi Roam runs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner, PI_ROAM_CODE } from "@earendil-works/pi-roam/v1/server";
import { RunningPiRoam } from "./running.ts";

export default defineFacet((host) => {
  const { version } = JSON.parse(readFileSync(join(PI_ROAM_CODE.root, "package.json"), "utf8")) as { version: string };
  // A state member follows a writable, it can't be one.
  host.serve(RunningPiRoam, (_params, _principal, _admitted, self) => ({ version: self.derive([self.writable(version)], ([now]) => now) }), { admit: admitOwner });
});
