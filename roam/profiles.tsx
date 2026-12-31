// /agent of the pi CLI: puts the chat on an agent type's model and thinking level (AgentProfiles in contract.ts), its name on
// the row below the message box, before the model it decides, and ctrl+p through the type's own models. In a subagent's tab it is the subagent's that
// changes, as in the CLI's child view. What the name and the next model are is the worker's to say, by the CLI's rules.
// A chat not made yet has all of it too: the server answers there (NewChatProfiles), the model is the start page's, and
// the picks go into the chat the first message makes.
import { Dropdown, type DropdownRootChangeEventReason, Notice } from "@earendil-works/elanor-react";
import { arr, PI_WORKSPACE, type SessionId, str, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ConversationChoice, type LocationChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { AddIcon, type Command, DescriptionIcon, createPortal, EditIcon, plugin, type Result, SettingsIcon, SmartToyIcon, slotOf, useAction, useCommand, useHeld, useHost, useMessages, usePageSlot, usePopup, useThings } from "@earendil-works/pi-roam/v1/web";
import { CommandGroup, CommandItem, useCommandMenuQuery } from "@earendil-works/pi-roam/v1/web/commands";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import * as transcript from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentSettingsSheet } from "./agent-settings-page.tsx";
import { settingWords } from "./agent-settings-words.ts";
import { profileNamed } from "./agents.ts";
import { AgentFiles, AgentProfiles, NewChatProfiles, type Profile } from "./contract.ts";
import { DefaultSheet } from "./default-settings-page.tsx";
import { InstructionsRow } from "./instructions-part.tsx";
import { instructionsWords } from "./instructions-words.ts";
import { keepName, lastName, USUAL } from "./last-name.ts";
import { subagentsPlugin } from "./plugin.ts";
import { type Draft, type Edited, type FilesHere, ProfileEditor } from "./profile-editor.tsx";
import styles from "./web.module.css";
import { EDIT, goneWords, lostWords, messages } from "./words.ts";

/** A page of the agent types. */
export const ChooseAgent: Command = { id: subagentsPlugin.id("agent"), title: messages.message("agent"), icon: SmartToyIcon };

/** The page of "default", opened at the field for AGENTS.md. */
export const Instructions: Command = {
  id: subagentsPlugin.id("instructions"),
  title: instructionsWords.message("title"),
  searchTerms: [instructionsWords.message("behaves"), messages.message("words", "AGENTS.md")],
  icon: DescriptionIcon,
};

/** The same with the type's name after it, done at once. */
export const ChooseAgentAs: Command<string> = { id: subagentsPlugin.id("agent-as"), title: messages.message("agent"), args: str() };

/**
 * ctrl+space: the next agent type, as the CLI's shortcut does (pi-subagents' `registerShortcut("ctrl+space")`, whose
 * cycle order is the enabled types in registry order, wrapping). A command like any other, so a phone and a Mac that
 * keeps ctrl+space for its own input sources still find it in the command list.
 */
export const NextAgent: Command = { id: subagentsPlugin.id("next-agent"), title: messages.message("nextAgent"), keys: ["ctrl+space"] };

/** ctrl+p and shift+ctrl+p, pi's own keys for the next and the last model of the chat's list. */
export const NextModel: Command = { id: subagentsPlugin.id("next-model"), title: messages.message("nextModel"), keys: ["ctrl+p"] };
export const LastModel: Command = { id: subagentsPlugin.id("last-model"), title: messages.message("lastModel"), keys: ["ctrl+shift+p"] };

const NOTHING = [] as const;
const CHOICE = ["model", "name"] as const;
const PICKS = ["picks"] as const;
/** How long the notice stands, and one that nobody's press brought. */
const SAID_MS = 3000;
const TOLD_MS = 8000;
const LABEL_MS = 150;
const COPIED_MS = 3000;
/** How long a press waits for the list before it opens without one. */
const LIST_MS = 200;
/** What a chat's name turns to once its model is changed: there is room for it, so nothing moves then. */
const CUSTOM = "(custom)";

/**
 * Whether the two model keys are the chat's: with the focus in a pane that has a message box (a press beside the words
 * leaves it on the pane), and in the command list, which shows them. Anywhere else ctrl+p prints. A narrow window has
 * no panes: there the chat is the whole page.
 */
const inChat = (at: Element | null) =>
  at?.closest("[role='dialog']") != null ||
  document.querySelector("[data-pane-body]") === null ||
  at?.closest("[data-pane-body]")?.querySelector("[data-composer-field]") != null;

function useKeysHere(): boolean {
  const [here, setHere] = useState(false);
  useEffect(() => {
    const look = () => setHere(inChat(document.activeElement));
    // Once the focus has arrived: between two places it is nowhere for a moment.
    const soon = () => queueMicrotask(look);
    look();
    document.addEventListener("focusin", soon);
    document.addEventListener("focusout", soon);
    return () => {
      document.removeEventListener("focusin", soon);
      document.removeEventListener("focusout", soon);
    };
  }, []);
  return here;
}

/** What a start page's own pickers show and set (Pi Roam's `StartChoice`, pc-tenant's patch 0149). */
type StartChoice = {
  readonly place: WorkspaceId;
  readonly model: ModelChoice | null | undefined;
  readonly chooseModel: (choice: ModelChoice) => void;
  readonly location: LocationChoiceOrNull | undefined;
  readonly onSend: (listener: () => (session: SessionId) => void) => () => void;
};
/** The start page around a message box. A Pi Roam that doesn't say has none, and its new chat shows no profile. */
const useStartChoice = (transcript as { useStartChoice?: () => StartChoice | undefined }).useStartChoice ?? (() => undefined);

/** What was picked in a new chat, by the chat its first message made, until that chat keeps it. */
const Handed = plugin("pc.subagents").pageSlot<readonly string[]>("start-picks", { initial: [], stored: { version: 1, schema: arr(str()) } });

/** The folder a chat's agent files are in, and its machine. */
type Place = { readonly machine: MachineId; readonly folder: string };
type Said = { readonly name: string; readonly label: string; readonly said?: string };

/** The chat a message box is for, made or not yet: what it is on, what is offered there, and how a pick gets into it. */
type Chat = {
  readonly key: string;
  /** Where its name is kept (last-name.ts), and what stands there before anything is known. */
  readonly keptAt: string;
  readonly first: string;
  /** "never": this person has no profiles here, known from the first paint; "refused": they turn out not to. */
  readonly without: "never" | "refused" | undefined;
  /** Its row has the chat's figures too. */
  readonly made: boolean;
  readonly workspace: WorkspaceId;
  /** Undefined until it is known. */
  readonly place?: Place;
  /** Its calls may start: all of it is known, and the person may change it. */
  readonly ready: boolean;
  readonly here: { readonly model: ModelChoice | null; readonly name: string | null } | undefined;
  readonly rows: readonly ProviderRows[] | undefined;
  /** The profile picked last, and what changes with each pick. */
  readonly picked: string | undefined;
  readonly picks: string;
  readonly reads: Owned;
  readonly changes: Owned;
  list(context: Context): Promise<{ readonly profiles: readonly Profile[]; readonly refusal?: string }>;
  /** One function until its answer may be another; none while it can't be asked. */
  readonly label: ((now: ModelChoice | null, context: Context) => Promise<Said>) | undefined;
  step(now: ModelChoice | null, back: boolean, context: Context): Promise<{ readonly choice?: ModelChoice; readonly said: string }>;
  setModel(model: ModelChoice, context: Context): Promise<unknown>;
  pick(name: string, context: Context): Promise<unknown>;
};
type Owned = Parameters<typeof useAction>[0];
type Context = Parameters<Parameters<ReturnType<typeof useAction>["run"]>[0]>[0];

const on = (now: ModelChoice | null) => (now === null ? {} : { now });
const NEVER = () => Promise.reject(new Error("not ready"));

type PartProps = { readonly focus: () => void };
type MadeProps = PartProps & { readonly workspace: WorkspaceId; readonly session: SessionId; readonly conversation: ConversationKey };
type StartProps = PartProps & { readonly start: StartChoice; readonly workspace: WorkspaceId };

/** Part of the message box, so it changes the chat the box is for. */
export function ProfilePart({ where: { workspace, session, conversation }, focus }: transcript.ComposerButtonProps) {
  // A phone keeps the main chat's box mounted, hidden, behind a subagent's tab.
  const shown = usePaneShown();
  const start = useStartChoice();
  if (!shown) return null;
  if (session !== undefined && conversation !== undefined) return <MadeChat conversation={conversation} focus={focus} key={`${session}/${conversation}`} session={session} workspace={workspace} />;
  return start === undefined ? null : <StartChat focus={focus} key={start.place} start={start} workspace={workspace} />;
}

const MadeChat = ({ workspace, session, conversation, focus }: MadeProps) => <ProfileCommands chat={useMadeChat(workspace, session, conversation)} focus={focus} />;
const StartChat = ({ start, workspace, focus }: StartProps) => <ProfileCommands chat={useStartChat(start, workspace)} focus={focus} />;

/** Where a chat without a folder works. */
function useThisDevice(workspace: WorkspaceId): MachineId | undefined {
  const devices = useThings(workspace, { kind: ThisDevice });
  return devices.kind === "ready" ? (devices.rows[0]?.thing as MachineId | undefined) : undefined;
}

function useMadeChat(workspace: WorkspaceId, session: SessionId, conversation: ConversationKey): Chat {
  const profiles = useHeld(AgentProfiles, { session }, PICKS);
  const reader = profiles.kind === "ready" ? profiles.held.can.configure : undefined;
  const picked = profiles.kind === "ready" ? profiles.held.data.picks?.find((each) => each.conversation === conversation)?.name : undefined;
  const agent = useSessionAgent(session, NOTHING);
  const configure = agent.kind === "ready" ? agent.held.can.configure : undefined;
  const choice = useHeld(ConversationChoice, { session, conversation }, CHOICE);
  const here = choice.kind === "ready" ? choice.held.data : undefined;
  const offered = useSessionModels(session, "own");
  const rows = offered.kind === "ready" ? offered.rows : undefined;
  // A subagent is offered the types of the chat it began in, so the files are that chat's too.
  const where = useConversationLocation(session, undefined);
  const chosen = where.kind === "ready" ? where.chosen : undefined;
  const device = useThisDevice(workspace);
  const machine = chosen === null ? device : chosen?.machine;
  const { handing, last, lost } = useHandedPicks(session, conversation, here?.name === null, reader, picked);
  const label = useCallback<NonNullable<Chat["label"]>>(
    async (now, ctx) => {
      const answer = await (reader?.label({ conversation, ...on(now) }, ctx) ?? NEVER());
      const said = lost.current;
      lost.current = undefined;
      return said === undefined ? answer : { ...answer, said };
    },
    [reader, conversation, lost],
  );
  return {
    key: `${session}/${conversation}`,
    keptAt: `${session}/${conversation}`,
    // A subagent has no "default"; most are of the type that is built in.
    first: picked ?? last ?? (typeof here?.name === "string" ? "general-purpose" : USUAL),
    without: agent.kind === "ready" && configure === undefined ? "never" : profiles.kind === "unavailable" ? "refused" : undefined,
    made: true,
    workspace,
    ...(machine === undefined ? {} : { place: { machine, folder: chosen?.folder ?? "" } }),
    ready: reader !== undefined && configure !== undefined && rows !== undefined && here !== undefined && !handing,
    here,
    rows,
    // A chat nobody picked for is on "default", also while its model is another ("(custom)"): the CLI steps on from there.
    picked: picked ?? (here?.name === null ? "default" : undefined),
    picks: picked ?? "",
    reads: reader,
    changes: configure,
    list: (ctx) => reader?.list({ conversation }, ctx) ?? NEVER(),
    // Not before the new chat's picks are in: its name would be another for a moment.
    label: reader === undefined || handing ? undefined : label,
    step: (now, back, ctx) => reader?.step({ conversation, back, ...on(now) }, ctx) ?? NEVER(),
    setModel: (model, ctx) => configure?.setModel({ conversation, model }, ctx) ?? NEVER(),
    pick: (name, ctx) => reader?.pick({ conversation, name }, ctx) ?? NEVER(),
  };
}

/** Puts what was picked before the first message into the chat it made, in that order; answers whether it still does, the last of them, and what to say when that wasn't taken. */
function useHandedPicks(
  session: SessionId,
  conversation: ConversationKey,
  main: boolean,
  reader: { pick(asked: { conversation: ConversationKey; name: string }, context: Context): Promise<unknown> } & NonNullable<Owned> | undefined,
  picked: string | undefined,
): { readonly handing: boolean; readonly last: string | undefined; readonly lost: { current: string | undefined } } {
  const [handed] = usePageSlot(Handed, session);
  const host = useHost();
  const { overlap } = useAction(reader);
  const some = handed.length > 0;
  const goes = some && main;
  const lost = useRef<string>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a pick made here is one of these, or the person's own: neither starts them again.
  useEffect(() => {
    if (!goes || reader === undefined) return;
    void (async () => {
      // The person was faster, or another tab.
      for (const name of picked === undefined ? handed : NOTHING) {
        // One that is refused (its file went meanwhile) keeps none after it from the chat.
        const answer = await overlap((ctx) => reader.pick({ conversation, name }, ctx));
        lost.current = answer.kind === "failed" ? lostWords(name, answer.error) : undefined;
      }
      slotOf(host, Handed, session).remove();
    })();
  }, [goes, reader, overlap, host, session, conversation]);
  return { handing: goes, last: handed.at(-1), lost };
}

/** Kept as the start page keeps its own picked model: for this tab, by the place the page is at. */
const START_PICKS = "pc.subagents.start-picks.";
function startPicks(place: string): readonly string[] {
  try {
    const picks: unknown = JSON.parse(sessionStorage.getItem(START_PICKS + place) ?? "[]");
    return Array.isArray(picks) && picks.every((each) => typeof each === "string") ? picks : NOTHING;
  } catch {
    return NOTHING;
  }
}

function useStartChat({ place, model, chooseModel, location, onSend }: StartChoice, workspace: WorkspaceId): Chat {
  const device = useThisDevice(workspace);
  const machine = location === null ? device : location?.kind === "folder" ? location.location.machine : location?.machine;
  // A scratch folder is made with the chat, and empty.
  const folder = location?.kind === "folder" ? location.location.folder : "";
  const hold = useHeld(NewChatProfiles, machine === undefined || location === undefined ? undefined : { workspace, machine, folder }, NOTHING);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const offered = useSessionModels(workspace, "new");
  const rows = offered.kind === "ready" ? offered.rows : undefined;
  const [picks, setPicks] = useState(() => startPicks(place));
  // A press asks with what the last one left, before the page is drawn again.
  const latest = useRef(picks);
  const put = useCallback(
    (next: readonly string[]) => {
      latest.current = next;
      setPicks(next);
      if (next.length === 0) sessionStorage.removeItem(START_PICKS + place);
      else sessionStorage.setItem(START_PICKS + place, JSON.stringify(next));
    },
    [place],
  );
  const host = useHost();
  useEffect(
    () =>
      onSend(() => {
        const sent = latest.current;
        return (session) => {
          if (sent.length > 0) slotOf(host, Handed, session).set(sent);
          put(NOTHING);
        };
      }),
    [onSend, host, put],
  );
  const plain = held?.plain;
  const label = useCallback<NonNullable<Chat["label"]>>(
    async (now, ctx) => {
      if (plain === undefined) return NEVER();
      const asked = latest.current;
      const { name, label, gone } = await plain.label({ picks: [...asked], ...on(now) }, ctx);
      const last = asked.at(-1);
      if (gone === undefined || last === undefined || latest.current !== asked) return { name, label };
      // The folder was changed to one that hasn't it.
      put(NOTHING);
      return { name, label, said: goneWords(last, gone) };
    },
    [plain, put],
  );
  return {
    key: place,
    // The pick is this tab's and goes with the message: another one's name isn't its.
    keptAt: `${place} ${picks.at(-1) ?? ""}`,
    first: picks.at(-1) ?? USUAL,
    without: hold.kind === "unavailable" ? "refused" : undefined,
    made: false,
    workspace,
    ...(machine === undefined || location === undefined ? {} : { place: { machine, folder } }),
    ready: plain !== undefined && rows !== undefined && model !== undefined,
    here: model === undefined ? undefined : { model, name: null },
    rows,
    picked: picks.at(-1) ?? "default",
    picks: picks.join("\n"),
    reads: held,
    changes: held,
    list: (ctx) => plain?.list({}, ctx) ?? NEVER(),
    label: plain === undefined ? undefined : label,
    step: (now, back, ctx) => plain?.step({ picks: [...latest.current], back, ...on(now) }, ctx) ?? NEVER(),
    setModel: async (choice) => chooseModel(choice),
    // The last pick decides, and of the ones before only what a type without a list of models leaves in place.
    pick: async (name) => put(name === "default" ? NOTHING : [...latest.current.filter((each) => each !== name), name]),
  };
}

function ProfileCommands({ chat, focus }: PartProps & { readonly chat: Chat }) {
  const { here, rows, picked, ready } = chat;
  // The list may stay open while the model is changed elsewhere: a pick starts from the one in use then.
  const latest = useRef(here);
  useLayoutEffect(() => {
    latest.current = here;
  }, [here]);
  const reading = useAction(chat.reads);
  const changing = useAction(chat.changes);
  const [notice, setNotice] = useState<{ readonly said: string; readonly ms: number }>();
  const setSaid = (said: string) => setNotice({ said, ms: SAID_MS });
  const keysHere = useKeysHere();
  // One press after the other, as in the CLI: each starts from what the last one left.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = <T,>(step: () => Promise<T>): Promise<T> => {
    const result = queue.current.then(step);
    queue.current = result.catch(() => {});
    return result;
  };
  // A saved file changes what the name stands for, as a pick does.
  const [saves, setSaves] = useState(0);
  const said = useLabel(chat, saves, setNotice);
  const { name: runsAs, label } = said ?? {};
  const [seen] = useState(() => lastName(chat.keptAt));
  const shown = label ?? seen ?? chat.first;
  // The width is the first name's: one that arrives later is cut in it, so the buttons after it never move under a
  // finger. It fits again once this person opens the list or picks here.
  const [fitted, setFitted] = useState(shown);
  const pickedHere = useRef(false);
  const { keptAt, without } = chat;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each answer is kept where it was asked for.
  useEffect(() => {
    if (without === "refused") keepName(keptAt, null);
    if (said === undefined) return;
    keepName(keptAt, said.label);
    if (pickedHere.current) setFitted(said.label);
    pickedHere.current = false;
  }, [said, without]);
  const { files, pending } = useFiles(chat.workspace, chat.place);
  const [edited, setEdited] = useState<Edited>();
  const [settings, setSettings] = useState(false);
  const [defaults, setDefaults] = useState<boolean | "instructions">(false);
  // The settings the name is read from are a copy, made a moment after a save.
  const [closed, setClosed] = useState(0);
  useEffect(() => {
    if (closed === 0) return;
    const timer = setTimeout(() => setSaves((count) => count + 1), COPIED_MS);
    return () => clearTimeout(timer);
  }, [closed]);
  const drafts = useRef(new Map<string, Draft>());
  useEffect(() => {
    if (notice === undefined) return;
    const timer = setTimeout(() => setNotice(undefined), notice.ms);
    return () => clearTimeout(timer);
  }, [notice]);

  const list = () =>
    reading.overlap(async (ctx) => {
      const { profiles, refusal } = await chat.list(ctx);
      if (refusal !== undefined) throw new Error(refusal);
      return profiles;
    });
  const apply = (profile: Profile) =>
    changing.run(async (ctx) => {
      const here = latest.current;
      if (rows === undefined || here === undefined) return;
      const now = here.model;
      const model = target(profile, now, rows);
      if (model !== null && !same(model, now)) await chat.setModel(model, ctx);
      latest.current = { ...here, model };
      // Last, so it never names a profile whose model was refused.
      await chat.pick(profile.name, ctx);
      pickedHere.current = true;
      // The notice lies across the main chat too, so it says when it is a subagent's.
      setSaid(`${here.name === null ? "" : `${here.name} · `}Profile: ${profile.name} (${summary(model, rows)})`);
    });
  const applyNamed = async (words: string) => {
    const answer = await list();
    if (answer.kind !== "done") return answer;
    const profile = profileNamed(answer.value, words.trim());
    if (profile !== undefined) return apply(profile);
    const names = answer.value.map(({ name }) => name).join(", ");
    const unknown = `Unknown or disabled agent type "${words.trim()}"`;
    if (typeof here?.name !== "string") throw new Error(`${unknown}. Available: ${names}`);
    throw new Error(`${unknown}: ${words.trim().toLowerCase() === "default" ? "a subagent has no default profile; " : ""}available: ${names}`);
  };
  // The type a refused press landed on, while the chat's model is the one it had then: the next press steps past
  // it rather than trying it again, as the CLI's cycle does.
  const refused = useRef<{ readonly from: string; readonly step: string } | undefined>(undefined);
  const name = useRef(picked ?? "");
  useLayoutEffect(() => {
    const now = picked ?? runsAs;
    if (now !== undefined) name.current = now;
  }, [picked, runsAs]);
  const step = async () => {
    const answer = await list();
    if (answer.kind !== "done") {
      if (answer.kind === "failed") setSaid(answer.error);
      return;
    }
    const from = name.current;
    const next = nextOf(answer.value, refused.current?.from === from ? refused.current.step : from);
    if (next === undefined) return;
    const outcome = await apply(next);
    if (outcome.kind === "done") name.current = next.name;
    refused.current = outcome.kind === "failed" ? { from, step: next.name } : undefined;
    if (outcome.kind === "failed") setSaid(outcome.error);
  };
  const stepModel = async (back: boolean) => {
    const outcome = await changing.run(async (ctx) => {
      const here = latest.current;
      if (here === undefined) return;
      const { choice, said } = await chat.step(here.model, back, ctx);
      if (choice !== undefined) {
        await chat.setModel(choice, ctx);
        latest.current = { ...here, model: choice };
      }
      setSaid(here.name === null ? said : `${here.name} · ${said}`);
    });
    if (outcome.kind === "failed") setSaid(outcome.error);
  };
  const pick = (profile: Profile) => inTurn(() => apply(profile));
  useCommand(ChooseAgent, ready ? () => ({ page: <ProfilesPage list={list} onPick={pick} /> }) : undefined);
  useCommand(Instructions, files?.defaults === undefined || files.instructions === undefined ? undefined : () => setDefaults("instructions"));
  useCommand(ChooseAgentAs, ready ? (words) => inTurn(() => applyNamed(words)) : undefined);
  useCommand(NextAgent, ready ? () => inTurn(step) : undefined);
  useCommand(NextModel, ready && keysHere ? () => inTurn(() => stepModel(false)) : undefined);
  useCommand(LastModel, ready && keysHere ? () => inTurn(() => stepModel(true)) : undefined);
  return (
    <>
      {seen === null || without === "never" ? null : (
        <ProfileMenu
          current={label !== undefined && label === runsAs ? label : null}
          focus={focus}
          // Each chat's own, so a list still being read for one never opens in the next.
          key={chat.key}
          label={shown}
          fitted={fitted}
          hidden={without === "refused"}
          made={chat.made}
          onOpen={() => setFitted(shown)}
          // With who may change them, or the row that adds one would come late and push the others down.
          list={ready && !pending ? list : undefined}
          onEdit={files === undefined ? undefined : setEdited}
          onDefault={files?.defaults === undefined ? undefined : () => setDefaults(true)}
          hasInstructions={files?.instructions !== undefined}
          onSettings={() => setSettings(true)}
          off={files === undefined ? undefined : () => reading.overlap(files.off)}
          onPick={async (profile) => {
            const outcome = await pick(profile);
            if (outcome.kind === "failed") setSaid(outcome.error);
          }}
          onRefused={setSaid}
          rows={rows ?? NOTHING}
        />
      )}
      {edited === undefined || files === undefined ? null : (
        <ProfileEditor
          drafts={drafts.current}
          edited={edited}
          files={files}
          onClose={() => {
            setEdited(undefined);
            if (!matchMedia("(pointer: coarse)").matches) focus();
          }}
          onSaved={(said, waits) => {
            setSaves((count) => count + 1);
            setNotice({ said, ms: waits ? TOLD_MS : SAID_MS });
          }}
          rows={rows ?? NOTHING}
        />
      )}
      {defaults && files?.defaults !== undefined ? (
        <DefaultSheet
          files={{ ...files, defaults: files.defaults }}
          toInstructions={defaults === "instructions"}
          onClose={() => {
            setDefaults(false);
            setSaves((count) => count + 1);
            setClosed((count) => count + 1);
            if (!matchMedia("(pointer: coarse)").matches) focus();
          }}
          rows={rows ?? NOTHING}
          workspace={chat.workspace}
        />
      ) : null}
      {settings && files !== undefined ? (
        <AgentSettingsSheet
          files={files}
          onClose={() => {
            setSettings(false);
            // The built-in profiles may be hidden now, or back.
            setSaves((count) => count + 1);
            if (!matchMedia("(pointer: coarse)").matches) focus();
          }}
        />
      ) : null}
      {notice === undefined
        ? null
        : createPortal(
            <Notice.Root className={styles.said} live semantic="information">
              <Notice.Title>{notice.said}</Notice.Title>
            </Notice.Root>,
            document.body,
          )}
    </>
  );
}

/** The agent files of that folder, for whoever may change them; undefined for everybody else, and while that is `pending`. */
function useFiles(workspace: WorkspaceId, place: Place | undefined): { readonly files?: FilesHere; readonly pending: boolean } {
  const { machine, folder } = place ?? {};
  const hold = useHeld(AgentFiles, machine === undefined || folder === undefined ? undefined : { workspace, machine, folder }, NOTHING);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const { overlap } = useAction(held);
  const [rules, setRules] = useState<{ readonly of: unknown; readonly may: boolean; readonly readOnlyTools: string; readonly defaults?: boolean; readonly instructions?: boolean }>();
  useEffect(() => {
    if (held === undefined) return;
    let here = true;
    void overlap((ctx) => held.plain.rules({}, ctx)).then((answer) => {
      if (here) setRules(answer.kind === "done" ? { of: held, ...answer.value } : { of: held, may: false, readOnlyTools: "" });
    });
    return () => {
      here = false;
    };
  }, [held, overlap]);
  if (held === undefined) return { pending: place !== undefined && hold.kind === "loading" };
  if (rules?.of !== held) return { pending: true };
  if (!rules.may || machine === undefined) return { pending: false };
  const { plain } = held;
  const defaults = { read: (ctx: Context) => plain.defaults({}, ctx), set: (asked: Parameters<typeof plain.setDefault>[0], ctx: Context) => plain.setDefault(asked, ctx) };
  const instructions = { read: (ctx: Context) => plain.instructions({}, ctx), set: (asked: Parameters<typeof plain.setInstructions>[0], ctx: Context) => plain.setInstructions(asked, ctx) };
  const files: FilesHere = { owned: held, workspace, machine, own: (ctx) => plain.own({}, ctx), ...(rules.defaults ? { defaults } : {}), ...(rules.instructions ? { instructions } : {}), readOnlyTools: rules.readOnlyTools, folder: folder ?? "", where: (name, ctx) => plain.where({ name }, ctx), off: (ctx) => plain.off({}, ctx), open: (asked, ctx) => plain.open(asked, ctx), unsaid: (ctx) => plain.unsaid({}, ctx), settings: (ctx) => plain.settings({}, ctx), set: (asked, ctx) => plain.set(asked, ctx), models: (patterns, ctx) => plain.models({ patterns }, ctx), save: (asked, ctx) => plain.save(asked, ctx) };
  return { files, pending: false };
}

/** Pi's Settings, for the owner: the person's own AGENTS.md, which is on this device whichever chat is open. */
export function PiInstructions() {
  const machine = useThisDevice(PI_WORKSPACE);
  const { files } = useFiles(PI_WORKSPACE, machine === undefined ? undefined : { machine, folder: "" });
  return files?.instructions === undefined ? null : <InstructionsRow files={{ ...files, instructions: files.instructions }} />;
}

type Off = Awaited<ReturnType<FilesHere["off"]>>[number];

type MenuProps = {
  readonly label: string;
  /** The name the button is as wide as. */
  readonly fitted: string;
  /** Keeps the place and shows nothing. */
  readonly hidden: boolean;
  readonly made: boolean;
  readonly onOpen: () => void;
  /** The profile to check; none once the chat left what its profile allows, so a pick of that one puts it back. */
  readonly current: string | null;
  readonly list: (() => Promise<Result<readonly Profile[]>>) | undefined;
  readonly rows: readonly ProviderRows[];
  readonly onPick: (profile: Profile) => void;
  readonly onRefused: (why: string) => void;
  /** Opens a profile's page, or a new one's; none for who may not change them. */
  readonly onEdit: ((edited: Edited) => void) | undefined;
  /** Opens the page of "default", which is no agent file. */
  readonly onDefault: (() => void) | undefined;
  /** That page has the additional instructions too, which its row then says. */
  readonly hasInstructions: boolean;
  /** Opens the settings of /agents, for the same people. */
  readonly onSettings: () => void;
  /** The profiles that are turned off, for whoever may turn them on. */
  readonly off: (() => Promise<Result<readonly Off[]>>) | undefined;
  readonly focus: () => void;
};

/** The closes that put the focus back in the message box, as for the model's and the thinking level's lists beside it. */
const BACK_TO_TEXT: ReadonlySet<DropdownRootChangeEventReason> = new Set<DropdownRootChangeEventReason>(["item-press", "escape-key", "trigger-press"]);

/** The name below the message box and its list: Pi Roam's own dropdown, as the thinking level's beside it. */
function ProfileMenu({ label, fitted, hidden, made, onOpen, current, list, off, rows, onPick, onRefused, onEdit, onDefault, hasInstructions, onSettings, focus }: MenuProps) {
  const { t } = useMessages(settingWords);
  const { t: say } = useMessages(instructionsWords);
  const popup = usePopup();
  // The page that opens takes the focus the list leaves.
  const editing = useRef(false);
  const leaveFor = (open: () => void) => {
    editing.current = true;
    popup.onOpenChange(false);
    open();
  };
  const edit = (edited: Edited) => leaveFor(() => onEdit?.(edited));
  const box = useRef<HTMLDivElement>(null);
  const [profiles, setProfiles] = useState<readonly Profile[]>(NOTHING);
  const [disabled, setDisabled] = useState<readonly Off[]>(NOTHING);
  /** Which press the list is read for; none once it is closed. */
  const press = useRef(0);
  /** "asked": it opened before its rows were there; "unasked": before they could be asked for. */
  const [waiting, setWaiting] = useState<"asked" | "unasked">();
  // Said as it is filled: it would push the rows down later.
  const [topped, setTopped] = useState(false);
  const fill = async (read: NonNullable<typeof list>) => {
    const mine = press.current;
    const [answer, others] = await Promise.all([read(), off?.()]);
    if (press.current !== mine) return;
    setWaiting(undefined);
    if (answer.kind === "failed") onRefused(answer.error);
    if (answer.kind !== "done") return popup.onOpenChange(false);
    setProfiles(answer.value);
    setDisabled(others?.kind === "done" ? others.value : NOTHING);
    setTopped(onEdit !== undefined);
    popup.onOpenChange(true);
  };
  // The files are read at each press, and the list opens with what they say now; when that takes a moment, it opens
  // saying so.
  const open = async () => {
    const mine = ++press.current;
    onOpen();
    editing.current = false;
    if (list !== undefined) {
      const filled = fill(list).then(() => true);
      if (await Promise.race([filled, new Promise<false>((resolve) => setTimeout(() => resolve(false), LIST_MS))])) return;
      if (press.current !== mine) return;
    }
    setWaiting(list === undefined ? "unasked" : "asked");
    popup.onOpenChange(true);
  };
  const askable = waiting === "unasked" && popup.open && list !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, as soon as it can be.
  useEffect(() => {
    if (!askable || list === undefined) return;
    setWaiting("asked");
    void fill(list);
  }, [askable]);
  // A list that opens with its rows puts the focus on the one it is on; filled later, it is put there here.
  const late = useRef(false);
  useEffect(() => {
    if (waiting === undefined && late.current && box.current === document.activeElement) {
      (box.current?.querySelector<HTMLElement>("[role='option'][aria-selected='true']") ?? box.current?.querySelector<HTMLElement>("[role='option']"))?.focus();
    }
    late.current = waiting !== undefined;
  }, [waiting]);
  // Not on a touch screen, where the focus in the text raises the keyboard: there it goes back to the name.
  const toText = () => {
    if (matchMedia("(pointer: coarse)").matches) return false;
    focus();
    return true;
  };
  return (
    <Dropdown.Root
      onOpenChange={(next, { reason }) => {
        if (next) return void open();
        press.current++;
        popup.onOpenChange(false);
        // At once, or a key typed while the list fades lands in it; after the list's own focus on the pressed row.
        if (BACK_TO_TEXT.has(reason)) queueMicrotask(toText);
      }}
      onValueChange={(name) => {
        const profile = profiles.find((each) => each.name === name);
        // The one it is on, picked again, changes nothing, as in the lists beside it.
        if (profile !== undefined && name !== current) onPick(profile);
      }}
      open={popup.open}
      value={current}
    >
      <Dropdown.Trigger aria-label={`Agent profile: ${label}`} className={hidden ? `${styles.profile} ${styles.gone}` : styles.profile} data-made={made} density="compact" variant="ghost">
        <span className={styles.name} data-custom={CUSTOM} data-fitted={fitted}>
          <span>{label}</span>
        </span>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Positioner>
          <Dropdown.Popup
            finalFocus={() => {
              if (editing.current) return false;
              const at = document.activeElement;
              // Something else has the focus by now, or the person selected text: it stays.
              const nowhere = (at === null || at === document.body) && getSelection()?.isCollapsed !== false;
              return nowhere || box.current?.contains(at) ? !toText() : false;
            }}
            className={styles.popup}
            ref={box}
          >
            {waiting === undefined ? null : <p className={styles.waiting}>{t("loading")}</p>}
            <Dropdown.List>
              {(waiting === undefined ? profiles : NOTHING).map((profile) => {
                const { name, from } = profile;
                const open = from !== undefined ? () => edit({ name, from }) : name === "default" && onDefault !== undefined ? () => leaveFor(onDefault) : undefined;
                const item = (
                  <Dropdown.Item className={styles.choice} key={name} value={name}>
                    <Dropdown.ItemText>{name}</Dropdown.ItemText>
                    <span className={styles.model}>
                      {modelWords(profile, rows)}
                      {name === "default" && from === undefined && hasInstructions ? ` · ${say("inRow")}` : null}
                    </span>
                    <Dropdown.ItemIndicator />
                  </Dropdown.Item>
                );
                if (onEdit === undefined) return item;
                return (
                  <div className={styles.editable} key={name} role="presentation">
                    {item}
                    {open === undefined ? (
                      <span className={styles.edit} />
                    ) : (
                      <button aria-label={EDIT.edit(name)} className={styles.edit} data-profile-edit={name} onClick={open} type="button">
                        <EditIcon />
                      </button>
                    )}
                  </div>
                );
              })}
            </Dropdown.List>
            {onEdit === undefined || waiting !== undefined || disabled.length === 0 ? null : (
              <div className={styles.off}>
                {disabled.map(({ name, from }) => (
                  <div className={styles.editable} key={name}>
                    <span>
                      <span>{name}</span> <span>{EDIT.off}</span>
                    </span>
                    <button aria-label={EDIT.edit(name)} className={styles.edit} data-profile-edit={name} onClick={() => edit({ name, from })} type="button">
                      <EditIcon />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {/* Drawn above the list. After it here, or it would take the focus from the profile the chat is on. */}
            {onEdit === undefined || waiting !== undefined || !topped ? null : (
              <div className={styles.top}>
                <button className={styles.add} data-profile-new="" onClick={() => edit({ name: "", from: "new" })} type="button">
                  <AddIcon />
                  <span>{EDIT.add}</span>
                </button>
                <button aria-label={t("settings")} className={styles.edit} data-agent-settings-open="" onClick={() => leaveFor(onSettings)} title={t("settings")} type="button">
                  <SettingsIcon />
                </button>
              </div>
            )}
          </Dropdown.Popup>
        </Dropdown.Positioner>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** The model as the row below the message box names it, or in the file's words when the chat isn't offered it. */
function modelWords({ choice, model, thinking }: Profile, rows: readonly ProviderRows[]): string {
  return (choice && infoOf(choice, rows)?.title) ?? model ?? (thinking === undefined ? "(unchanged)" : `(unchanged), ${thinking}`);
}

/** The chat's name at the message box: asked again when its model or its pick changes, the last one standing meanwhile. */
function useLabel({ label: ask, here, reads, picks }: Chat, saves: number, tell: (notice: { said: string; ms: number }) => void): Said | undefined {
  const [label, setLabel] = useState<Said>();
  const { overlap } = useAction(reads);
  const now = here?.model;
  const { provider, model, thinking } = now ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: a pick and a saved file change the answer, not the question.
  useEffect(() => {
    if (ask === undefined || now === undefined) return;
    let asking = true;
    // A profile sets the model, then its name: one answer for both.
    const timer = setTimeout(async () => {
      const answer = await overlap((ctx) => ask(now, ctx));
      if (answer.kind !== "done") return;
      if (answer.value.said !== undefined) tell({ said: answer.value.said, ms: TOLD_MS });
      if (asking) setLabel(answer.value);
    }, LABEL_MS);
    return () => {
      asking = false;
      clearTimeout(timer);
    };
  }, [ask, overlap, provider, model, thinking, picks, saves]);
  return label;
}

/** The type ctrl+space moves to: the one after `name`, wrapping, else the first (`nextProfile` of the CLI). */
function nextOf(profiles: readonly Profile[], name: string): Profile | undefined {
  return profiles[(profiles.findIndex((each) => each.name === name) + 1) % Math.max(profiles.length, 1)];
}

/** What `profile` puts a chat on that is on `now`; the words of a refusal are the CLI's. */
function target({ name, choice, keepsLevel, thinking, refusal }: Profile, now: ModelChoice | null, rows: readonly ProviderRows[]): ModelChoice | null {
  const no = (why: string) => new Error(`${name}: ${why}; nothing applied`);
  if (refusal !== undefined) throw no(refusal);
  if (choice === undefined) return now === null || thinking === undefined ? now : { ...now, thinking };
  if (infoOf(choice, rows) === undefined) throw no(`this chat has no model ${choice.model}`);
  return keepsLevel && now !== null ? { ...choice, thinking: now.thinking } : choice;
}

function infoOf({ provider, model }: ModelChoice, rows: readonly ProviderRows[]) {
  const row = rows.find((each) => each.provider === provider);
  const info = row?.models.find((each) => each.model === model);
  return row && info && { name: `${row.name}/${model}`, title: info.name, reasoning: info.reasoning };
}

/** "anthropic/opus, high", as the CLI says it. */
function summary(choice: ModelChoice | null, rows: readonly ProviderRows[]): string {
  if (choice === null) return "no model";
  const info = infoOf(choice, rows);
  return `${info?.name ?? choice.model}, ${info?.reasoning === false ? "off" : choice.thinking}`;
}

const same = (a: ModelChoice, b: ModelChoice | null) => a.provider === b?.provider && a.model === b.model && a.thinking === b.thinking;

type PageProps = { readonly list: () => Promise<Result<readonly Profile[]>>; readonly onPick: (profile: Profile) => Promise<unknown> };

/** The menu's page: the types that match the words typed, each with its model; read once, as the page opens. */
function ProfilesPage({ list, onPick }: PageProps) {
  const query = useCommandMenuQuery();
  const [answer, setAnswer] = useState<Result<readonly Profile[]>>();
  useEffect(() => {
    let here = true;
    void list().then((now) => here && setAnswer(now));
    return () => {
      here = false;
    };
  }, [list]);
  if (answer === undefined || answer.kind === "busy") return <CommandGroup title={messages.message("loading")}>{null}</CommandGroup>;
  if (answer.kind === "failed") return <CommandGroup title={messages.message("words", answer.error)}>{null}</CommandGroup>;
  const found = answer.value.filter(({ name }) => rankLabel(query, name) > 0);
  return (
    <CommandGroup title={messages.message(found.length === 0 ? "noAgent" : "agent")}>
      <div className={styles.profiles}>
        {found.map((profile) => (
          <CommandItem
            hint={modelWords(profile, NOTHING)}
            key={profile.name}
            onPick={() => onPick(profile)}
            title={profile.name}
          />
        ))}
      </div>
    </CommandGroup>
  );
}
