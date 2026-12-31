// "Additional instructions": one AGENTS.md as a field, on the page of the profile "default" (one per tab) and behind a row of
// Pi's Settings. pi in the terminal reads the same file. The server finds, reads and writes it (instructions.ts).
import { Button, TextArea } from "@earendil-works/elanor-react";
import { idOf, PI_WORKSPACE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { AgentsFilesKind, InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { DescriptionIcon, ErrorLine, RowHeading, RowList, RowNote, RowSheet, useAction, useLinks, useMessages, useThing, useThings, useWorkspace, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useId, useRef, useState } from "react";
import { settingWords } from "./agent-settings-words.ts";
import type { InstructionsHere } from "./contract.ts";
import { instructionsWords } from "./instructions-words.ts";
import type { FilesHere, InstructionFiles } from "./profile-editor.tsx";
import styles from "./profile-editor.module.css";
import type { Place } from "./settings-tabs.tsx";

/** As the server's (MOST_TEXT in profile-files.ts). */
const MOST = 200_000;
const SWITCHES = ["serverGlobal", "workingFolder"] as const;
const SETTINGS = { kind: "settings" } as const;

/** What was typed and not saved, with the file's text it was typed over: kept while the page is closed or shows the other tab. */
type Draft = { readonly was: string | undefined; readonly text: string };
const drafts = new Map<string, Draft>();

const INFO = ["info"] as const;

export type WithInstructions = FilesHere & { readonly instructions: InstructionFiles };
type PartProps = { readonly files: WithInstructions; readonly place: Place; readonly workspace: WorkspaceId; readonly focus?: boolean | undefined; /** The sheet around it has its title already. */ readonly bare?: boolean };

export function InstructionsPart({ files, place, workspace, focus = false, bare = false }: PartProps) {
  const { t } = useMessages(settingWords);
  const { t: say, locale } = useMessages(instructionsWords);
  const reading = useAction(files.owned);
  const saving = useAction(files.owned);
  const [now, setNow] = useState<InstructionsHere>();
  const [refusal, setRefusal] = useState<string>();
  /** Somebody else's text is in the file, and the person hasn't said yet which one stays. */
  const [conflict, setConflict] = useState(false);
  const part = useRef<HTMLDivElement>(null);
  const told = useRef<HTMLDivElement>(null);
  const line = useId();
  // A thing's address needs the id of the top of this Pi, which its stand-in isn't.
  const top = useWorkspace(PI_WORKSPACE, INFO);
  const pi = top.kind === "ready" ? top.held.data.info.workspace : undefined;
  const at = workspace === PI_WORKSPACE ? pi : workspace;
  const key = place === "global" ? place : [files.machine, files.folder].join("\n");
  const [draft, setDraft] = useState(() => drafts.get(key));
  const type = (next: Draft | undefined) => {
    if (next === undefined) drafts.delete(key);
    else drafts.set(key, next);
    setDraft(next);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: read as the part is drawn; each save reads it again.
  useEffect(() => {
    let here = true;
    void reading.overlap((ctx) => files.instructions.read(ctx)).then((answer) => {
      if (here && answer.kind === "done") setNow(answer.value);
    });
    return () => {
      here = false;
    };
  }, []);
  const shown = now?.[place];
  useEffect(() => {
    if (!focus || shown === undefined) return;
    const field = part.current?.querySelector("textarea");
    field?.scrollIntoView({ block: "center" });
    field?.focus({ preventScroll: true });
  }, [focus, shown === undefined]);

  // What came of a save may be below the sheet's edge.
  useEffect(() => {
    if (conflict || refusal !== undefined) told.current?.scrollIntoView({ block: "nearest" });
  }, [conflict, refusal]);

  if (shown === undefined) return reading.error === undefined ? null : <ErrorLine text={reading.error} />;
  const text = draft?.text ?? shown.text ?? "";
  const dirty = draft !== undefined && draft.text !== (shown.text ?? "");
  const tooLong = text.length > MOST;

  const save = async (was: string | undefined) => {
    if (saving.pending) return;
    setRefusal(undefined);
    const outcome = await saving.run(async (ctx) => {
      const answer = await files.instructions.set({ place, ...(was === undefined ? {} : { was }), text }, ctx);
      return { ...answer, now: await files.instructions.read(ctx) };
    });
    if (outcome.kind !== "done") return;
    const { refusal: why, changed = false, now: next } = outcome.value;
    setNow(next);
    // The other one may have written the very same.
    const differs = (next[place]?.text ?? "") !== text;
    setConflict(changed && differs);
    if (why !== undefined) return setRefusal(why);
    if (!changed || !differs) type(undefined);
  };

  return (
    <div className={styles.form} data-instructions={place} inert={saving.pending} ref={part}>
      <div>
        {bare ? null : <RowHeading>{say("title")}</RowHeading>}
        <div className={styles.text}>
          <span className={styles.line} id={line}>
            {say(place === "global" ? "globalIs" : "projectIs")} <code className={styles.key}>{shown.file}</code>
          </span>
          {shown.held === undefined ? (
            <TextArea
              aria-describedby={line}
              aria-label={say("title")}
              className={styles.area}
              data-instructions-text=""
              onValueChange={(next: string) => type(next === (shown.text ?? "") && !conflict ? undefined : { was: draft === undefined ? shown.text : draft.was, text: next })}
              placeholder={say("placeholder")}
              rows={8}
              value={text}
            />
          ) : null}
        </div>
      </div>
      {shown.held === undefined ? null : <RowNote data={{ "data-instructions-held": "" }}>{shown.held}</RowNote>}
      {shown.late && !dirty ? <RowNote data={{ "data-instructions-late": "" }}>{say("late")}</RowNote> : null}
      {at === undefined ? null : <TurnedOff place={place} workspace={at} />}
      {tooLong ? <ErrorLine text={say("tooLong", MOST.toLocaleString(locale))} /> : null}
      <div ref={conflict ? undefined : told}>
        <ErrorLine text={refusal ?? saving.error} />
      </div>
      {conflict ? (
        <div className={styles.changed} data-instructions-conflict="" ref={told} role="alert">
          <p>{say("changed")}</p>
          <pre className={styles.theirs}>{shown.text ? shown.text : say("nothing")}</pre>
          <div className={styles.buttons}>
            <Button
              data-instructions-theirs=""
              hierarchy="secondary"
              onClick={() => {
                setConflict(false);
                type(undefined);
              }}
            >
              {say("useTheirs")}
            </Button>
            <Button data-instructions-mine="" disabled={tooLong} hierarchy="secondary" onClick={() => void save(shown.text)}>
              {say("saveMine")}
            </Button>
          </div>
        </div>
      ) : dirty && shown.held === undefined ? (
        <div className={styles.buttons}>
          <Button data-instructions-save="" disabled={tooLong} onClick={() => void save(draft.was)} pending={saving.pending}>
            {t("save")}
          </Button>
        </div>
      ) : null}
      {at === undefined || pi === undefined ? null : <RoamsOwn pi={pi} place={place} workspace={at} />}
    </div>
  );
}

type AtProps = { readonly place: Place; readonly workspace: WorkspaceId };

/** Pi Roam has a switch for each of the two files, on unless somebody turned it off. */
function TurnedOff({ place, workspace }: AtProps) {
  const { t: say } = useMessages(instructionsWords);
  const links = useLinks();
  const listed = useThings(workspace, { kind: AgentsFilesKind });
  const row = listed.kind === "ready" ? listed.rows.findLast((each) => !each.hidden) : undefined;
  const hold = useThing(AgentsFilesKind, workspace, row === undefined ? undefined : idOf(AgentsFilesKind, row), SWITCHES);
  if (row === undefined || hold.kind !== "ready" || hold.held.data[place === "global" ? "serverGlobal" : "workingFolder"] !== false) return null;
  return (
    <>
      <RowNote data={{ "data-instructions-off": "" }}>{say("off")}</RowNote>
      <RowList>
        <ValueRow href={links.href({ kind: "thing", workspace: row.from ?? workspace, thing: row.thing }, SETTINGS)} label={row.name} />
      </RowList>
    </>
  );
}

/** The instructions Pi Roam keeps itself: they reach its agents beside the file. */
function RoamsOwn({ pi, place, workspace }: AtProps & { readonly pi: WorkspaceId }) {
  const { t: say } = useMessages(instructionsWords);
  const links = useLinks();
  const listed = useThings(workspace, { kind: InstructionsKind });
  const from = (row: { readonly from: WorkspaceId | null }) => row.from ?? workspace;
  const rows = listed.kind === "ready" ? listed.rows.filter((row) => !row.hidden && (from(row) === pi) === (place === "global")) : [];
  if (rows.length === 0) return null;
  return (
    <div data-instructions-own="">
      <RowNote>{say("roamOwn")}</RowNote>
      <RowList>
        {rows.map((row) => (
          <ValueRow href={links.href({ kind: "thing", workspace: from(row), thing: row.thing }, SETTINGS)} key={row.thing} label={row.name} />
        ))}
      </RowList>
    </div>
  );
}

/** The row in Pi's Settings, and the person's own file behind it. */
export function InstructionsRow({ files }: { readonly files: WithInstructions }) {
  const { t: say } = useMessages(instructionsWords);
  const [open, setOpen] = useState(false);
  return (
    <>
      <ValueRow Icon={DescriptionIcon} data={{ "data-instructions-row": "" }} description={say("rowIs")} label={say("title")} onChoose={() => setOpen(true)} />
      {open ? (
        <RowSheet data={{ "data-instructions-sheet": "" }} Icon={DescriptionIcon} line="" onClose={() => setOpen(false)} title={say("title")}>
          {() => <InstructionsPart bare files={files} place="global" workspace={PI_WORKSPACE} />}
        </RowSheet>
      ) : null}
    </>
  );
}
