// /agents of the pi CLI, for one profile: its file's fields, or the whole file as text, in Pi Roam's own sheet. The file is
// the server's to find and write (AgentFiles): the page sends what the person changed and the text it was opened with.
import { Button, TextArea } from "@earendil-works/elanor-react";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ActionRow, ConfirmSheet, ErrorLine, InputRow, type Owned, PickRow, RowList, RowNote, RowSheet, SmartToyIcon, useAction } from "@earendil-works/pi-roam/v1/web";
import { ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { AgentChange, AgentFile, From } from "./contract.ts";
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
  save(
    asked: { name: string; from: From | "new"; to?: "personal" | "project"; was?: string; change: AgentChange },
    context: Context,
  ): Promise<{ readonly refusal?: string; readonly changed?: boolean; readonly waits?: boolean }>;
};

/** What is edited: a profile of the list, or a new one. */
export type Edited = { readonly name: string; readonly from: From | "new" };

const TOOLS = ["all", "read-only", "none", "custom"] as const;
type Tools = (typeof TOOLS)[number];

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

function valuesOf(name: string, { fields, choice }: Pick<AgentFile, "fields" | "choice">, { readOnlyTools: readOnly, folder }: FilesHere): Values {
  return {
    name,
    // Asked, as /agents does, where there are two places.
    to: folder ? undefined : "personal",
    description: fields.description ?? "",
    model: choice ?? null,
    thinking: fields.thinking ?? "",
    tools: toolsOf(fields.tools, readOnly),
    named: fields.tools ?? "",
    instructions: fields.instructions ?? "",
  };
}

const toolWords = ({ tools, named }: Values, readOnly: string) => (tools === "custom" ? named : tools === "read-only" ? readOnly : tools);

/** What differs from the file, or undefined. A field nobody touched isn't sent, so its line stays as it is written. */
function changeOf({ file, values }: Draft, files: FilesHere): AgentChange | undefined {
  if (values.text !== undefined) return values.text === file?.text ? undefined : { text: values.text };
  const readOnly = files.readOnlyTools;
  const was = valuesOf(values.name, file ?? { fields: {} }, files);
  const { model } = values;
  const same = model?.provider === was.model?.provider && model?.model === was.model?.model;
  const fields = {
    ...(values.description.trim() === was.description ? {} : { description: values.description.trim() }),
    ...(same ? {} : model === null ? { noModel: true } : { choice: model }),
    ...(values.thinking === was.thinking ? {} : { thinking: values.thinking }),
    ...(file !== undefined && values.tools === was.tools && values.named === was.named ? {} : { tools: toolWords(values, readOnly) }),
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
  const [draft, setDraft] = useState<Draft | undefined>(() => kept ?? (from === "new" ? { values: valuesOf("", { fields: {} }, files) } : undefined));
  const reading = useAction(files.owned);
  const { overlap } = reading;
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
      line={from === "new" ? "" : [EDIT.from[from], draft?.file?.path].filter((each) => each !== undefined).join(" · ")}
      onClose={onClose}
      title={from === "new" ? EDIT.add : name}
    >
      {({ close }) =>
        draft === undefined ? (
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
          />
        )
      }
    </RowSheet>
  );
}

type FormProps = Pick<EditorProps, "edited" | "files" | "rows" | "onSaved"> & {
  readonly draft: Draft;
  readonly put: (draft: Draft | undefined) => void;
  readonly kept: boolean;
  readonly close: () => void;
};

function Form({ edited: { name, from }, files, rows, draft, put, kept, close, onSaved }: FormProps) {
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
  const missing = homeless || called === "" || (from === "new" && values.description.trim() === "");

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
    <div className={styles.form} data-no-model={values.model === null ? "" : undefined} inert={saving.pending} style={{ "--not-set": JSON.stringify(EDIT.notSet) } as CSSProperties}>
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
              options={(["project", "personal"] as const).map((value) => ({ value, label: EDIT.from[value] }))}
              placeholder={EDIT.choose}
              value={values.to ?? ""}
            />
          ) : null}
          <ModelPicker models={rows} onChange={(model) => set({ model })} onNone={() => set({ model: null })} value={values.model} variant="rows" />
          <PickRow
            data={{ "data-profile-thinking": values.thinking }}
            label={EDIT.thinking}
            onPick={(thinking) => set({ thinking })}
            options={[
              { value: "", label: EDIT.notSet },
              // A level the file has and pi doesn't know stays to be seen, and to be changed.
              ...[...THINKING_LEVELS, ...(["", ...THINKING_LEVELS].includes(values.thinking) ? [] : [values.thinking])].map((value) => ({ value: value as string, label: value })),
            ]}
            value={values.thinking}
          />
          <PickRow
            data={{ "data-profile-tools": values.tools }}
            label={EDIT.tools}
            onPick={(tools) => set({ tools, ...(tools === "custom" && values.named === "" ? { named: readOnlyTools } : {}) })}
            options={TOOLS.map((value) => ({ value, label: EDIT.toolsAre[value], ...(value === "read-only" ? { description: readOnlyTools } : {}) }))}
            value={values.tools}
          />
          {values.tools === "custom" ? <InputRow label={EDIT.theseTools} onChange={(named) => set({ named })} value={values.named} /> : null}
        </RowList>
      )}
      {!asText && values.model === null && file?.fields.model !== undefined && file.choice === undefined ? <RowNote>{EDIT.unknownModel(file.fields.model)}</RowNote> : null}
      {asText || (values.model !== null && values.thinking !== "") ? null : <RowNote>{EDIT.notSetMeans}</RowNote>}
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
