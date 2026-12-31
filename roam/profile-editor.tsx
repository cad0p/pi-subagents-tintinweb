// /agents of the pi CLI, for one profile: its file's fields, or the whole file as text, in Pi Roam's own sheet. The file is
// the server's to find and write (AgentFiles): the page sends what the person changed and the text it was opened with.
import { Button, TextArea } from "@earendil-works/elanor-react";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ActionRow, ConfirmSheet, ErrorLine, InputRow, type Owned, PickRow, RowList, RowNote, RowSheet, SmartToyIcon, useAction, useNarrowViewport } from "@earendil-works/pi-roam/v1/web";
import { ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { AgentChange, AgentFile, From, ModelsMean, Unsaid } from "./contract.ts";
import { type ListValue, listProblem, ModelListPart } from "./model-list.tsx";
import styles from "./profile-editor.module.css";
import { EDIT } from "./words.ts";

type Context = Parameters<Parameters<ReturnType<typeof useAction>["run"]>[0]>[0];

/** AgentFiles as this page calls it, for one folder. */
export type FilesHere = {
  readonly owned: Owned;
  readonly readOnlyTools: string;
  /** The chat has a folder of its own, which can keep agents. */
  readonly folder: boolean;
  /** The profiles that are turned off. */
  off(context: Context): Promise<readonly { readonly name: string; readonly from: From }[]>;
  open(asked: { name: string; from: From }, context: Context): Promise<AgentFile>;
  /** What holds where a file says nothing. */
  unsaid(context: Context): Promise<Unsaid>;
  /** What a list of models matches now. */
  models(patterns: string[], context: Context): Promise<ModelsMean>;
  save(
    asked: { name: string; from: From | "new"; to?: "personal" | "project"; was?: string; change: AgentChange },
    context: Context,
  ): Promise<{ readonly refusal?: string; readonly changed?: boolean; readonly waits?: boolean }>;
};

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
const PLAIN = ["display_name", "prompt_mode", "max_turns", "memory", "isolation", "disallowed_tools", "exclude_extensions", "max_subagent_depth"] as const;
type Plain = (typeof PLAIN)[number];

/** What the person sees and types. */
type Values = {
  readonly name: string;
  /** Where a new file goes; undefined while the person hasn't said. */
  readonly to: "personal" | "project" | undefined;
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

function valuesOf(name: string, opened: Opened, { readOnlyTools: readOnly, folder }: FilesHere): Values {
  const { fields, choice, models } = opened;
  const isNew = opened === NOTHING_YET;
  return {
    name,
    // Asked, as /agents does, where there are two places.
    to: folder ? undefined : "personal",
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
  /** Kept from the last time this sheet was open. */
  readonly draft: Draft | undefined;
  readonly onDraft: (draft: Draft | undefined) => void;
  readonly onSaved: (said: string, waits: boolean) => void;
  readonly onClose: () => void;
};

export function ProfileEditor({ edited, files, rows, draft: kept, onDraft, onSaved, onClose }: EditorProps) {
  const { name, from } = edited;
  const [draft, setDraft] = useState<Draft | undefined>(() => kept ?? (from === "new" ? { values: valuesOf("", NOTHING_YET, files) } : undefined));
  const reading = useAction(files.owned);
  const { overlap } = reading;
  const [unsaid, setUnsaid] = useState<Unsaid>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, as the sheet opens.
  useEffect(() => {
    let here = true;
    void overlap((ctx) => files.unsaid(ctx)).then((answer) => {
      if (here && answer.kind === "done") setUnsaid(answer.value);
    });
    return () => {
      here = false;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, as the sheet opens: what is typed is over that text.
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
    onDraft(next !== undefined && changeOf(next, files) !== undefined ? next : undefined);
  };
  return (
    <RowSheet
      data={{ "data-profile-editor": name }}
      Icon={SmartToyIcon}
      line={from === "new" ? "" : <Place file={draft?.file} from={from} />}
      onClose={onClose}
      title={from === "new" ? EDIT.add : name}
    >
      {({ close }) =>
        draft === undefined || unsaid === undefined ? (
          reading.error === undefined ? <RowNote>{EDIT.loading}</RowNote> : <ErrorLine text={reading.error} />
        ) : (
          <Form
            close={close}
            draft={draft}
            edited={edited}
            files={files}
            kept={kept !== undefined}
            onSaved={(said, waits) => {
              onDraft(undefined);
              onSaved(said, waits);
              close();
            }}
            put={put}
            rows={rows}
            unsaid={unsaid}
          />
        )
      }
    </RowSheet>
  );
}

/** Where the file is: short, and whole on a press. */
function Place({ file, from }: { readonly file: AgentFile | undefined; readonly from: From }) {
  const [whole, setWhole] = useState(false);
  const { path, short } = file ?? {};
  if (path === undefined) return EDIT.from[from];
  return (
    <button aria-expanded={whole} className={styles.place} data-profile-path="" onClick={() => setWhole(!whole)} title={EDIT.wholePath} type="button">
      {EDIT.from[from]} · {whole ? path : (short ?? path)}
    </button>
  );
}

type FormProps = Pick<EditorProps, "edited" | "files" | "rows" | "onSaved"> & {
  readonly draft: Draft;
  readonly put: (draft: Draft | undefined) => void;
  readonly unsaid: Unsaid;
  readonly kept: boolean;
  readonly close: () => void;
};

function Form({ edited: { name, from }, files, rows, draft, put, unsaid: holds, kept, close, onSaved }: FormProps) {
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
  const homeless = makes && values.to === undefined;
  // A list that is chosen and has no name in it yet, or a model that isn't chosen: the page says which.
  const unsaid = asText ? undefined : listProblem(values.models);
  const unnamed = !asText && LIST_KEYS.some((key) => values.lists[key].is === "custom" && values.lists[key].named.trim() === "");
  const missing = homeless || called === "" || unsaid !== undefined || unnamed || (from === "new" && values.description.trim() === "");
  const narrow = useNarrowViewport();
  const [more, setMore] = useState(!narrow);
  const plain = (key: Plain) => (next: string) => set({ plain: { ...values.plain, [key]: next } });
  // What the page shows for a row the file has no line for: the look says which rows those are.
  const said = (is: boolean) => (is ? { "data-profile-set": "" } : {});
  const { lists: listsElse, plain: plainElse } = valuesOf(name, { ...NOTHING_YET }, files);
  const pickSome = (key: ListKey, label: string) => {
    const some = values.lists[key];
    const put = (next: Partial<Some>) => set({ lists: { ...values.lists, [key]: { ...some, ...next } } });
    return [
      <PickRow
        data={{ [`data-profile-${key}`]: some.is, ...said(file?.fields[key] !== undefined || some.is !== listsElse[key].is) }}
        key={key}
        label={label}
        onPick={(is) => put({ is })}
        options={(["all", "none", "custom"] as const).map((value) => ({ value, label: EDIT.someAre[value] }))}
        value={some.is}
      />,
      some.is === "custom" ? <InputRow key={`${key} which`} label={EDIT.which[key]} onChange={(named) => put({ named })} placeholder={EDIT.names} value={some.named} /> : null,
    ];
  };
  const { unsaid: words } = EDIT;
  const levelElse = values.model === null ? undefined : (holds.levels.find(({ provider, model }) => provider === values.model?.provider && model === values.model.model)?.level ?? holds.level);
  /** One of few words, or not in the file; a word the file has and pi doesn't know stays to be seen. */
  const pickWord = (key: "memory" | "isolation", label: string, words: Readonly<Record<string, string>>, otherwise: string) => {
    const now = values.plain[key];
    return (
      <PickRow
        data={{ [`data-profile-${key}`]: now, ...said(now !== "") }}
        label={label}
        onPick={plain(key)}
        options={[{ value: "", label: otherwise }, ...Object.entries({ ...words, ...(now === "" || now in words ? {} : { [now]: now }) }).map(([value, label]) => ({ value, label }))]}
        value={now}
      />
    );
  };
  const typed = (key: Plain, label: string, placeholder: string, description?: string) => (
    <InputRow data={{ [`data-profile-${key}`]: "" }} label={label} onChange={plain(key)} placeholder={placeholder} value={values.plain[key]} {...(description === undefined ? {} : { description })} />
  );

  const save = async (over: boolean) => {
    if (change === undefined) return;
    setRefused(undefined);
    const outcome = await saving.run(async (ctx) => {
      // The person's word to save over what is there now: a field nobody touched here keeps the other's.
      const was = over && from !== "new" ? (await files.open({ name, from }, ctx)).text : file?.text;
      return files.save({ name: called, from, change, ...(makes && values.to !== undefined ? { to: values.to } : {}), ...(was === undefined ? {} : { was }) }, ctx);
    });
    if (outcome.kind !== "done") return;
    const { refusal, changed: others = false, waits = false } = outcome.value;
    setChanged(others ? "save" : undefined);
    if (refusal !== undefined) return setRefused(refusal);
    if (!others) onSaved(waits ? EDIT.waits(called) : EDIT.saved(called), waits);
  };
  /** Disable, Enable, Delete and Reset to default of /agents, over the file as it was opened. */
  const turn = async (to: "off" | "on" | "gone", context: Context) => {
    if (from === "new") return;
    setRefused(undefined);
    const { refusal, changed: others } = await files.save({ name, from, change: { turn: to }, ...(makes && values.to !== undefined ? { to: values.to } : {}), ...(file === undefined ? {} : { was: file.text }) }, context);
    if (refusal !== undefined) throw new Error(refusal);
    setChanged(others ? "turn" : undefined);
    if (!others) onSaved(EDIT.turned[to === "gone" && resets ? "reset" : to](name), false);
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
      {under === undefined || under === "built-in" ? null : <RowNote>{EDIT.covers(under)}</RowNote>}
      {file?.off ? <RowNote>{EDIT.isOff}</RowNote> : null}
      {kept ? <RowNote>{EDIT.kept}</RowNote> : null}
      {asText ? null : (
        <RowList>
          {from === "new" ? <InputRow autoFocus data={{ "data-profile-name": "" }} label={EDIT.name} onChange={(next) => set({ name: next })} placeholder={EDIT.nameHint} value={values.name} /> : null}
          {makes && files.folder ? (
            <PickRow
              label={EDIT.where}
              data={{ "data-profile-place": values.to ?? "" }}
              onPick={(to) => set({ to: to === "project" ? to : "personal" })}
              options={(["project", "personal"] as const).map((value) => ({ value, label: EDIT.from[value], description: EDIT.goes[value] }))}
              placeholder={EDIT.choose}
              value={values.to ?? ""}
            />
          ) : null}
          {typed("display_name", EDIT.shownName, called === "" ? EDIT.nameHint : called)}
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
        <ModelListPart ask={files.models} note={EDIT.modelsMean} onChange={(models) => set({ models })} owned={files.owned} rows={rows} title={EDIT.models} value={values.models} />
      )}
      {asText ? null : (
        <RowList>
          <PickRow
            data={{ "data-profile-tools": values.tools, ...said(file?.fields.tools !== undefined || values.tools !== "all") }}
            label={EDIT.tools}
            onPick={(tools) => set({ tools, ...(tools === "custom" && values.named === "" ? { named: readOnlyTools } : {}) })}
            options={TOOLS.map((value) => ({ value, label: EDIT.toolsAre[value], ...(value === "read-only" ? { description: readOnlyTools } : {}) }))}
            value={values.tools}
          />
          {values.tools === "custom" ? <InputRow label={EDIT.theseTools} onChange={(named) => set({ named })} value={values.named} /> : null}
          {pickSome("skills", EDIT.skills)}
          {pickSome("extensions", EDIT.extensions)}
          {pickSome("allowed_subagents", EDIT.starts)}
          {typed("max_turns", EDIT.turns, holds.turns === 0 ? words.noLimit : words.yours(holds.turns), EDIT.turnsMean)}
          <PickRow
            data={{ "data-profile-prompt_mode": values.plain.prompt_mode, ...said(file?.fields.prompt_mode !== undefined || values.plain.prompt_mode !== plainElse.prompt_mode) }}
            label={EDIT.mode}
            onPick={plain("prompt_mode")}
            options={(["append", "replace"] as const).map((value) => ({ value, label: EDIT.modes[value] }))}
            value={values.plain.prompt_mode === "replace" ? "replace" : "append"}
          />
          <ActionRow data={{ "data-profile-more": String(more) }} label={more ? EDIT.fewer : EDIT.more} onChoose={() => setMore(!more)} />
          {more ? pickWord("memory", EDIT.memory, EDIT.memoryIs, words.none) : null}
          {more ? pickWord("isolation", EDIT.isolation, EDIT.isolationIs, holds.copies ? words.asked : words.no) : null}
          {more ? typed("disallowed_tools", EDIT.noTools, words.none) : null}
          {more ? typed("exclude_extensions", EDIT.noExtensions, words.none) : null}
          {more ? typed("max_subagent_depth", EDIT.depth, String(holds.depth), EDIT.depthMeans) : null}
        </RowList>
      )}
      {asText ? null : (
        <label className={styles.text}>
          <span>{EDIT.description}</span>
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
            disabled={change !== undefined || homeless}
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
