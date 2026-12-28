// The page half: the open chat's agents above its message box while they work, as in the CLI (Pier, 2026-12-24). Both
// places are component names that pc-tenant's Pi Roam patch 0046 renders: the rows above the message box, and, folded,
// one line where Pi Roam's own chip stands.
import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import { bool, defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import { Components, command, componentOf, KeyboardArrowDownIcon, plugin, useHeld, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { SessionMark, TimeAgo, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { composerPart, useOpenConversation, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, useEffect, useMemo, useState } from "react";
import { type AgentLine, countsOf, isLive, linesOf, roundOf } from "./agents.ts";
import { AgentNotes } from "./contract.ts";
import { ChooseAgent, ChooseAgentAs, ProfilePart } from "./profiles.tsx";
import styles from "./web.module.css";
import { countWords, messages, SHOWN, stepWords, WORDS } from "./words.ts";

const web = plugin("pc.subagents");
/** Rendered by patch 0046 between the chip's line and the message box. */
const Strip = web.component<{ readonly session: SessionId }>("strip");
/** Rendered by patch 0046 before Pi Roam's own chip, which it stands in for while folded. */
const Folded = web.component<{ readonly session: SessionId }>("folded");

/** Whether the person folded the block: one choice for all their chats, kept in this browser. */
const Hidden = web.pageSlot<boolean>("hidden", { initial: false, stored: { version: 1, schema: bool() } });

const AGENTS = ["subagents"] as const;
const NOTES = ["notes"] as const;

/** The agents of this round, none once all are done. */
function useRound(session: SessionId): readonly AgentLine[] {
  const agent = useSessionAgent(session, AGENTS);
  const rows = agent.kind === "ready" ? agent.held.data.subagents.rows : undefined;
  const some = rows !== undefined && rows.length > 0;
  const notes = useHeld(AgentNotes, some ? { session } : undefined, NOTES);
  const told = notes.kind === "ready" ? notes.held.data.notes : undefined;
  return useMemo(() => (rows === undefined ? [] : roundOf(linesOf(rows, told ?? []))), [rows, told]);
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

/** A press replaces the button by its counterpart, which takes the focus. */
let pressed = false;
const takeFocus = (button: HTMLElement | null) => {
  if (button === null || !pressed) return;
  pressed = false;
  button.focus();
};

/** The button that folds the block and opens it again. */
function FoldButton({ hidden, onClick }: { readonly hidden: boolean; readonly onClick: () => void }) {
  const label = hidden ? WORDS.show : WORDS.hide;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        ref={takeFocus}
        render={
          <IconButton
            aria-expanded={!hidden}
            aria-label={label}
            className={styles.foldButton}
            hierarchy="tertiary"
            onClick={() => {
              pressed = true;
              onClick();
            }}
          >
            <KeyboardArrowDownIcon className={hidden ? styles.up : undefined} />
          </IconButton>
        }
      />
      <Tooltip.Portal>
        <Tooltip.Positioner side="top">
          <Tooltip.Popup>{label}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function StripView({ session }: { readonly session: SessionId }) {
  const open = useOpenConversation();
  const lines = useRound(session);
  const [hidden, setHidden] = usePageSlot(Hidden);
  const [all, setAll] = useState(false);
  if (open === undefined || hidden || lines.length === 0) return null;
  const more = lines.length - SHOWN;
  const shown = all ? lines : lines.slice(0, SHOWN);
  return (
    <div className={styles.strip} data-pc-agents="strip">
      <ul aria-label={WORDS.title} className={styles.rows}>
        {shown.map((line) => (
          <li key={line.row.conversation}>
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
            </button>
          </li>
        ))}
      </ul>
      {more > 0 ? (
        <button aria-expanded={all} className={styles.more} onClick={() => setAll(!all)} type="button">
          {all ? WORDS.fewer : WORDS.more(more)}
        </button>
      ) : null}
      <FoldButton hidden={false} onClick={() => setHidden(true)} />
    </div>
  );
}

/** `data-subagents-bar`: Pi Roam's own line makes room for what carries it (coding.module.css). */
function FoldedView({ session }: { readonly session: SessionId }) {
  const open = useOpenConversation();
  const lines = useRound(session);
  const [hidden, setHidden] = usePageSlot(Hidden);
  if (open === undefined || !hidden || lines.length === 0) return null;
  const [first, ...rest] = countsOf(lines);
  return (
    <div className={styles.folded} data-pc-agents="folded" data-subagents-bar="">
      <span className={styles.counts}>
        {WORDS.title}:{first === undefined ? null : <Count count={first} />}
        {rest.map((count) => (
          <span key={count.state}>
            ,<Count count={count} />
          </span>
        ))}
      </span>
      <FoldButton hidden onClick={() => setHidden(false)} />
    </div>
  );
}

function Count({ count }: { readonly count: ReturnType<typeof countsOf>[number] }) {
  return <span data-state={count.state}> {countWords(count)}</span>;
}

const indent = (depth: number) => ({ "--agent-depth": depth }) as CSSProperties;

export default defineFacet((_host, self) => {
  self.contribute(Components, [componentOf(Strip, StripView), componentOf(Folded, FoldedView)]);
  self.contribute(Translations, messages.translations);
  command(self, ChooseAgent);
  command(self, ChooseAgentAs);
  composerPart(self, { slot: "below", part: web.id("profile"), component: ProfilePart });
});
