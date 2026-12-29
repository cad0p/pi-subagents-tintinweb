// The one row of this plugin in Pi Roam's Settings (This Pi, owners): Pi Roam has subagents of its own, and an agent
// gets either those or these. The row says which, and its switch is Pi Roam's own, turned the other way round.
import { type FacetSelf, idOf, PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { ErrorLine, PiSettings, plugin, SwitchRow, useAction, useHeld, useThing, useThings, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { fits } from "./fits.ts";
import { MADE_FOR } from "./made-for.ts";
import { RunningPiRoam } from "./running.ts";

const VERSION = ["version"] as const;
const ENABLED = ["enabled"] as const;
const INFO = ["info"] as const;

function words(theirs: boolean | undefined, version: string | undefined): string {
  if (version !== undefined && !fits(version))
    return `Off: they are made for Pi Roam ${MADE_FOR}, and this is ${version}. Update the plugin, or use Pi Roam's own subagents until then.`;
  if (theirs === true) return "Off, because Pi Roam's own subagents are on: an agent never gets both. Turn this on to use these instead.";
  if (theirs === undefined) return "Off: they are used while Pi Roam's own Subagents setting is off, and that setting isn't here.";
  return "On, so Pi Roam's own subagents are off: an agent never gets both. Turn this off to use Pi Roam's. A workspace that has its own Subagents setting keeps it.";
}

function OwnSwitch() {
  const running = useHeld(RunningPiRoam, {}, VERSION);
  const version = running.kind === "ready" ? running.held.data.version : undefined;
  const things = useThings(PI_WORKSPACE, { kind: SubagentToolsKind });
  const row = things.kind === "ready" ? things.rows[0] : undefined;
  const pi = useWorkspace(PI_WORKSPACE, INFO);
  const workspace = pi.kind === "ready" ? pi.held.data.info?.workspace : undefined;
  const hold = useThing(SubagentToolsKind, workspace ?? PI_WORKSPACE, workspace === undefined || row === undefined ? undefined : idOf(SubagentToolsKind, row), ENABLED);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const action = useAction(held);
  // Nothing to say before both are known, except where Pi Roam's own subagents aren't there at all.
  const none = things.kind === "ready" && row === undefined;
  if (version === undefined || (held === undefined && !none)) return null;
  const theirs = held?.data.enabled;
  const right = fits(version);
  const edit = held?.can.edit;
  return (
    <>
      <SwitchRow
        checked={right && theirs === false}
        data={{ "data-pc-subagents-switch": "" }}
        description={words(theirs, version)}
        disabled={action.pending}
        label="Subagents, as in the pi CLI"
        // Where they can't run, the switch only gives Pi Roam's own back.
        onChange={
          edit === undefined || (!right && theirs === true)
            ? undefined
            : (on) =>
                action.run(async (ctx) => {
                  const own = right ? !on : true;
                  // Their second switch goes along: on alone, it leaves agents a set of tools about subagents that can't start any.
                  await edit.switchTool({ tool: "manage", on: own }, ctx);
                  await edit.set({ enabled: own }, ctx);
                })
        }
      />
      {action.error === undefined ? null : (
        <li>
          <ErrorLine text={action.error} />
        </li>
      )}
    </>
  );
}

export function ownSettings(self: FacetSelf): void {
  self.contribute(PiSettings, [{ slot: "this-pi", part: plugin("pc.subagents").id("own-switch"), order: 20, component: OwnSwitch }]);
}
