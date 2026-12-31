// What else this chat waits for, in the agents' block: rows that other plugins hand over as data (a timer, a heartbeat).
// The one that owns a row fills it, acts on its cross and says why it couldn't; here it is only drawn.
import { IconButton } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { CloseIcon, plugin, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import styles from "./web.module.css";
import { WORDS } from "./words.ts";

/** One row. The rows of one `kind` fold to one count: `name` for one, `names` for more. */
export type Wait = {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly names: string;
  readonly icon: "timer" | "heartbeat";
  readonly title: string;
  /** What happens then, beside the time. */
  readonly note: string;
  /** By this page's clock. */
  readonly dueAt: number;
  /** What the cross does, in words; null: this person may not. */
  readonly cancel: string | null;
  /** A press on the cross is on its way. */
  readonly pending: boolean;
  /** Why the last press on the cross changed nothing. */
  readonly refused: string | null;
};

// Three places every plugin on the page shares, each per "<session>/<conversation>".
const background = plugin("pc.background");
/** The rows, by the plugin that owns them. */
const Rows = background.pageSlot<{ readonly [owner: string]: readonly Wait[] }>("rows", { initial: {} });
/** The row whose cross was pressed, until its owner takes it. */
const Pressed = background.pageSlot<{ readonly owner: string; readonly id: string } | null>("pressed", { initial: null });
/** Whether the rows are drawn here, so that their owner needs no line of its own. */
const Drawn = background.pageSlot<boolean>("drawn", { initial: false });

export type OwnedWait = Wait & { readonly owner: string };

/** A cross whose owner didn't take it by then says so: its plugin is gone from the page, or was just replaced. */
const TAKEN_MS = 2_000;

const MAIN = ["main"] as const;
const NONE: readonly OwnedWait[] = [];

/** Where the session's own chat keeps its rows. */
function usePlace(session: SessionId): string | undefined {
  const agent = useSessionAgent(session, MAIN);
  const main = agent.kind === "ready" ? agent.held.data.main : undefined;
  return main === undefined ? undefined : `${session}/${main}`;
}

/** In each owner's order, the owners by name: a row keeps its place while others come and go. */
export function useWaits(session: SessionId): readonly OwnedWait[] {
  const place = usePlace(session);
  const [rows] = usePageSlot(Rows, place);
  return useMemo(
    () =>
      place === undefined
        ? NONE
        : Object.keys(rows)
            .toSorted()
            .flatMap((owner) => (rows[owner] ?? []).map((wait) => ({ ...wait, owner }))),
    [place, rows],
  );
}

/** Says that the rows are drawn, for as long as the block stands on the page. */
export function DrawsWaits({ session }: { readonly session: SessionId }) {
  const place = usePlace(session);
  const [drawn, setDrawn] = usePageSlot(Drawn, place);
  // With the same chat on the page twice, the one that stays says it again.
  useEffect(() => {
    if (place !== undefined && !drawn) setDrawn(true);
  }, [place, drawn, setDrawn]);
  useEffect(() => (place === undefined ? undefined : () => setDrawn(false)), [place, setDrawn]);
  return null;
}

/** The time until `at`, each second. */
function Left({ at }: { readonly at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className={styles.clock}>{WORDS.left(Math.max(0, Math.ceil((at - now) / 1000)))}</span>;
}

const ICONS: Readonly<Record<Wait["icon"], ReactNode>> = {
  timer: (
    <>
      <circle cx="10" cy="11" r="6.2" />
      <path d="M10 7.6V11l2.2 1.6M8.2 2.4h3.6" />
    </>
  ),
  heartbeat: <path d="M2.5 10.5h3.6l2-5 3.4 9.5 2.2-4.5h3.8" />,
};

function Row({ wait, session }: { readonly wait: OwnedWait; readonly session: SessionId }) {
  const [pressed, setPressed] = usePageSlot(Pressed, usePlace(session));
  const [whole, setWhole] = useState(false);
  const [lost, setLost] = useState(false);
  /** The press made here: with the same chat on the page twice, the other view's is another one. */
  const [own, setOwn] = useState<{ readonly owner: string; readonly id: string }>();
  const { owner, id, cancel, pending, refused } = wait;
  const waiting = own !== undefined && pressed === own;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setPressed(null);
      setLost(true);
    }, TAKEN_MS);
    return () => {
      clearTimeout(timer);
      // Never left behind for a row that comes later.
      setPressed((now) => (now === own ? null : now));
    };
  }, [waiting, setPressed, own]);
  const press = () => {
    setLost(false);
    const made = { owner, id };
    setOwn(made);
    setPressed((now) => now ?? made);
  };
  return (
    <li>
      <div className={styles.item}>
        <button aria-expanded={whole} className={styles.line} data-wait={wait.kind} data-whole={whole} onClick={() => setWhole(!whole)} type="button">
          <svg aria-hidden className={styles.icon} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 20 20">
            {ICONS[wait.icon]}
          </svg>
          <span className={styles.what}>
            <span className={styles.title}>{wait.title}</span>
            <span className={styles.type}>{wait.name}</span>
          </span>
          <span className={styles.doing}>{wait.note}</span>
          <span className={styles.when}>
            <span>
              {WORDS.in} <Left at={wait.dueAt} />
            </span>
          </span>
        </button>
        <Act label={cancel ?? undefined} pending={pending || pressed !== null} onClick={press}>
          <CloseIcon />
        </Act>
      </div>
      <Refused why={refused ?? (lost ? WORDS.couldNotCancel : undefined)} />
    </li>
  );
}

export function WaitRows({ waits, session }: { readonly waits: readonly OwnedWait[]; readonly session: SessionId }) {
  return waits.map((wait) => <Row key={`${wait.owner}/${wait.kind}/${wait.id}`} session={session} wait={wait} />);
}

/** "Timer 24:39 · Heartbeat 4:39"; of several of a kind the next one's time: "3 timers 1:47". */
export function WaitCounts({ waits }: { readonly waits: readonly OwnedWait[] }) {
  const kinds = [...new Set(waits.map(({ kind }) => kind))];
  return kinds.map((kind, at) => {
    const own = waits.filter((wait) => wait.kind === kind);
    const next = own.reduce((first, wait) => (wait.dueAt < first.dueAt ? wait : first));
    return (
      <span key={kind}>
        {at === 0 ? null : WORDS.between}
        {own.length === 1 ? next.name : `${own.length} ${next.names}`} <Left at={next.dueAt} />
      </span>
    );
  });
}

/** The button at the end of a row; without a label its place stays, so the times stand in one column. */
export function Act({ label, pending, onClick, children }: { readonly label: string | undefined; readonly pending: boolean; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <span className={styles.act}>
      {label === undefined ? null : (
        <IconButton aria-label={label} density="compact" disabled={pending} hierarchy="tertiary" onClick={onClick} title={label}>
          {children}
        </IconButton>
      )}
    </span>
  );
}

/** Under its row: why a press on the button changed nothing. */
export function Refused({ why }: { readonly why: string | undefined }) {
  return why === undefined ? null : (
    <p className={styles.refused} role="alert">
      {why}
    </p>
  );
}
