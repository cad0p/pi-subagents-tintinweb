// ONE PLACE AT A TIME FOR A SETTING PI KEEPS TWICE: the person's own file ("Global") and the project's ("Project"), as two
// tabs in Pi Roam's look. A page that shows such settings puts its rows in `SettingsTabs`, each row in a `Setting`.
//
// THIS PART HOLDS NO DATA. It is given the two values as they stand in the two files and gives back a press; the page reads
// and writes them (pi-settings.ts is the one writer). As in the pi CLI, the project's value counts where both have one.
import { Button, Tabs } from "@earendil-works/elanor-react";
import { PickRow, RowList, RowNote, useMessages } from "@earendil-works/pi-roam/v1/web";
import { createContext, type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import looks from "./profile-editor.module.css";
import { settingsTabs } from "./settings-tabs-words.ts";
import styles from "./settings-tabs.module.css";

export type Place = "global" | "project";
export type Projects = {
	/** The projects to choose from: a chat's one, or all of them on a page of its own. None: no Project tab. */
	readonly list: readonly { readonly value: string; readonly label: string }[];
	readonly value: string;
	/** Where that project is, said in place of its name: two can have the same one. */
	readonly path?: ReactNode;
	readonly onPick?: (value: string) => void;
};

const At = createContext<{ readonly place: Place; readonly both: boolean; readonly go: (place: Place) => void }>({ place: "global", both: false, go: () => undefined });

const ELSEWHERE = { "data-setting-elsewhere": "" };

/** The person's own pi folder, as every page names it. */
const GLOBAL = "~/.pi/agent";

/** The tabs, and under them the rows of the one that is open: `children` is called with it. Above them `about`, what they are for, and
 *  the folder they are saved in. `aside` stands at the end of the tabs' row. */
export function SettingsTabs({ projects, first = "global", about, aside, children }: { readonly projects?: Projects | undefined; readonly first?: Place; readonly about?: ((place: Place) => string | undefined) | undefined; readonly aside?: ((place: Place) => ReactNode) | undefined; readonly children: (place: Place) => ReactNode }) {
	const { t } = useMessages(settingsTabs);
	const [picked, go] = useState<Place>(first);
	const both = projects !== undefined && projects.list.length > 0;
	const place = both ? picked : "global";
	const rows = (
		<At.Provider value={{ place, both, go }}>
			<RowNote data={{ "data-settings-place": place }}>
				{about?.(place)} {place === "global" ? <code className={looks.key}>{GLOBAL}</code> : projects?.path}
			</RowNote>
			{children(place)}
		</At.Provider>
	);
	const end = aside === undefined ? null : <div className={styles.aside}>{aside(place)}</div>;
	if (!both)
		return end === null ? (
			rows
		) : (
			<>
				<div className={styles.head}>{end}</div>
				{rows}
			</>
		);
	return (
		<Tabs.Root value={place} onValueChange={(next) => go(next === "project" ? "project" : "global")}>
			<div className={styles.head}>
				<Tabs.List aria-label={t("tabs")} className={styles.tabs}>
					{(["global", "project"] as const).map((each) => (
						<Tabs.Tab data-settings-tab={each} key={each} value={each}>
							{t(each)}
						</Tabs.Tab>
					))}
					<Tabs.Indicator />
				</Tabs.List>
				{end}
			</div>
			<Tabs.Panel className={styles.panel} value={place}>
				{place === "global" ? null : projects.list.length > 1 && projects.onPick !== undefined ? (
					<RowList>
						<PickRow data={{ "data-settings-project": projects.value }} label={t("project")} options={projects.list} onPick={projects.onPick} presentation="dropdown" value={projects.value} />
					</RowList>
				) : projects.path !== undefined ? null : (
					<RowNote data={{ "data-settings-project": projects.value }}>{projects.list.find((each) => each.value === projects.value)?.label ?? projects.value}</RowNote>
				)}
				{rows}
			</Tabs.Panel>
		</Tabs.Root>
	);
}

/** The nearest field in the rows above. */
function fieldBefore(row: Element | null): HTMLElement | undefined {
	for (let each = row?.previousElementSibling; each; each = each.previousElementSibling) {
		const field = each.querySelector<HTMLElement>("input, textarea, button");
		if (field !== null) return field;
	}
	return undefined;
}

/**
 * One setting's row in the open tab. `set` says in which of the two files it stands. `children` draws the row with what it
 * is given: `data` for the row, which greys a value which is not this tab's own, and the words for where it is
 * from. Under it: "Also set in …", which opens the
 * other tab, Reset, which takes the value out of this tab's file only, and `note`, what the other value means for this one.
 */
export function Setting({ set, note, onReset, pending = false, children }: { readonly set: Readonly<Record<Place, boolean>>; readonly note?: string | undefined; readonly onReset?: ((place: Place) => void) | undefined; readonly pending?: boolean; readonly children: (row: { readonly data: Readonly<Record<string, string>>; readonly from: string | undefined }) => ReactNode }) {
	const { t } = useMessages(settingsTabs);
	const { place, both, go } = useContext(At);
	const other: Place = place === "global" ? "project" : "global";
	const own = set[place];
	// On Global a project's value is said even where Global has none: it is the one that counts in that project.
	const link = both && set[other] && (own || place === "global");
	const reset = own && onReset !== undefined;
	// Reset goes away with the value it took out, so the focus goes to the field it was for, unless the person is elsewhere by then.
	const field = useRef<HTMLElement | undefined>(undefined);
	useLayoutEffect(() => {
		if (own) return;
		if (document.activeElement?.contains(field.current ?? null)) field.current?.focus();
		field.current = undefined;
	}, [own]);
	return (
		<>
			{children({ data: own ? {} : ELSEWHERE, from: !own && place === "project" && set.global ? t("fromGlobal") : undefined })}
			{link || reset ? (
				<li className={styles.foot}>
					{link ? (
						<Button data-setting-also={other} density="compact" hierarchy="tertiary" onClick={() => go(other)}>
							{t(other === "global" ? "alsoGlobal" : own ? "alsoProject" : "onlyProject")}
						</Button>
					) : null}
					{reset ? (
						<Button data-setting-reset={place} density="compact" hierarchy="tertiary" pending={pending} onClick={({ currentTarget }) => {
							field.current = fieldBefore(currentTarget.closest("li"));
							onReset(place);
						}}>
							{t("reset")}
						</Button>
					) : null}
					{link && note !== undefined ? <p className={styles.note}>{note}</p> : null}
				</li>
			) : null}
		</>
	);
}
