// /agent of the pi CLI: puts the chat on an agent type's model and thinking level (AgentProfiles in contract.ts), its name on
// the row below the message box, before the model it decides, and ctrl+p through the type's own models. In a subagent's tab it is the subagent's that
// changes, as in the CLI's child view. What the name and the next model are is the worker's to say, by the CLI's rules.
import { Dropdown, type DropdownRootChangeEventReason, Notice } from "@earendil-works/elanor-react";
import { type SessionId, str } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { type Access, type Command, createPortal, type Result, SmartToyIcon, useAction, useCommand, useHeld, usePopup } from "@earendil-works/pi-roam/v1/web";
import { CommandGroup, CommandItem, useCommandMenuQuery } from "@earendil-works/pi-roam/v1/web/commands";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { profileNamed } from "./agents.ts";
import { AgentProfiles, type Profile } from "./contract.ts";
import { subagentsPlugin } from "./plugin.ts";
import styles from "./web.module.css";
import { messages } from "./words.ts";

/** A page of the agent types. */
export const ChooseAgent: Command = { id: subagentsPlugin.id("agent"), title: messages.message("agent"), icon: SmartToyIcon };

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
/** How long the notice stands. */
const SAID_MS = 3000;
const LABEL_MS = 150;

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

/** Part of the message box, so it changes the chat the box is for. */
export function ProfilePart({ where: { session, conversation }, focus }: ComposerButtonProps) {
  // A phone keeps the main chat's box mounted, hidden, behind a subagent's tab.
  const shown = usePaneShown();
  return !shown || session === undefined || conversation === undefined ? null : <ProfileCommands conversation={conversation} focus={focus} session={session} />;
}

type ChatProps = { readonly session: SessionId; readonly conversation: ConversationKey; readonly focus: () => void };

function ProfileCommands({ session, conversation, focus }: ChatProps) {
  const profiles = useHeld(AgentProfiles, { session }, PICKS);
  const reader = profiles.kind === "ready" ? profiles.held.can.configure : undefined;
  const picked = profiles.kind === "ready" ? profiles.held.data.picks?.find((each) => each.conversation === conversation)?.name : undefined;
  const agent = useSessionAgent(session, NOTHING);
  const configure = agent.kind === "ready" ? agent.held.can.configure : undefined;
  const choice = useHeld(ConversationChoice, { session, conversation }, CHOICE);
  const here = choice.kind === "ready" ? choice.held.data : undefined;
  // The list may stay open while the model is changed elsewhere: a pick starts from the one in use then.
  const latest = useRef(here);
  useLayoutEffect(() => {
    latest.current = here;
  }, [here]);
  const offered = useSessionModels(session, "own");
  const rows = offered.kind === "ready" ? offered.rows : undefined;
  const reading = useAction(reader);
  const changing = useAction(configure);
  const [said, setSaid] = useState<string>();
  const keysHere = useKeysHere();
  // One press after the other, as in the CLI: each starts from what the last one left.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = <T,>(step: () => Promise<T>): Promise<T> => {
    const result = queue.current.then(step);
    queue.current = result.catch(() => {});
    return result;
  };
  const { name: runsAs, label } = useLabel(reader, conversation, here === undefined ? undefined : here.model, picked) ?? {};
  useEffect(() => {
    if (said === undefined) return;
    const timer = setTimeout(() => setSaid(undefined), SAID_MS);
    return () => clearTimeout(timer);
  }, [said]);

  const ready = reader !== undefined && configure !== undefined && rows !== undefined && here !== undefined;
  const list = () =>
    reading.overlap(async (ctx) => {
      if (reader === undefined) return [];
      const { profiles, refusal } = await reader.list({ conversation }, ctx);
      if (refusal !== undefined) throw new Error(refusal);
      return profiles;
    });
  const apply = (profile: Profile) =>
    changing.run(async (ctx) => {
      const here = latest.current;
      if (configure === undefined || rows === undefined || here === undefined) return;
      const now = here.model;
      const model = target(profile, now, rows);
      if (model !== null && !same(model, now)) await configure.setModel({ conversation, model }, ctx);
      latest.current = { ...here, model };
      // Last, so it never names a profile whose model was refused.
      await reader?.pick({ conversation, name: profile.name }, ctx);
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
      if (configure === undefined || reader === undefined || here === undefined) return;
      const { choice, said } = await reader.step({ conversation, back, ...(here.model === null ? {} : { now: here.model }) }, ctx);
      if (choice !== undefined) {
        await configure.setModel({ conversation, model: choice }, ctx);
        latest.current = { ...here, model: choice };
      }
      setSaid(here.name === null ? said : `${here.name} · ${said}`);
    });
    if (outcome.kind === "failed") setSaid(outcome.error);
  };
  const pick = (profile: Profile) => inTurn(() => apply(profile));
  useCommand(ChooseAgent, ready ? () => ({ page: <ProfilesPage list={list} onPick={pick} /> }) : undefined);
  useCommand(ChooseAgentAs, ready ? (words) => inTurn(() => applyNamed(words)) : undefined);
  useCommand(NextAgent, ready ? () => inTurn(step) : undefined);
  useCommand(NextModel, ready && keysHere ? () => inTurn(() => stepModel(false)) : undefined);
  useCommand(LastModel, ready && keysHere ? () => inTurn(() => stepModel(true)) : undefined);
  return (
    <>
      {label ? (
        <ProfileMenu
          current={label === runsAs ? label : null}
          focus={focus}
          // Each chat's own, so a list still being read for one never opens in the next.
          key={`${session}/${conversation}`}
          label={label}
          list={ready ? list : undefined}
          onPick={async (profile) => {
            const outcome = await pick(profile);
            if (outcome.kind === "failed") setSaid(outcome.error);
          }}
          onRefused={setSaid}
          rows={rows ?? NOTHING}
        />
      ) : null}
      {said === undefined
        ? null
        : createPortal(
            <Notice.Root className={styles.said} live semantic="information">
              <Notice.Title>{said}</Notice.Title>
            </Notice.Root>,
            document.body,
          )}
    </>
  );
}

type MenuProps = {
  readonly label: string;
  /** The profile to check; none once the chat left what its profile allows, so a pick of that one puts it back. */
  readonly current: string | null;
  readonly list: (() => Promise<Result<readonly Profile[]>>) | undefined;
  readonly rows: readonly ProviderRows[];
  readonly onPick: (profile: Profile) => void;
  readonly onRefused: (why: string) => void;
  readonly focus: () => void;
};

/** The closes that put the focus back in the message box, as for the model's and the thinking level's lists beside it. */
const BACK_TO_TEXT: ReadonlySet<DropdownRootChangeEventReason> = new Set<DropdownRootChangeEventReason>(["item-press", "escape-key", "trigger-press"]);

/** The name below the message box and its list: Pi Roam's own dropdown, as the thinking level's beside it. */
function ProfileMenu({ label, current, list, rows, onPick, onRefused, focus }: MenuProps) {
  const popup = usePopup();
  const box = useRef<HTMLDivElement>(null);
  const [profiles, setProfiles] = useState<readonly Profile[]>(NOTHING);
  // The files are read at each press, and the list opens with what they say now.
  const open = async () => {
    const answer = await list?.();
    if (answer?.kind === "failed") onRefused(answer.error);
    if (answer?.kind !== "done") return;
    setProfiles(answer.value);
    popup.onOpenChange(true);
  };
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
      <Dropdown.Trigger aria-label={`Agent profile: ${label}`} className={styles.profile} density="compact" disabled={list === undefined} variant="ghost">
        <span>{label}</span>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Positioner>
          <Dropdown.Popup
            finalFocus={() => {
              const at = document.activeElement;
              // Something else has the focus by now, or the person selected text: it stays.
              const nowhere = (at === null || at === document.body) && getSelection()?.isCollapsed !== false;
              return nowhere || box.current?.contains(at) ? !toText() : false;
            }}
            ref={box}
          >
            <Dropdown.List>
              {profiles.map((profile) => (
                <Dropdown.Item className={styles.choice} key={profile.name} value={profile.name}>
                  <Dropdown.ItemText>{profile.name}</Dropdown.ItemText>
                  <span className={styles.model}>{modelWords(profile, rows)}</span>
                  <Dropdown.ItemIndicator />
                </Dropdown.Item>
              ))}
            </Dropdown.List>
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
function useLabel(
  reader: Access<typeof AgentProfiles, "configure"> | undefined,
  conversation: ConversationKey,
  now: ModelChoice | null | undefined,
  picked: string | undefined,
): { readonly name: string; readonly label: string } | undefined {
  const [label, setLabel] = useState<{ readonly name: string; readonly label: string }>();
  const { overlap } = useAction(reader);
  const { provider, model, thinking } = now ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: a pick changes the answer, not the question.
  useEffect(() => {
    if (reader === undefined || now === undefined) return;
    let asking = true;
    // A profile sets the model, then its name: one answer for both.
    const timer = setTimeout(async () => {
      const answer = await overlap((ctx) => reader.label({ conversation, ...(now === null ? {} : { now }) }, ctx));
      if (asking && answer.kind === "done") setLabel(answer.value);
    }, LABEL_MS);
    return () => {
      asking = false;
      clearTimeout(timer);
    };
  }, [reader, overlap, conversation, provider, model, thinking, picked]);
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
