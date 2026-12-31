// WHERE A SETTING IS SAVED, as the end of the sentence that says what it is for: a folder's whole path, the person's home as "~", in
// the look of a setting's key. The last name alone would leave open which of two folders is meant, and a phone has no hover.
// The pages of other plugins draw it by its name, `plugin("pc.subagents").component("folder-path")`.
import { fromHome, lastName, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { componentOf, plugin, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { Fragment, useEffect, useState } from "react";
import { AgentFiles } from "./contract.ts";
import styles from "./profile-editor.module.css";
import type { Projects } from "./settings-tabs.tsx";

export type FolderPathProps = { readonly workspace: WorkspaceId; readonly machine: MachineId; readonly folder: string };
export const FolderPath = plugin("pc.subagents").component<FolderPathProps>("folder-path");

const NOTHING = [] as const;
const SOON_MS = 2_000;

/** The person's home on that machine: undefined while it is asked for, "" where it can't be had. On a piercloud Pi Roam's own
 *  `Files` names the agents' home, which no project of the person's is in. */
function useHome(workspace: WorkspaceId, machine: MachineId): string | undefined {
	const hold = useHeld(AgentFiles, { workspace, machine, folder: "" }, NOTHING);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(held);
	const [home, setHome] = useState<string>();
	useEffect(() => {
		if (held === undefined) return;
		let here = true;
		void overlap((ctx) => held.plain.home({}, ctx)).then((answer) => {
			if (here) setHome(answer.kind === "done" ? answer.value.home : "");
		});
		return () => {
			here = false;
		};
	}, [held, overlap]);
	// A computer that doesn't answer keeps nobody from the path.
	useEffect(() => {
		const timer = setTimeout(() => setHome((now) => now ?? ""), SOON_MS);
		return () => clearTimeout(timer);
	}, []);
	return hold.kind === "failed" || hold.kind === "unavailable" ? "" : home;
}

function FolderPathView({ workspace, machine, folder }: FolderPathProps) {
	const home = useHome(workspace, machine);
	// Its line is there from the start, so nothing under it moves.
	if (home === undefined) return <>{"\u00a0"}</>;
	return (
		<code className={styles.key} data-folder-path={folder}>
			{(fromHome(folder, home) ?? folder).split(/(?<=[\\/])/u).map((part, at) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the parts of one path, in their order. It wraps between them.
				<Fragment key={at}>
					{part}
					<wbr />
				</Fragment>
			))}
		</code>
	);
}
export const folderPath = componentOf(FolderPath, FolderPathView);

/** The one project of a page with `SettingsTabs`; none for a chat that works in no project. */
export const projectOf = ({ workspace, machine, folder }: FolderPathProps): Projects | undefined =>
	folder === "" ? undefined : { list: [{ value: folder, label: lastName(folder) || folder }], value: folder, path: <FolderPath folder={folder} machine={machine} workspace={workspace} /> };
