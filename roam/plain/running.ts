// The version of the Pi Roam that runs: said by its server, read by the row in Settings.
import { obj, Server, str } from "@earendil-works/pi-roam/v1";
import { subagentsPlugin } from "./plugin.ts";

export const RunningPiRoam = subagentsPlugin.remote("running-pi-roam", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { version: str() },
});
