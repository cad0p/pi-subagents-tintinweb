// The page half: the open chat's agents above its message box while they work, as in the CLI. Both
// places are component names that a piercloud's Pi Roam renders (its patch 0046; elsewhere they are never drawn): the rows above the message box, and
// their title line, where Pi Roam's own chip stands.
import { bool, defineFacet, RequestInbox, type RequestId, type SessionId, Translations, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { BuildIcon, Components, command, componentOf, InboxIcon, KeyboardArrowDownIcon, PiSettings, plugin, StopCircleIcon, useAction, useHeld, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { mentionType } from "@earendil-works/pi-roam/v1/web/mentions";
import { SessionMark, TimeAgo, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { composerPart, useOpenConversation, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { type AgentLine, countsOf, isLive, linesOf, roundOf } from "./agents.ts";
import { AgentNotes } from "./contract.ts";
import { costFigure } from "./cost-figure.tsx";
import { ExplainSettings } from "./explain-settings.ts";
import { ChooseAgent, ChooseAgentAs, Instructions, LastModel, NextAgent, NextModel, PiInstructions, ProfilePart } from "./profiles.tsx";
import { folderPath } from "./folder-path.tsx";
import { messageRows } from "./message-row.tsx";
import { ownSettings } from "./settings.tsx";
import { Act, DrawsWaits, Refused, useWaits, WaitCounts, WaitRows } from "./waits.tsx";
import styles from "./web.module.css";
import { settingWords } from "./agent-settings-words.ts";
import { defaultWords } from "./default-settings-words.ts";
import { instructionsWords } from "./instructions-words.ts";
import { fieldWords } from "./profile-fields-words.ts";
import { sentWords } from "./sent-words.ts";
import { settingsTabs } from "./settings-tabs-words.ts";
import { countWords, messages, SHOWN, stepWords, WORDS } from "./words.ts";

const web = plugin("pc.subagents");
/** Rendered by patch 0046 between the chip's line and the message box. */
const Strip = web.component<{ readonly session: SessionId }>("strip");
/** Rendered by patch 0046 before Pi Roam's own chip, which it stands in for while agents work; "folded" is the patch's name. */
const Title = web.component<{ readonly session: SessionId }>("folded");

/** Whether the person folded the block: one choice for all their chats, kept in this browser. */
const Hidden = web.pageSlot<boolean>("hidden", { initial: false, stored: { version: 1, schema: bool() } });

const AGENTS = ["subagents"] as const;
const NOTES = ["notes"] as const;
const REVISION = ["revision"] as const;
const NOTHING = [] as const;
const NOBODY: ReadonlySet<string> = new Set();

/** The conversations of this chat with a question in this person's Inbox, read again whenever the Inbox changes. */
function useAsking(session: SessionId, some: boolean): ReadonlySet<string> {
  const inbox = useHeld(RequestInbox, some ? {} : undefined, REVISION);
  const held = inbox.kind === "ready" ? inbox.held : undefined;
  const revision = held?.data.revision;
  const { overlap } = useAction(held);
  const [asking, setAsking] = useState(NOBODY);
  useEffect(() => {
    if (held === undefined) return;
    let active = true;
    // Not in the effect itself: a call may answer at once.
    queueMicrotask(async () => {
      const found = new Set<string>();
      let after: RequestId | undefined;
      do {
        if (!active) return;
        const cursor = { limit: 100, ...(after === undefined ? {} : { after }) };
        const reply = await overlap((ctx) => held.plain.actionablePage(cursor, ctx));
        if (reply.kind !== "done") return;
        for (const { conversation } of reply.value.rows) if (conversation?.session === session) found.add(conversation.key);
        after = reply.value.next;
      } while (after !== undefined);
      if (active) setAsking(found);
    });
    return () => {
      active = false;
    };
  }, [held, revision, overlap, session]);
  return some ? asking : NOBODY;
}

/** The agents of this round, none once all are done. */
function useRound(session: SessionId): readonly AgentLine[] {
  const agent = useSessionAgent(session, AGENTS);
  const rows = agent.kind === "ready" ? agent.held.data.subagents.rows : undefined;
  const some = rows !== undefined && rows.length > 0;
  const notes = useHeld(AgentNotes, some ? { session } : undefined, NOTES);
  const told = notes.kind === "ready" ? notes.held.data.notes : undefined;
  const asking = useAsking(session, some);
  return useMemo(() => (rows === undefined ? [] : roundOf(linesOf(rows, told ?? [], asking))), [rows, told, asking]);
}

/** Time since `from`, each second. */
function Elapsed({ from }: { readonly from: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden>{WORDS.elapsed(Math.max(0, Math.floor((now - from) / 1000)))}</span>;
}

function Mark({ line }: { readonly line: AgentLine }) {
  const { state, row } = line;
  if (state === "failed") return <SessionMark status="failed" reason={row.run.kind === "failed" ? row.run.reason : undefined} />;
  if (state === "asking") return <InboxIcon aria-hidden className={styles.asks} />;
  return <WorkingMark working={state === "running"} />;
}

/** What it does now, or how it ended. */
function doing({ state, row }: AgentLine): string {
  return state === "running" && row.run.kind === "busy" ? stepWords(row.run.work?.step) : WORDS.state[state];
}

function When({ line }: { readonly line: AgentLine }) {
  if (line.state === "queued") return null;
  return isLive(line) ? <Elapsed from={line.since} /> : <TimeAgo at={line.row.lastActivityAt} />;
}

function StripView({ session }: { readonly session: SessionId }) {
  return (
    <>
      <DrawsWaits session={session} />
      <Block session={session} />
    </>
  );
}

function Block({ session }: { readonly session: SessionId }) {
  const open = useOpenConversation();
  const lines = useRound(session);
  const waits = useWaits(session);
  const [hidden] = usePageSlot(Hidden);
  const [all, setAll] = useState(false);
  if (open === undefined || hidden || (lines.length === 0 && waits.length === 0)) return null;
  const more = lines.length - SHOWN;
  const shown = all ? lines : lines.slice(0, SHOWN);
  return (
    <div className={styles.strip} data-pc-agents="strip">
      <ul aria-label={WORDS.title} className={styles.rows}>
        {shown.map((line) => (
          <Stoppable key={line.row.conversation} line={line} session={session}>
            <button className={styles.line} data-state={line.state} onClick={() => open(line.row.conversation)} style={indent(line.depth)} type="button">
              <Mark line={line} />
              <span className={styles.what}>
                <span className={styles.title}>{line.title}</span>
                {line.type === undefined ? null : <span className={styles.type}>{line.type}</span>}
              </span>
              <span className={styles.doing}>{doing(line)}</span>
              <span className={styles.when}>
                <When line={line} />
              </span>
              {line.model === undefined ? null : <span className={styles.why}>{WORDS.runsOn(line.model)}</span>}
            </button>
          </Stoppable>
        ))}
        <WaitRows session={session} waits={waits} />
      </ul>
      {more > 0 ? (
        <button aria-expanded={all} className={styles.more} onClick={() => setAll(!all)} type="button">
          {all ? WORDS.fewer : WORDS.more(more)}
        </button>
      ) : null}
    </div>
  );
}

/** A Stop with no answer after this long is called off and says so: while its worker is replaced a call can wait for good. */
const ANSWER_MS = 10_000;

/** An agent's row with the Stop of its own message box, while it runs and this person may. */
function Stoppable({ line, session, children }: { readonly line: AgentLine; readonly session: SessionId; readonly children: ReactNode }) {
  const { conversation, run } = line.row;
  const hold = useHeld(AgentConversation, run.kind === "busy" ? { session, conversation } : undefined, NOTHING);
  const stop = hold.kind === "ready" ? hold.held.can.stop : undefined;
  const { overlap } = useAction(stop);
  const [press, setPress] = useState<{ readonly why?: string }>();
  const onStop = async () => {
    if (stop === undefined) return;
    setPress({});
    const late = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      overlap((ctx) => stop.abort(withAbortSignal(late.signal, ctx))),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ANSWER_MS);
      }),
    ]);
    clearTimeout(timer);
    if (result === undefined) late.abort();
    setPress(result?.kind === "done" ? undefined : { why: result === undefined ? WORDS.noAnswer : WORDS.couldNotStop(result.error) });
  };
  return (
    <li>
      <div className={styles.item}>
        {children}
        <Act label={stop === undefined ? undefined : WORDS.stop} pending={press !== undefined && press.why === undefined} onClick={() => void onStop()}>
          <StopCircleIcon />
        </Act>
      </div>
      <Refused why={stop === undefined ? undefined : press?.why} />
    </li>
  );
}

/**
 * The title line, the same words and place whether the rows are shown or folded; a press anywhere on it does either.
 * `data-subagents-bar`: Pi Roam's own line makes room for what carries it (coding.module.css).
 */
function TitleView({ session }: { readonly session: SessionId }) {
  const open = useOpenConversation();
  const lines = useRound(session);
  const [hidden, setHidden] = usePageSlot(Hidden);
  const waits = useWaits(session);
  if (open === undefined || (lines.length === 0 && waits.length === 0)) return null;
  return (
    <div className={styles.heading} data-agents={lines.length > 0} data-pc-agents="title" data-subagents-bar="">
      <button aria-expanded={!hidden} className={styles.fold} onClick={() => setHidden(!hidden)} type="button">
        <KeyboardArrowDownIcon aria-hidden className={hidden ? styles.folded : undefined} />
        <span className={styles.counts}>
          <AgentCounts lines={lines} short={waits.length > 0} />
          {lines.length > 0 && waits.length > 0 ? WORDS.between : null}
          <WaitCounts waits={waits} />
        </span>
      </button>
    </div>
  );
}

/** "Agents: 2 working, 1 done". `short`, beside a timer: "3 agents, 1 failed", only the states that ask for the eye. */
function AgentCounts({ lines, short }: { readonly lines: readonly AgentLine[]; readonly short: boolean }) {
  if (lines.length === 0) return null;
  const counts = countsOf(lines).filter(({ state }) => !short || state === "asking" || state === "failed");
  return (
    <>
      {short ? WORDS.agents(lines.length) : `${WORDS.title}:`}
      {counts.map((count, at) => (
        <span key={count.state}>
          {short || at > 0 ? "," : null}
          <Count count={count} />
        </span>
      ))}
    </>
  );
}

function Count({ count }: { readonly count: ReturnType<typeof countsOf>[number] }) {
  return <span data-state={count.state}> {countWords(count)}</span>;
}

const indent = (depth: number) => ({ "--agent-depth": depth }) as CSSProperties;

export default defineFacet((_host, self) => {
  self.contribute(Components, [componentOf(Strip, StripView), componentOf(Title, TitleView), costFigure, folderPath]);
  self.contribute(Translations, [...messages.translations, ...settingsTabs.translations, ...fieldWords.translations, ...settingWords.translations, ...defaultWords.translations, ...instructionsWords.translations, ...sentWords.translations]);
  messageRows(self);
  // Once and with all of them: Pi Roam refuses a page half that contributes to one registry twice.
  self.contribute(PiSettings, [...ownSettings, { slot: "things", part: web.id("instructions"), order: 5, component: PiInstructions }]);
  mentionType(self, ExplainSettings, { title: settingsTabs.message("ask"), icon: BuildIcon });
  command(self, ChooseAgent);
  command(self, ChooseAgentAs);
  command(self, Instructions);
  command(self, NextAgent);
  command(self, NextModel);
  command(self, LastModel);
  composerPart(self, { slot: "footer", part: web.id("profile"), component: ProfilePart });
});
