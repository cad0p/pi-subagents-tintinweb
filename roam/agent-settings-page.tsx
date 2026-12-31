// /agents → Settings of the pi CLI, in Pi Roam's own sheet: one tab for each of the two files, and each row saved by itself,
// at once. The server reads and writes them (AgentFiles in contract.ts).
import { Button } from "@earendil-works/elanor-react";
import { ErrorLine, InputRow, PickRow, RowList, RowNote, RowSheet, SettingsIcon, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { AskPage } from "./ask-page.tsx";
import { settingWords } from "./agent-settings-words.ts";
import type { AgentSettings } from "./contract.ts";
import type { FilesHere } from "./profile-editor.tsx";
import styles from "./profile-editor.module.css";
import { type Place, Setting, SettingsTabs } from "./settings-tabs.tsx";

const NUMBERS = ["maxConcurrent", "maxSubagentDepth", "defaultMaxTurns", "graceTurns", "failurePreviewMaxChars"] as const;
const KEYS = ["maxConcurrent", "maxSubagentDepth", "defaultMaxTurns", "graceTurns", "schedulingEnabled", "worktreeIsolation", "disableDefaultAgents", "fallbackSubagent", "showCost", "failurePreviewMaxChars"] as const;
type Key = (typeof KEYS)[number];
const isNumber = (key: Key) => (NUMBERS as readonly Key[]).includes(key);
/** `NO_FALLBACK` in src/shared/agent-types.ts. */
const NONE = "none";

export function AgentSettingsSheet({ files, onClose }: { readonly files: FilesHere; readonly onClose: () => void }) {
  const { t } = useMessages(settingWords);
  const { overlap, error } = useAction(files.owned);
  const [now, setNow] = useState<AgentSettings>();
  /** This page's own save is what the folder now waits with: its rows are gone, and the focus with them. */
  const [waits, setWaits] = useState(false);
  useEffect(() => {
    if (waits) document.querySelector<HTMLElement>("[data-agent-settings] [data-settings-tab=project]")?.focus();
  }, [waits]);
  const { folder } = files;
  // biome-ignore lint/correctness/useExhaustiveDependencies: read as the sheet opens; each save reads them again.
  useEffect(() => {
    let here = true;
    void overlap((ctx) => files.settings(ctx)).then((answer) => {
      if (here && answer.kind === "done") setNow(answer.value);
    });
    return () => {
      here = false;
    };
  }, []);
  const label = folder.split("/").findLast((each) => each !== "") ?? folder;
  return (
    <RowSheet data={{ "data-agent-settings": "" }} Icon={SettingsIcon} line="" onClose={onClose} title={t("settings")}>
      {() =>
        now === undefined ? (
          error === undefined ? <RowNote>{t("loading")}</RowNote> : <ErrorLine text={error} />
        ) : (
          <SettingsTabs aside={(place) => <AskPage files={files} page={{ kind: "settings" }} place={place} />} projects={folder === "" ? undefined : { list: [{ value: folder, label }], value: folder }}>
            {(place) => (place === "project" && now.held !== undefined ? <RowNote>{t(now.held === "no" ? "notHere" : waits ? "waits" : "asks")}</RowNote> : <Rows files={files} key={place} now={now} onWaits={() => setWaits(true)} place={place} setNow={setNow} />)}
          </SettingsTabs>
        )
      }
    </RowSheet>
  );
}

type RowsProps = { readonly place: Place; readonly now: AgentSettings; readonly setNow: (now: AgentSettings) => void; readonly files: FilesHere; readonly onWaits: () => void };

function Rows({ place, now, setNow, files, onWaits }: RowsProps) {
  const { t } = useMessages(settingWords);
  const { run, pending, error } = useAction(files.owned);
  /** What is typed in a number's field and not saved. */
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({});
  const [told, setTold] = useState<{ readonly key: Key; readonly refusal?: string; readonly note?: string }>();
  const forget = (key: Key) => setTyped(({ [key]: _gone, ...rest }) => rest);

  const save = async (key: Key, was: string | undefined, value: string | undefined) => {
    if (pending) return;
    setTold(undefined);
    const outcome = await run(async (ctx) => {
      const answer = await files.set({ place, key, ...(was === undefined ? {} : { was }), ...(value === undefined ? {} : { value }) }, ctx);
      return { ...answer, now: await files.settings(ctx) };
    });
    if (outcome.kind !== "done") return;
    const { refusal, changed, waits, now: next } = outcome.value;
    setNow(next);
    if (refusal !== undefined) return setTold({ key, refusal });
    if (changed) return setTold({ key, refusal: t("othersChanged") });
    forget(key);
    if (waits) {
      setTold({ key, note: t("waits") });
      onWaits();
    }
  };

  const wordsOf = (key: Key, value: string) =>
    key === "fallbackSubagent" ? (value === NONE ? t("refuse") : value) : key === "defaultMaxTurns" && value === "0" ? t("noLimit") : value === "true" ? t("on") : value === "false" ? t("off") : value;

  const row = (key: Key) => {
    const said = now.rows.find((each) => each.key === key);
    if (said === undefined) return null;
    const own = said[place];
    const elsewhere = wordsOf(key, (place === "project" ? said.global : undefined) ?? said.otherwise);
    // A project's own profile is no use to the other projects.
    const profiles = now.profiles.filter(({ from }) => place === "project" || from === "personal" || from === "built-in").map(({ name }) => name);
    const gone = key === "fallbackSubagent" && now.gone.includes(place);
    const draft = typed[key];
    const dirty = draft !== undefined && draft.trim() !== (own ?? "");
    const { least, most } = said.range ?? { least: 0, most: 0 };
    const wrong = dirty && draft.trim() !== "" && !(/^\d+$/.test(draft.trim()) && Number(draft) >= least && Number(draft) <= most);
    const commit = () => {
      if (dirty && !wrong) void save(key, own, draft.trim() === "" ? undefined : draft.trim());
    };
    const about = (from: string | undefined) => (
      <>
        {t(`${key}Is`)} <code className={styles.key}>{key}</code>
        {from === undefined ? null : ` · ${from}`}
      </>
    );
    return (
      <Setting
        key={key}
        onReset={() => {
          forget(key);
          void save(key, own, undefined);
        }}
        pending={pending}
        set={{ global: said.global !== undefined, project: said.project !== undefined }}
      >
        {({ data, from }) => {
          const look = { ...data, "data-agent-setting": key, ...(own === undefined ? {} : { "data-profile-set": "" }) };
          return (
            <>
              {isNumber(key) ? (
                <InputRow
                  data={look}
                  description={about(from)}
                  end={
                    dirty ? (
                      <Button data-agent-setting-save={key} disabled={wrong} onClick={commit} pending={pending}>
                        {t("save")}
                      </Button>
                    ) : undefined
                  }
                  label={t(key)}
                  onChange={(next) => {
                    setTold(undefined);
                    setTyped({ ...typed, [key]: next });
                  }}
                  onSubmit={commit}
                  placeholder={elsewhere}
                  value={draft ?? own ?? ""}
                />
              ) : (
                <PickRow
                  data={look}
                  description={about(from)}
                  label={t(key)}
                  onPick={(value) => {
                    // The grey entry stands for what holds without a value here.
                    if (value !== "") void save(key, own, value);
                  }}
                  options={[
                    ...(own === undefined ? [{ value: "", label: elsewhere }] : []),
                    ...(key === "fallbackSubagent" ? [...new Set([...(own === undefined ? [] : [own]), ...profiles, NONE])] : ["true", "false"]).map((value) => ({ value, label: wordsOf(key, value) })),
                  ]}
                  pending={pending}
                  presentation="dropdown"
                  value={own ?? ""}
                />
              )}
              {wrong || gone || told?.key === key ? (
                <li>
                  {gone ? <RowNote>{t("gone")}</RowNote> : null}
                  {told?.key === key && told.note !== undefined ? <RowNote>{told.note}</RowNote> : null}
                  <ErrorLine text={wrong ? t("needsNumber", least, most) : told?.key === key ? told.refusal : undefined} />
                </li>
              ) : null}
            </>
          );
        }}
      </Setting>
    );
  };
  return (
    <div className={styles.form}>
      <RowList>{KEYS.map(row)}</RowList>
      <ErrorLine text={error} />
    </div>
  );
}
