// /agent of the pi CLI: puts the chat on an agent type's model and thinking level (AgentProfiles in contract.ts). In a
// subagent's tab it is the subagent's that changes, as in the CLI's child view.
import { Notice } from "@earendil-works/elanor-react";
import { type SessionId, str } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { type Command, createPortal, type Result, SmartToyIcon, useAction, useCommand, useHeld } from "@earendil-works/pi-roam/v1/web";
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

const NOTHING = [] as const;
const CHOICE = ["model", "name"] as const;
/** How long the notice stands. */
const SAID_MS = 3000;

/** Part of the message box, so it changes the chat the box is for. */
export function ProfilePart({ where: { session, conversation } }: ComposerButtonProps) {
  // A phone keeps the main chat's box mounted, hidden, behind a subagent's tab.
  const shown = usePaneShown();
  return !shown || session === undefined || conversation === undefined ? null : <ProfileCommands conversation={conversation} session={session} />;
}

function ProfileCommands({ session, conversation }: { readonly session: SessionId; readonly conversation: ConversationKey }) {
  const profiles = useHeld(AgentProfiles, { session }, NOTHING);
  const reader = profiles.kind === "ready" ? profiles.held.can.configure : undefined;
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
  const refused = useRef<{ readonly from: ModelChoice | null; readonly step: string } | undefined>(undefined);
  const step = async () => {
    const answer = await list();
    if (answer.kind !== "done") {
      if (answer.kind === "failed") setSaid(answer.error);
      return;
    }
    const now = latest.current?.model ?? null;
    const next = nextOf(answer.value, now, refused.current);
    if (next === undefined) return;
    const outcome = await apply(next);
    refused.current = outcome.kind === "failed" ? { from: now, step: next.name } : undefined;
    if (outcome.kind === "failed") setSaid(outcome.error);
  };
  useCommand(ChooseAgent, ready ? () => ({ page: <ProfilesPage list={list} onPick={apply} /> }) : undefined);
  useCommand(ChooseAgentAs, ready ? applyNamed : undefined);
  useCommand(NextAgent, ready ? step : undefined);
  return said === undefined
    ? null
    : createPortal(
        <Notice.Root className={styles.said} live semantic="information">
          <Notice.Title>{said}</Notice.Title>
        </Notice.Root>,
        document.body,
      );
}

/** Whether two model choices are the same model: the provider and its name, the level aside. */
const sameModel = (a: ModelChoice | null, b: ModelChoice | null) => a?.provider === b?.provider && a?.model === b?.model;

/**
 * The type ctrl+space moves to: the one after the chat's, wrapping, else the first. `refused` names the type the last
 * press was refused at and the model the chat had then: while it still has it, the press moves past that one.
 */
function nextOf(
  profiles: readonly Profile[],
  now: ModelChoice | null,
  refused: { readonly from: ModelChoice | null; readonly step: string } | undefined,
): Profile | undefined {
  if (profiles.length === 0) return undefined;
  const on = profiles.findIndex(({ choice }) => choice !== undefined && sameModel(choice, now));
  const stepped = refused !== undefined && sameModel(refused.from, now) ? profiles.findIndex(({ name }) => name === refused.step) : -1;
  return profiles[((stepped === -1 ? on : stepped) + 1) % profiles.length];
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
  return row && info && { name: `${row.name}/${model}`, reasoning: info.reasoning };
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
            hint={profile.model ?? (profile.thinking === undefined ? "(unchanged)" : `(unchanged), ${profile.thinking}`)}
            key={profile.name}
            onPick={() => onPick(profile)}
            title={profile.name}
          />
        ))}
      </div>
    </CommandGroup>
  );
}
