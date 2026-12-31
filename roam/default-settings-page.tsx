// The page of the profile "default", behind the pencil of its row. It is no agent file: it says what pi's own settings.json has a
// new chat start on, one tab for the person's file and one for the project's, each row saved by itself, at once. /model,
// /thinking and /scoped-models of the pi CLI save the same values. The server reads and writes them (AgentFiles in contract.ts).
import { Button } from "@earendil-works/elanor-react";
import { idOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import { ErrorLine, PickRow, RowList, RowNote, RowSheet, SmartToyIcon, useAction, useMessages, useThing, useThings } from "@earendil-works/pi-roam/v1/web";
import { ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { type CSSProperties, useEffect, useState } from "react";
import { settingWords } from "./agent-settings-words.ts";
import { AskPage, nameOnly } from "./ask-page.tsx";
import type { DefaultsHere } from "./contract.ts";
import { defaultWords } from "./default-settings-words.ts";
import { InstructionsPart } from "./instructions-part.tsx";
import { type ListValue, ModelListPart } from "./model-list.tsx";
import type { DefaultFiles, FilesHere } from "./profile-editor.tsx";
import styles from "./profile-editor.module.css";
import { type Place, Setting, SettingsTabs } from "./settings-tabs.tsx";
import { settingsTabs } from "./settings-tabs-words.ts";
import { LIST } from "./words.ts";

/** pi's own last word where no file names a level. */
const LEVEL = "medium";
/** How long the chats' start may take to follow a save. */
const FOLLOWS_MS = 15_000;
const DEFAULTS = ["defaults"] as const;

type SheetProps = { readonly files: FilesHere & { readonly defaults: DefaultFiles }; readonly workspace: WorkspaceId; readonly rows: readonly ProviderRows[]; readonly onClose: () => void; /** Opens at the additional instructions. */ readonly toInstructions?: boolean | undefined };

export function DefaultSheet({ files, workspace, rows, onClose, toInstructions }: SheetProps) {
  const { t } = useMessages(settingWords);
  const { t: ask } = useMessages(settingsTabs);
  const { overlap, error } = useAction(files.owned);
  const [now, setNow] = useState<DefaultsHere>();
  const { folder, defaults } = files;
  // biome-ignore lint/correctness/useExhaustiveDependencies: read as the sheet opens; each save reads them again.
  useEffect(() => {
    let here = true;
    void overlap((ctx) => defaults.read(ctx)).then((answer) => {
      if (here && answer.kind === "done") setNow(answer.value);
    });
    return () => {
      here = false;
    };
  }, []);
  const label = folder.split("/").findLast((each) => each !== "") ?? folder;
  // Said along with the question: on a piercloud an agent may not open the person's own settings.json. A project's it reads itself:
  // what stands there came with the folder and is never put into the person's mouth.
  const setTo = (place: Place) => {
    if (place === "project") return ask("nowInFile");
    const { model, level, models = [] } = now?.global ?? {};
    const said = [
      ...(model === undefined ? [] : [ask("nowModel", nameOnly(model))]),
      ...(level === undefined ? [] : [ask("nowLevel", nameOnly(level))]),
      ...(models.length === 0 ? [] : [ask("nowModels", [...models.slice(0, 10).map(nameOnly), ...(models.length > 10 ? ["…"] : [])].join(", "))]),
    ];
    return said.length === 0 ? ask("nowNone") : said.join(" ");
  };
  return (
    <RowSheet data={{ "data-default-settings": "" }} Icon={SmartToyIcon} line="" onClose={onClose} title="default">
      {() =>
        now === undefined ? (
          error === undefined ? <RowNote>{t("loading")}</RowNote> : <ErrorLine text={error} />
        ) : (
          <SettingsTabs aside={(place) => <AskPage files={files} page={{ kind: "default", now: setTo(place) }} place={place} />} projects={folder === "" ? undefined : { list: [{ value: folder, label }], value: folder }}>
            {(place) => (
              <>
                {place === "project" && now.held !== undefined ? <RowNote>{now.held}</RowNote> : <Rows files={files} key={place} now={now} place={place} rows={rows} setNow={setNow} workspace={workspace} />}
                {files.instructions === undefined ? null : <InstructionsPart files={{ ...files, instructions: files.instructions }} focus={toInstructions} key={`instructions-${place}`} place={place} workspace={workspace} />}
              </>
            )}
          </SettingsTabs>
        )
      }
    </RowSheet>
  );
}

type RowsProps = Pick<SheetProps, "files" | "workspace" | "rows"> & { readonly place: Place; readonly now: DefaultsHere; readonly setNow: (now: DefaultsHere) => void };
type Key = "model" | "level" | "models";
type Value = { readonly choice?: ModelChoice; readonly level?: ModelChoice["thinking"]; readonly models?: string[] };

function Rows({ place, now, setNow, files, workspace, rows }: RowsProps) {
  const { t } = useMessages(settingWords);
  const { t: say } = useMessages(defaultWords);
  const { run, pending, error } = useAction(files.owned);
  const [told, setTold] = useState<{ readonly key: Key; readonly refusal: string }>();
  /** The list as it is changed here and not saved. */
  const [list, setList] = useState<ListValue>();
  const [savedAt, setSavedAt] = useState(0);
  const { global, project } = now;
  const said = (place === "project" ? project : global) ?? {};
  const set = (key: "model" | "level" | "models") => ({ global: global[key] !== undefined, project: project?.[key] !== undefined });
  const titleOf = ({ provider, model }: ModelChoice) => rows.find((each) => each.provider === provider)?.models.find((each) => each.model === model)?.name ?? model;
  /** With its account where the two models have one name. */
  const startsOn = (model: ModelChoice, than: ModelChoice) => (titleOf(model) === titleOf(than) ? `${titleOf(model)} (${rows.find((each) => each.provider === model.provider)?.name ?? model.provider})` : titleOf(model));
  const nameOf = (here: DefaultsHere["global"]) => (here.choice === undefined ? here.model : titleOf(here.choice));

  const save = async (key: Key, value: Value) => {
    if (pending) return;
    setTold(undefined);
    const outcome = await run(async (ctx) => {
      const was = key === "models" ? { wasModels: [...(said.models ?? [])] } : said[key] === undefined ? {} : { was: said[key] };
      const answer = await files.defaults.set({ place, key, ...was, ...value }, ctx);
      return { ...answer, now: await files.defaults.read(ctx) };
    });
    if (outcome.kind !== "done") return;
    const { refusal, changed, now: next } = outcome.value;
    setNow(next);
    if (refusal !== undefined) return setTold({ key, refusal });
    if (key === "models") setList(undefined);
    if (changed) return setTold({ key, refusal: t("othersChanged") });
    setSavedAt(Date.now());
  };

  /** What a row is for, and its key in settings.json. */
  const about = (key: string, line: string, from?: string) => (
    <>
      {line} <code className={styles.key}>{key}</code>
      {from === undefined ? null : ` · ${from}`}
    </>
  );
  const wrong = (key: Key) => (told?.key === key ? <ErrorLine text={told.refusal} /> : null);
  const level = said.level;
  const otherLevel = (place === "project" ? global.level : undefined) ?? LEVEL;
  const kept: ListValue = { kind: "own", patterns: [...(said.models ?? [])] };
  const shown = list ?? kept;
  const dirty = list !== undefined && JSON.stringify(list.patterns) !== JSON.stringify(kept.patterns);
  const unfinished = list?.rows?.some((row) => ("text" in row ? row.text.trim() === "" : row.model === "" || (!row.all && row.accounts.length === 0))) === true;
  // One its account no longer has starts no chat: another does, and nobody chose that one.
  const starts = global.choice !== undefined && rows.some(({ provider, models }) => provider === global.choice?.provider && models.some(({ model }) => model === global.choice?.model)) ? global.choice : undefined;
  const projects = place === "project" && project?.model !== undefined && now.waits !== true;
  return (
    <>
      <RowNote>{say(place === "global" ? "globalIs" : "projectIs")}</RowNote>
      {place === "project" && now.waits ? <RowNote>{t("asks")}</RowNote> : null}
      <div className={styles.form} data-default-place={place} data-no-model={said.choice === undefined ? "" : undefined} inert={pending} style={{ "--not-set": JSON.stringify(said.model ?? (place === "project" ? nameOf(global) : undefined) ?? say("notSet")) } as CSSProperties}>
        <RowList>
          <Setting onReset={() => void save("model", {})} pending={pending} set={set("model")}>
            {() => <ModelPicker models={rows} onChange={(choice) => void save("model", { choice })} value={said.choice ?? null} variant="rows" />}
          </Setting>
          <Setting onReset={() => void save("level", {})} pending={pending} set={set("level")}>
            {({ data, from }) => (
              <PickRow
                data={{ ...data, "data-default-level": level ?? "", ...(level === undefined ? {} : { "data-profile-set": "" }) }}
                description={about("defaultThinkingLevel", say("levelIs"), from)}
                label={say("level")}
                onPick={(next) => {
                  // The grey entry stands for what holds without a value here.
                  if (next !== "") void save("level", { level: next as ModelChoice["thinking"] });
                }}
                options={[...(level === undefined ? [{ value: "", label: otherLevel }] : []), ...THINKING_LEVELS.map((value) => ({ value: value as string, label: value }))]}
                pending={pending}
                presentation="dropdown"
                value={level ?? ""}
              />
            )}
          </Setting>
        </RowList>
        {said.model !== undefined && said.choice === undefined ? <RowNote>{say("unknownModel", said.model)}</RowNote> : null}
        {wrong("model")}
        {said.ownLevel === undefined ? null : <RowNote data={{ "data-default-own-level": said.ownLevel }}>{say("ownLevel", said.ownLevel)}</RowNote>}
        {wrong("level")}
        {projects || now.unlisted || starts === undefined ? null : <StartsOn choice={starts} savedAt={savedAt} say={(model, than) => say("startsOn", startsOn(model, than))} workspace={workspace} />}
      </div>
      <div className={styles.form} inert={pending}>
        <ModelListPart
          ask={files.models}
          note={about("enabledModels", !said.models?.length && list === undefined && (place === "global" || now.unused === undefined) ? `${say("modelsIs")} ${say(place === "project" && said.models === undefined && global.models?.length ? "globalList" : "noList")}` : say("modelsIs"))}
          onChange={setList}
          owned={files.owned}
          rows={rows}
          setting={{ set: set("models"), onReset: () => void save("models", {}), pending }}
          title={say("models")}
          value={shown}
        />
        {place === "project" && now.unused !== undefined ? <RowNote data={{ "data-default-unused": "" }}>{now.unused}</RowNote> : null}
        {(place === "project" ? now.projectUnlisted : now.unlisted) ? <RowNote data={{ "data-default-unlisted": "" }}>{say(place === "project" && said.models === undefined ? "unlistedThere" : "unlisted")}</RowNote> : null}
        {unfinished ? <RowNote>{LIST.unfinished}</RowNote> : null}
        {wrong("models")}
        {dirty || unfinished ? (
          <div className={styles.buttons}>
            <Button data-default-models-save="" disabled={unfinished} onClick={() => void save("models", { models: [...(list?.patterns ?? [])] })} pending={pending}>
              {t("save")}
            </Button>
          </div>
        ) : null}
      </div>
      <ErrorLine text={error} />
    </>
  );
}

type StartsProps = { readonly workspace: WorkspaceId; readonly choice: ModelChoice; readonly savedAt: number; readonly say: (model: ModelChoice, than: ModelChoice) => string };

/** Pi Roam keeps a model of its own for new chats. It follows a save here, until somebody chose one there. */
function StartsOn({ workspace, choice, savedAt, say }: StartsProps) {
  const listed = useThings(workspace, { kind: SessionDefaultsKind });
  const row = listed.kind === "ready" ? listed.rows.findLast((each) => !each.hidden) : undefined;
  const hold = useThing(SessionDefaultsKind, workspace, row === undefined ? undefined : idOf(SessionDefaultsKind, row), DEFAULTS);
  const model = hold.kind === "ready" ? hold.held.data.defaults?.model : undefined;
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    if (savedAt === 0) return;
    setQuiet(true);
    const timer = setTimeout(() => setQuiet(false), FOLLOWS_MS);
    return () => clearTimeout(timer);
  }, [savedAt]);
  if (quiet || model === undefined || model === null || (model.provider === choice.provider && model.model === choice.model)) return null;
  return <RowNote data={{ "data-default-starts-on": model.model }}>{say(model, choice)}</RowNote>;
}
