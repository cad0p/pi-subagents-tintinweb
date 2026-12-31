// "Ask an agent" at the end of a page's row of tabs: a chat that says what the page is and helps to change it. On Global it works
// in the person's ~/.pi, on Project in the project's folder. What the agent has to know is the skill SKILL (pi-config's
// agent/skills), which comes with a piercloud and which a person can replace by one of their own. The button itself is the
// piercloud's own (pc-tenant's pc-notify, alerts/ask.tsx), the one of its Alerts: a Pi Roam without it has none here.
import { PI_WORKSPACE, uuidv7, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { plugin, useAction, useMessages, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { safeTruncate, toSingleLine } from "./page-rules.js";
import type { FilesHere } from "./profile-editor.tsx";
import type { Place } from "./settings-tabs.tsx";
import { settingsTabs } from "./settings-tabs-words.ts";

const SKILL = "explain-settings";

type AskProps = {
	readonly place: WorkspaceId;
	readonly about: string;
	readonly name: string;
	readonly label: string;
	readonly question: () => string;
	readonly words: { readonly starting: string; readonly open: string; readonly noModel: string; readonly failed: string };
	readonly before: () => Promise<{ readonly at?: { readonly machine: MachineId; readonly folder: string }; readonly skill?: string; readonly more?: string }>;
	readonly mine: boolean;
	readonly small: boolean;
};
const Ask = plugin("pc.notify").component<AskProps>("ask");
const INFO = ["info"] as const;

const MOST = 80;
/** A name out of a file or a folder, for a message that is sent as the person's own words: whoever made that file or folder chose
 *  it, so it is one short line that can't end its quotes. */
export function nameOnly(name: string): string {
	const line = toSingleLine(name).replace(/\s+/gu, " ").replace(/["“”„‟«»「」『』]/gu, "'");
	return line.length > MOST ? `${safeTruncate(line, MOST)}…` : line;
}

/** What the page is of: a profile by its name, "" a new one; "default" with what it is set to; the settings of all agents. */
export type AskedPage = { readonly kind: "profile"; readonly name: string } | { readonly kind: "default"; readonly now: string } | { readonly kind: "settings" };

export function AskPage({ files, place, page }: { readonly files: FilesHere; readonly place: Place; readonly page: AskedPage }) {
	const { t } = useMessages(settingsTabs);
	const { overlap } = useAction(files.owned);
	// One chat for each time the page is opened.
	const [about] = useState(uuidv7);
	const { folder, machine, workspace } = files;
	const held = useWorkspace(workspace, INFO);
	const info = held.kind === "ready" ? held.held.data.info : undefined;
	// By its own id: the models of a place are not read by PI_WORKSPACE.
	const top = useWorkspace(PI_WORKSPACE, INFO);
	const pi = top.kind === "ready" ? top.held.data.info.workspace : undefined;
	if (info === undefined || pi === undefined) return null;
	// A chat stands in its project, and the new one beside it.
	const project = info.present && info.kind === SessionWorkspace.name ? (info.parent ?? pi) : workspace;
	const global = place === "global";
	const what = page.kind === "settings" ? t("pageSettings") : page.kind === "default" ? t("pageProfile", "default") : page.name === "" ? t("pageNew") : t("pageProfile", nameOnly(page.name));
	const where = global ? t("inAll") : t("inProject", nameOnly(folder.split("/").findLast((each) => each !== "") ?? folder));
	return (
		<Ask
			about={`${about} ${place}`}
			before={async () => {
				const answer = await overlap((ctx) => files.own(SKILL, ctx));
				const own = answer.kind === "done" ? answer.value : { folder: "", skill: false };
				const works = global ? own.folder : folder;
				// Without the skill (an older configuration, or the person took it away) the message says itself what is wanted.
				return { ...(works === "" ? {} : { at: { machine, folder: works } }), ...(own.skill ? { skill: SKILL } : { more: t("bare") }) };
			}}
			key={place}
			label={t("ask")}
			mine
			name={t("chatName", what)}
			place={global ? pi : project}
			question={() => [t("question", what, where), ...(page.kind === "default" && page.now !== "" ? [page.now] : [])].join("\n\n")}
			small
			words={{ starting: t("askStarting"), open: t("askOpen"), noModel: t("askNoModel"), failed: t("askFailed") }}
		/>
	);
}
