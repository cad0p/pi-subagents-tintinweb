// /agents of the pi CLI, for one profile: its file's fields, or the whole file as text, in Pi Roam's own sheet. The file is
// the server's to find and write (AgentFiles): the page sends what the person changed and the text it was opened with.
import { Button, TextArea } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ActionRow, ConfirmSheet, ErrorLine, InputRow, type Owned, PickRow, RowList, RowNote, RowSheet, SmartToyIcon, useAction, useMessages, useNarrowViewport, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { AskPage } from "./ask-page.tsx";
import type { AgentChange, AgentFile, AgentSettings, DefaultsHere, From, InstructionsHere, ModelsMean, Unsaid } from "./contract.ts";
import { type ListValue, listProblem, ModelListPart } from "./model-list.tsx";
import styles from "./profile-editor.module.css";
import { fieldWords } from "./profile-fields-words.ts";
import { type Place, Setting, SettingsTabs } from "./settings-tabs.tsx";
import { EDIT } from "./words.ts";

type Context = Parameters<Parameters<ReturnType<typeof useAction>["run"]>[0]>[0];

/** The profile "default", which has no file of its own (default-settings-page.tsx). */
export type DefaultFiles = {
  read(context: Context): Promise<DefaultsHere>;
  set(
    asked: { place: Place; key: "model" | "level" | "models"; was?: string; wasModels?: string[]; choice?: ModelChoice; level?: ModelChoice["thinking"]; models?: string[] },
    context: Context,
  ): Promise<{ readonly refusal?: string; readonly changed?: boolean }>;
};

/** The two AGENTS.md of "Additional instructions" (instructions-part.tsx). */
export type InstructionFiles = {
  read(context: Context): Promise<InstructionsHere>;
  set(asked: { place: Place; was?: string; text: string }, context: Context): Promise<{ readonly refusal?: string; readonly changed?: boolean }>;
};

/** AgentFiles as this page calls it, for one folder. */
export type FilesHere = {
  readonly owned: Owned;
  /** The chat, or the place of one not made yet, and the machine it works on. */
  readonly workspace: WorkspaceId;
  readonly machine: MachineId;
  /** The person's ~/.pi there, "" for none, and whether the agents have that skill. */
  own(skill: string, context: Context): Promise<{ readonly folder: string; readonly skill: boolean }>;
  readonly readOnlyTools: string;
  /** The chat's folder, which can keep agents; "": it has none. */
  readonly folder: string;
  where(name: string, context: Context): Promise<Where>;
  /** The profiles that are turned off. */
  off(context: Context): Promise<readonly { readonly name: string; readonly from: From }[]>;
  open(asked: { name: string; from: From }, context: Context): Promise<AgentFile>;
  /** What holds where a file says nothing. */
  unsaid(context: Context): Promise<Unsaid>;
  /** /agents → Settings, and one value of it changed. */
  settings(context: Context): Promise<AgentSettings>;
  set(asked: { place: Place; key: string; was?: string; value?: string }, context: Context): Promise<{ readonly refusal?: string; readonly changed?: boolean; readonly waits?: boolean }>;
  /** None where this Pi Roam can't change pi's settings. */
  readonly defaults?: DefaultFiles;
  /** None where this Pi Roam can't write AGENTS.md. */
  readonly instructions?: InstructionFiles;
  /** What a list of models matches now. */
  models(patterns: string[], context: Context): Promise<ModelsMean>;
  save(
    asked: { name: string; from: From | "new"; to?: "personal" | "project"; was?: string; change: AgentChange },
    context: Context,
  ): Promise<{ readonly refusal?: string; readonly changed?: boolean; readonly waits?: boolean }>;
};

type Where = { readonly has: readonly From[]; readonly held?: "no" | "asks" };

/** What is edited: a profile of the list, or a new one. */
export type Edited = { readonly name: string; readonly from: From | "new" };

const TOOLS = ["all", "read-only", "none", "custom"] as const;
type Tools = (typeof TOOLS)[number];

/** The fields that say all, none, or names, and the words of the first two. */
const LISTS = { skills: ["true", "false"], extensions: ["true", "false"], allowed_subagents: ["all", "none"] } as const;
type ListKey = keyof typeof LISTS;
const LIST_KEYS = Object.keys(LISTS) as ListKey[];
type Some = { readonly is: "all" | "none" | "custom"; readonly named: string };

/** The fields shown in the file's own words. */
const PLAIN = ["display_name", "prompt_mode", "max_turns", "isolation", "disallowed_tools", "exclude_extensions", "max_subagent_depth"] as const;
type Plain = (typeof PLAIN)[number];

/** What the person sees and types. */
type Values = {
  readonly name: string;
  readonly description: string;
  readonly model: ModelChoice | null;
  /** "": none in the file. */
  readonly thinking: string;
  readonly tools: Tools;
  readonly named: string;
  readonly lists: Readonly<Record<ListKey, Some>>;
  readonly plain: Readonly<Record<Plain, string>>;
  readonly models: ListValue;
  readonly instructions: string;
  /** The whole file, while it is edited as text. */
  readonly text?: string;
};

/** One profile's page with what was typed, kept while its sheet is closed by a press beside it. */
export type Draft = { readonly file?: AgentFile; readonly values: Values };

const words = (list: string) => list.split(",").map((each) => each.trim()).filter((each) => each !== "").sort().join();

function toolsOf(tools: string | undefined, readOnly: string): Tools {
  if (tools === undefined || ["all", "*"].includes(tools.trim().toLowerCase())) return "all";
  if (["", "none"].includes(tools.trim())) return "none";
  return words(tools) === words(readOnly) ? "read-only" : "custom";
}

/** As the loader reads it: nothing said is all of them, and for the agents it may start none. */
function someOf(key: ListKey, said: string | undefined): Some {
  const words = said?.trim();
  const is = words === undefined ? (key === "allowed_subagents" ? "none" : "all") : ["", "none", "false"].includes(words) ? "none" : words === "true" || (key === "allowed_subagents" && /^(?:all|\*)$/i.test(words)) ? "all" : "custom";
  return { is, named: is === "custom" ? (words ?? "") : "" };
}

/** The same where the file says nothing: what the loader takes. A new one's instructions stand alone, as the CLI's wizard writes it. */
const PLAIN_ELSE = (key: Plain, isNew: boolean) => (key === "prompt_mode" ? (isNew ? "replace" : "append") : "");
const NEVER = ["none", "no", "false"];

type Opened = Pick<AgentFile, "fields" | "choice" | "models">;
const NOTHING_YET: Opened = { fields: {}, models: { kind: "settings" } };

function valuesOf(name: string, opened: Opened, { readOnlyTools: readOnly }: FilesHere): Values {
  const { fields, choice, models } = opened;
  const isNew = opened === NOTHING_YET;
  return {
    name,
    description: fields.description ?? "",
    model: choice ?? null,
    thinking: fields.thinking ?? "",
    tools: toolsOf(fields.tools, readOnly),
    named: fields.tools ?? "",
    lists: Object.fromEntries(LIST_KEYS.map((key) => [key, someOf(key, fields[key])])) as Values["lists"],
    plain: Object.fromEntries(PLAIN.map((key) => [key, key === "isolation" && NEVER.includes(fields[key] ?? "") ? "off" : (fields[key] ?? PLAIN_ELSE(key, isNew))])) as Values["plain"],
    models,
    instructions: fields.instructions ?? "",
  };
}

const toolWords = ({ tools, named }: Values, readOnly: string) => (tools === "custom" ? named : tools === "read-only" ? readOnly : tools);

/** What differs from the file, or undefined. A field nobody touched isn't sent, so its line stays as it is written. */
function changeOf({ file, values }: Draft, files: FilesHere): AgentChange | undefined {
  if (values.text !== undefined) return values.text === file?.text ? undefined : { text: values.text };
  const readOnly = files.readOnlyTools;
  const was = valuesOf(values.name, file ?? NOTHING_YET, files);
  const { model, models } = values;
  const lists = LIST_KEYS.flatMap((key) => {
    const { is, named } = values.lists[key];
    if (is === was.lists[key].is && named.trim() === was.lists[key].named) return [];
    return [[key, is === "custom" ? named.trim() : LISTS[key][is === "all" ? 0 : 1]] as const];
  });
  const plain = PLAIN.flatMap((key) => (values.plain[key].trim() === was.plain[key] ? [] : [[key, values.plain[key].trim()] as const]));
  const listed = models.kind === was.models.kind && (models.kind !== "own" || JSON.stringify(models.patterns) === JSON.stringify(was.models.patterns));
  const same = model?.provider === was.model?.provider && model?.model === was.model?.model;
  const fields = {
    ...(values.description.trim() === was.description ? {} : { description: values.description.trim() }),
    ...(same ? {} : model === null ? { noModel: true } : { choice: model }),
    ...(values.thinking === was.thinking ? {} : { thinking: values.thinking }),
    ...(file !== undefined && values.tools === was.tools && values.named === was.named ? {} : { tools: toolWords(values, readOnly) }),
    ...Object.fromEntries([...lists, ...plain]),
    ...(listed ? {} : { models: models.kind === "own" ? { kind: models.kind, patterns: models.patterns } : { kind: models.kind } }),
    ...(values.instructions.trim() === was.instructions ? {} : { instructions: values.instructions }),
  };
  return file !== undefined && Object.keys(fields).length === 0 ? undefined : { fields };
}

type EditorProps = {
  readonly edited: Edited;
  readonly files: FilesHere;
  readonly rows: readonly ProviderRows[];
  /** What was typed and not saved, by its file: kept while the sheet is closed, and while another tab is open. */
  readonly drafts: Map<string, Draft>;
  readonly onSaved: (said: string, waits: boolean) => void;
  readonly onClose: () => void;
};

const isProjects = (from: From) => from === "project" || from === "workspace";
/** The file a tab shows, of those there are. A built-in type is under Global: saved there, it becomes a file. */
const shownIn = (place: Place, has: readonly From[]) => has.find((from) => isProjects(from) === (place === "project"));

export function ProfileEditor({ edited, files, rows, drafts, onSaved, onClose }: EditorProps) {
  const { name, from } = edited;
  const { overlap, error } = useAction(files.owned);
  const [unsaid, setUnsaid] = useState<Unsaid>();
  const [where, setWhere] = useState<Where | undefined>(from === "new" ? { has: [] } : undefined);
  // Read as the sheet opens, and again once a file was copied.
  const [copies, setCopies] = useState(0);
  // A project's file on its way to Global, where it counts in every project: its text is shown, and saved from there.
  const [global, setGlobal] = useState<string>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: not each time the functions are made anew.
  useEffect(() => {
    let here = true;
    void overlap((ctx) => Promise.all([files.unsaid(ctx), from === "new" ? undefined : files.where(name, ctx)])).then((answer) => {
      if (!here || answer.kind !== "done") return;
      setUnsaid(answer.value[0]);
      if (answer.value[1] !== undefined) setWhere(answer.value[1]);
    });
    return () => {
      here = false;
    };
  }, [copies]);
  const { folder } = files;
  const label = folder.split("/").findLast((each) => each !== "") ?? folder;
  return (
    <RowSheet data={{ "data-profile-editor": name }} Icon={SmartToyIcon} line="" onClose={onClose} title={from === "new" ? EDIT.add : name}>
      {({ close }) =>
        where === undefined || unsaid === undefined ? (
          error === undefined ? <RowNote>{EDIT.loading}</RowNote> : <ErrorLine text={error} />
        ) : (
          <SettingsTabs aside={(place) => <AskPage files={files} page={{ kind: "profile", name: from === "new" ? "" : name }} place={place} />} first={from !== "new" && isProjects(from) ? "project" : "global"} projects={folder === "" ? undefined : { list: [{ value: folder, label }], value: folder }}>
            {(place) => {
              const shown = from === "new" || (place === "global" && global !== undefined) ? "new" : shownIn(place, where.has);
              if (shown === undefined)
                return (
                  <NotHere
                    files={files}
                    key={place}
                    name={name}
                    onShow={(text) => setGlobal(text)}
                    onCopied={(waits) => {
                      onSaved(waits ? EDIT.waits(name) : EDIT.copied[place](name), waits);
                      setCopies(copies + 1);
                    }}
                    place={place}
                    where={where}
                  />
                );
              return (
                <OneFile
                  close={close}
                  copied={from === "new" ? undefined : global}
                  drafts={drafts}
                  files={files}
                  from={shown}
                  key={`${place} ${shown}`}
                  name={name}
                  onSaved={onSaved}
                  place={place}
                  rows={rows}
                  unsaid={unsaid}
                  where={where}
                />
              );
            }}
          </SettingsTabs>
        )
      }
    </RowSheet>
  );
}

const setIn = ({ has }: Where) => ({ global: has.includes("personal"), project: has.some(isProjects) });

/** A tab whose place has no file of this name: which one is used, and a copy of it for here, as /agents ejects a built-in one. */
function NotHere({ name, place, where: { has, held }, files, onShow, onCopied }: { readonly name: string; readonly place: Place; readonly where: Where; readonly files: FilesHere; readonly onShow: (text: string) => void; readonly onCopied: (waits: boolean) => void }) {
  const action = useAction(files.owned);
  const other = shownIn(place === "global" ? "project" : "global", has);
  const copy = () =>
    action.run(async (ctx) => {
      if (other === undefined) return;
      const { text } = await files.open({ name, from: other }, ctx);
      if (place === "global") return onShow(text);
      const { refusal, waits = false } = await files.save({ name, from: "new", to: "project", change: { text } }, ctx);
      if (refusal !== undefined) throw new Error(refusal);
      onCopied(waits);
    });
  return (
    <>
      <RowNote data={{ "data-profile-not-here": place }}>{place === "project" && held !== undefined ? EDIT.held[held] : place === "global" ? EDIT.notHere.global : other === "built-in" ? EDIT.notHere.builtIn : EDIT.notHere.project}</RowNote>
      {other === undefined || (place === "project" && held !== undefined) ? null : (
        <RowList>
          <ActionRow data={{ "data-profile-copy": place }} disabled={action.pending} label={EDIT.copy[place]} onChoose={() => void copy()} />
        </RowList>
      )}
      <ErrorLine text={action.error} />
    </>
  );
}

type FileProps = Pick<EditorProps, "files" | "rows" | "drafts" | "onSaved"> & {
  readonly name: string;
  readonly from: From | "new";
  readonly place: Place;
  readonly where: Where;
  readonly unsaid: Unsaid;
  /** The text of another place's file, which this new one starts as. */
  readonly copied?: string | undefined;
  readonly close: () => void;
};

/** One file's fields, read as its tab opens. */
function OneFile({ name, from, place, where, files, rows, drafts, unsaid, copied, close, onSaved }: FileProps) {
  // What a new one is called and says goes along to the other tab.
  const key = `${from} ${name}`;
  const [kept] = useState(() => drafts.get(key));
  const [draft, setDraft] = useState<Draft | undefined>(() => kept ?? (from === "new" ? { values: { ...valuesOf(name, NOTHING_YET, files), ...(copied === undefined ? {} : { text: copied }) } } : undefined));
  const reading = useAction(files.owned);
  const { overlap } = reading;
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once: what is typed is over that text.
  useEffect(() => {
    if (from === "new" || draft !== undefined) return;
    let here = true;
    void overlap((ctx) => files.open({ name, from }, ctx)).then((answer) => {
      if (here && answer.kind === "done") setDraft({ file: answer.value, values: valuesOf(name, answer.value, files) });
    });
    return () => {
      here = false;
    };
  }, []);
  const put = (next: Draft | undefined) => {
    setDraft(next);
    if (next !== undefined && changeOf(next, files) !== undefined) drafts.set(key, next);
    else drafts.delete(key);
  };
  if (draft === undefined) return reading.error === undefined ? <RowNote>{EDIT.loading}</RowNote> : <ErrorLine text={reading.error} />;
  return (
    <>
      <RowList>
        <Setting note={place === "global" ? EDIT.overridden : undefined} set={from === "new" ? { global: false, project: false } : setIn(where)}>{() => <FileRow file={draft.file} from={from} place={place} />}</Setting>
      </RowList>
      <Form
        close={close}
        draft={draft}
        files={files}
        from={from}
        kept={kept !== undefined && from !== "new"}
        name={name}
        onSaved={(said, waits) => {
          drafts.delete(key);
          onSaved(said, waits);
          close();
        }}
        place={place}
        put={put}
        rows={rows}
        unsaid={unsaid}
      />
    </>
  );
}

/** Where the file is: short, and whole on a press. */
function FileRow({ file, from, place }: { readonly file: AgentFile | undefined; readonly from: From | "new"; readonly place: Place }) {
  const [whole, setWhole] = useState(false);
  const { path, short } = file ?? {};
  if (path === undefined) return <ValueRow data={{ "data-profile-path": "" }} label={EDIT.file} value={from === "built-in" ? EDIT.from[from] : EDIT.newFile[place]} />;
  return <ValueRow data={{ "data-profile-path": "" }} label={EDIT.file} onChoose={() => setWhole(!whole)} value={whole ? path : (short ?? path)} />;
}

type FormProps = Pick<FileProps, "name" | "from" | "place" | "files" | "rows" | "unsaid" | "close" | "onSaved"> & {
  readonly draft: Draft;
  readonly put: (draft: Draft | undefined) => void;
  readonly kept: boolean;
};

function Form({ name, from, place, files, rows, draft, put, unsaid: holds, kept, close, onSaved }: FormProps) {
  const { readOnlyTools } = files;
  const { file, values } = draft;
  const set = (next: Partial<Values>) => put({ file, values: { ...values, ...next } });
  const saving = useAction(files.owned);
  const [refused, setRefused] = useState<string>();
  // Somebody saved this file after it was opened here: what of this page it kept from being done.
  const [changed, setChanged] = useState<"save" | "turn">();
  const [asking, setAsking] = useState(false);
  const change = changeOf(draft, files);
  const makes = from === "new" || from === "built-in";
  const asText = values.text !== undefined;
  const called = from === "new" ? values.name.trim() : name;
  const to = place === "global" ? "personal" : "project";
  // A list that is chosen and has no name in it yet, or a model that isn't chosen: the page says which.
  const unsaid = asText ? undefined : listProblem(values.models);
  const unnamed = !asText && LIST_KEYS.some((key) => values.lists[key].is === "custom" && values.lists[key].named.trim() === "");
  const missing = called === "" || unsaid !== undefined || unnamed || (from === "new" && !asText && values.description.trim() === "");
  const narrow = useNarrowViewport();
  const [more, setMore] = useState(!narrow);
  const plain = (key: Plain) => (next: string) => set({ plain: { ...values.plain, [key]: next } });
  // What the page shows for a row the file has no line for: the look says which rows those are.
  const said = (is: boolean) => (is ? { "data-profile-set": "" } : {});
  const { lists: listsElse, plain: plainElse } = valuesOf(name, { ...NOTHING_YET }, files);
  const { t } = useMessages(fieldWords);
  /** What a row is for, and its key in the file. */
  const about = (key: string, line: string) => (
    <>
      {line} <code className={styles.key}>{key}</code>
    </>
  );
  const pickSome = (key: ListKey, label: string, line: string, which: string) => {
    const some = values.lists[key];
    const put = (next: Partial<Some>) => set({ lists: { ...values.lists, [key]: { ...some, ...next } } });
    return [
      <PickRow
        data={{ [`data-profile-${key}`]: some.is, ...said(file?.fields[key] !== undefined || some.is !== listsElse[key].is) }}
        key={key}
        description={about(key, line)}
        label={label}
        onPick={(is) => put({ is })}
        options={(["all", "none", "custom"] as const).map((value) => ({ value, label: t(value === "custom" ? "chosen" : value) }))}
        value={some.is}
      />,
      some.is === "custom" ? <InputRow key={`${key} which`} label={which} onChange={(named) => put({ named })} placeholder={t("names")} value={some.named} /> : null,
    ];
  };
  const { unsaid: words } = EDIT;
  const levelElse = values.model === null ? undefined : (holds.levels.find(({ provider, model }) => provider === values.model?.provider && model === values.model.model)?.level ?? holds.level);
  /** One of few words, or not in the file; a word the file has and pi doesn't know stays to be seen. */
  const pickWord = (key: "isolation", label: string, line: string, words: Readonly<Record<string, string>>, otherwise: string) => {
    const now = values.plain[key];
    return (
      <PickRow
        data={{ [`data-profile-${key}`]: now, ...said(now !== "") }}
        description={about(key, line)}
        label={label}
        onPick={plain(key)}
        options={[{ value: "", label: otherwise }, ...Object.entries({ ...words, ...(now === "" || now in words ? {} : { [now]: now }) }).map(([value, label]) => ({ value, label }))]}
        value={now}
      />
    );
  };
  const typed = (key: Plain, label: string, line: string, placeholder: string) => (
    <InputRow data={{ [`data-profile-${key}`]: "" }} label={label} onChange={plain(key)} placeholder={placeholder} description={about(key, line)} value={values.plain[key]} />
  );

  const save = async (over: boolean) => {
    if (change === undefined) return;
    setRefused(undefined);
    const outcome = await saving.run(async (ctx) => {
      // The person's word to save over what is there now: a field nobody touched here keeps the other's.
      const was = over && from !== "new" ? (await files.open({ name, from }, ctx)).text : file?.text;
      return files.save({ name: called, from, change, ...(makes ? { to } : {}), ...(was === undefined ? {} : { was }) }, ctx);
    });
    if (outcome.kind !== "done") return;
    const { refusal, changed: others = false, waits = false } = outcome.value;
    setChanged(others ? "save" : undefined);
    if (refusal !== undefined) return setRefused(refusal);
    if (!others) onSaved(waits ? EDIT.waits(called) : EDIT.saved(called), waits);
  };
  /** Disable, Enable, Delete and Reset to default of /agents, over the file as it was opened. */
  const turn = async (way: "off" | "on" | "gone", context: Context) => {
    if (from === "new") return;
    setRefused(undefined);
    const { refusal, changed: others } = await files.save({ name, from, change: { turn: way }, ...(makes ? { to } : {}), ...(file === undefined ? {} : { was: file.text }) }, context);
    if (refusal !== undefined) throw new Error(refusal);
    setChanged(others ? "turn" : undefined);
    if (!others) onSaved(EDIT.turned[way === "gone" && resets ? "reset" : way](name), false);
  };
  const load = async () => {
    if (from === "new") return;
    const outcome = await saving.run((ctx) => files.open({ name, from }, ctx));
    if (outcome.kind !== "done") return;
    const now = valuesOf(name, outcome.value, files);
    setChanged(undefined);
    put({ file: outcome.value, values: asText ? { ...now, text: outcome.value.text } : now });
  };

  // They stand at the end of a page that scrolls, and the button that was pressed may be gone.
  const told = useRef<HTMLDivElement>(null);
  const trouble = refused ?? saving.error;
  useEffect(() => {
    if (trouble !== undefined || changed !== undefined) told.current?.scrollIntoView({ block: "nearest" });
  }, [trouble, changed]);
  const path = file?.path ?? "";
  const under = file?.under;
  const resets = under === "built-in";

  return (
    // The picker's own words for no model are "Choose a model", as if one were missing.
    <div className={styles.form} data-no-model={values.model === null ? "" : undefined} inert={saving.pending} style={{ "--not-set": JSON.stringify(file?.fields.model !== undefined && file.choice === undefined ? file.fields.model : words.chats) } as CSSProperties}>
      {file?.off ? <RowNote>{EDIT.isOff}</RowNote> : null}
      {kept ? <RowNote>{EDIT.kept}</RowNote> : null}
      {asText ? null : (
        <RowList>
          {from === "new" ? <InputRow autoFocus data={{ "data-profile-name": "" }} label={EDIT.name} onChange={(next) => set({ name: next })} placeholder={EDIT.nameHint} value={values.name} /> : null}
          {typed("display_name", t("shownName"), t("shownNameIs"), called === "" ? EDIT.nameHint : called)}
          <ModelPicker models={rows} onChange={(model) => set({ model })} onNone={() => set({ model: null })} value={values.model} variant="rows" />
          <PickRow
            data={{ "data-profile-thinking": values.thinking, ...said(values.thinking !== "") }}
            label={EDIT.thinking}
            onPick={(thinking) => set({ thinking })}
            options={[
              { value: "", label: levelElse === undefined ? words.chats : words.yours(levelElse) },
              // A level the file has and pi doesn't know stays to be seen, and to be changed.
              ...[...THINKING_LEVELS, ...(["", ...THINKING_LEVELS].includes(values.thinking) ? [] : [values.thinking])].map((value) => ({ value: value as string, label: value })),
            ]}
            value={values.thinking}
          />
        </RowList>
      )}
      {!asText && values.model === null && file?.fields.model !== undefined && file.choice === undefined ? <RowNote>{EDIT.unknownModel(file.fields.model)}</RowNote> : null}
      {asText || (values.model !== null && values.thinking !== "") ? null : <RowNote>{EDIT.notSetMeans}</RowNote>}
      {asText ? null : (
        <ModelListPart ask={files.models} note={about("scoped_models", EDIT.modelsMean)} onChange={(models) => set({ models })} owned={files.owned} rows={rows} title={EDIT.models} value={values.models} />
      )}
      {asText ? null : (
        <RowList>
          <PickRow
            data={{ "data-profile-tools": values.tools, ...said(file?.fields.tools !== undefined || values.tools !== "all") }}
            description={about("tools", values.tools === "read-only" ? readOnlyTools : t("toolsIs"))}
            label={t("tools")}
            onPick={(tools) => set({ tools, ...(tools === "custom" && values.named === "" ? { named: readOnlyTools } : {}) })}
            options={TOOLS.map((value) => ({ value, label: t(({ all: "all", "read-only": "readOnly", none: "none", custom: "chosen" } as const)[value]), ...(value === "read-only" ? { description: readOnlyTools } : {}) }))}
            value={values.tools}
          />
          {values.tools === "custom" ? <InputRow label={t("whichTools")} onChange={(named) => set({ named })} value={values.named} /> : null}
          {pickSome("skills", t("skills"), t("skillsIs"), t("whichSkills"))}
          {pickSome("extensions", t("extensions"), t("extensionsIs"), t("whichExtensions"))}
          {pickSome("allowed_subagents", t("starts"), t("startsIs"), t("whichAgents"))}
          {typed("max_turns", t("turns"), t("turnsIs"), holds.turns === 0 ? t("noLimit") : t("yours", holds.turns))}
          <PickRow
            data={{ "data-profile-prompt_mode": values.plain.prompt_mode, ...said(file?.fields.prompt_mode !== undefined || values.plain.prompt_mode !== plainElse.prompt_mode) }}
            description={about("prompt_mode", t("modeIs"))}
            label={t("mode")}
            onPick={plain("prompt_mode")}
            options={(["append", "replace"] as const).map((value) => ({ value, label: t(value === "append" ? "kept" : "replaced") }))}
            value={values.plain.prompt_mode === "replace" ? "replace" : "append"}
          />
          <ActionRow data={{ "data-profile-more": String(more) }} label={t(more ? "fewer" : "more")} onChoose={() => setMore(!more)} />
          {more ? pickWord("isolation", t("copy"), t("copyIs"), { worktree: t("always"), off: t("never") }, t(holds.copies ? "asked" : "no")) : null}
          {more ? typed("disallowed_tools", t("noTools"), t("neverIs"), t("none")) : null}
          {more ? typed("exclude_extensions", t("noExtensions"), t("neverIs"), t("none")) : null}
          {more ? typed("max_subagent_depth", t("depth"), t("depthIs"), String(holds.depth)) : null}
        </RowList>
      )}
      {asText ? null : (
        <label className={styles.text}>
          <span>{t("description")}</span>
          <span className={styles.line}>{about("description", t("descriptionIs"))}</span>
          <TextArea className={styles.short} data-profile-description="" onValueChange={(description: string) => set({ description })} placeholder={EDIT.descriptionHint} rows={3} value={values.description} />
        </label>
      )}
      <label className={styles.text}>
        <span>{asText ? EDIT.wholeFile : EDIT.instructions}</span>
        <TextArea
          className={styles.area}
          data-profile-text={asText ? "file" : "instructions"}
          monospace={asText}
          onValueChange={(next: string) => set(asText ? { text: next } : { instructions: next })}
          rows={asText ? 16 : 8}
          spellCheck={!asText}
          value={values.text ?? values.instructions}
        />
      </label>
      {file === undefined ? null : (
        <RowList>
          <ActionRow
            data={{ "data-profile-as-text": "" }}
            disabled={change !== undefined}
            label={asText ? EDIT.asFields : EDIT.asText}
            onChoose={() => set({ text: asText ? undefined : file.text })}
          />
          <ActionRow
            data={{ "data-profile-turn": file.off ? "on" : "off" }}
            // What is typed is over the file as it was.
            disabled={change !== undefined}
            label={file.off ? EDIT.enable : EDIT.disable}
            onChoose={() => void saving.run((ctx) => turn(file.off ? "on" : "off", ctx))}
          />
          {from === "built-in" ? null : <ActionRow danger data={{ "data-profile-turn": "gone" }} label={resets ? EDIT.reset : EDIT.delete} onChoose={() => setAsking(true)} />}
        </RowList>
      )}
      {asking ? (
        <ConfirmSheet
          act={resets ? EDIT.reset : EDIT.delete}
          data={{ "data-profile-ask": "" }}
          onClose={() => setAsking(false)}
          onConfirm={(ctx) => turn("gone", ctx)}
          text={under === "built-in" ? EDIT.resetText(path) : EDIT.deleteText(path, under)}
          title={resets ? EDIT.resetAsk(name) : EDIT.deleteAsk(name)}
        />
      ) : null}
      {unsaid === undefined ? null : <RowNote>{unsaid}</RowNote>}
      <div ref={told}>
        <ErrorLine text={trouble} />
      </div>
      {changed !== undefined ? (
        <div className={styles.changed} role="alert">
          <p>{changed === "save" ? EDIT.changed : EDIT.changedTurn}</p>
          <div className={styles.buttons}>
            <Button hierarchy="secondary" onClick={() => void load()}>
              {EDIT.load}
            </Button>
            {changed === "save" ? (
              <Button hierarchy="secondary" onClick={() => void save(true)}>
                {EDIT.over}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className={styles.buttons}>
          <Button
            hierarchy="secondary"
            onClick={() => {
              put(undefined);
              close();
            }}
          >
            {EDIT.cancel}
          </Button>
          <Button data-profile-save="" disabled={missing || change === undefined} onClick={() => void save(false)} pending={saving.pending}>
            {from === "new" ? EDIT.create : EDIT.save}
          </Button>
        </div>
      )}
    </div>
  );
}
