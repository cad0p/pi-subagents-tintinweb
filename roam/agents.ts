// The agents of a chat, the ones at work first, then the newest; one started by another agent stands under it.
import { NO_TIME } from "@earendil-works/pi-roam/v1";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import type { AgentNote } from "./contract.ts";

/** `asking`: it goes on once this person has answered its question. `waiting`: its own turn is over, and an agent it started or a timer will wake it. `queued`: it has no place yet, or none again. */
export type AgentState = "asking" | "running" | "waiting" | "queued" | "failed" | "stopped" | "done";

export type AgentLine = {
  readonly row: SubagentRow;
  readonly depth: number;
  readonly state: AgentState;
  /** What it was asked, in the caller's few words; its name where none was kept. */
  readonly title: string;
  /** Its type, left out where the title is its name already. */
  readonly type: string | undefined;
  /** The model it runs on; undefined: its chat's, which needs no word. */
  readonly model: string | undefined;
  /** Since when it runs, waits or rests this time, not since it was first started. */
  readonly since: number;
  /** How long its last run took, once it is over: it stands still, as in the CLI's rows. Undefined where its start isn't known. */
  readonly took: number | undefined;
};

export type AgentCount = { readonly state: "asking" | "running" | "failed" | "waiting" | "done"; readonly count: number };

type RunsOn = { readonly provider: string; readonly model: string };

/**
 * The model of `conversation` where it isn't its chat's: the one a person picked for it, else the one it started on, else
 * that of the agent that started it. A chat nobody picked one for is on its session's. Nothing while that isn't known.
 */
export function otherModel(
  conversation: string,
  rows: Readonly<Record<string, { readonly parent: string; readonly model?: RunsOn | null }>>,
  picked: (conversation: string) => RunsOn | null | undefined,
  sessions: RunsOn | null | undefined,
): { readonly model?: string } {
  const modelOf = (one: string) => picked(one) ?? rows[one]?.model ?? undefined;
  let [chat, own] = [conversation, modelOf(conversation)];
  for (let row = rows[chat]; row !== undefined; row = rows[chat]) {
    chat = row.parent;
    own ??= modelOf(chat);
  }
  const chats = modelOf(chat) ?? sessions;
  return own === undefined || chats == null || (own.provider === chats.provider && own.model === chats.model) ? {} : { model: own.model };
}

/** Which stands first. */
const RANK: Readonly<Record<AgentState, number>> = { asking: 0, running: 1, waiting: 2, queued: 2, failed: 3, stopped: 4, done: 4 };

const LIVE: ReadonlySet<AgentState> = new Set(["asking", "running", "waiting", "queued"]);
export const isLive = ({ state }: AgentLine): boolean => LIVE.has(state);

function ownState({ run, lastActivityAt }: SubagentRow): AgentState {
  switch (run.kind) {
    case "busy":
      return "running";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "idle":
      return lastActivityAt === NO_TIME ? "queued" : "done";
  }
}

/** Every agent not archived, each under the one that started it. `asking`: the conversations with a question for this person. */
export function linesOf(rows: readonly SubagentRow[], notes: readonly AgentNote[], asking: ReadonlySet<string>): readonly AgentLine[] {
  const noteOf = new Map(notes.map((note) => [note.conversation, note]));
  const known = new Set(rows.map((row) => String(row.conversation)));
  const startOf = (row: SubagentRow) => noteOf.get(String(row.conversation))?.startedAt ?? row.lastActivityAt;
  // An agent woken hours after its start counts from now, as in Pi Roam's own list.
  const sinceOf = (row: SubagentRow) =>
    (row.run.kind === "busy" ? row.run.work?.startedAt : undefined) ?? (row.lastActivityAt === NO_TIME ? startOf(row) : row.lastActivityAt);
  const under = new Map<string, SubagentRow[]>();
  for (const row of rows.toSorted((a, b) => startOf(b) - startOf(a))) {
    const parent = noteOf.get(String(row.conversation))?.parent;
    const at = parent !== undefined && known.has(parent) ? parent : "";
    under.set(at, [...(under.get(at) ?? []), row]);
  }
  /** The agents started by `at`, each with its own under it, as one block: the best-ranked block first. */
  const linesUnder = (at: string, depth: number): readonly AgentLine[] => {
    const blocks = (under.get(at) ?? []).map((row): readonly AgentLine[] => {
      const id = String(row.conversation);
      const below = linesUnder(id, depth + 1);
      const { description, type, waits, model, startedAt } = noteOf.get(id) ?? {};
      const kind = ownState(row);
      // A note can be older than the row: it only says more of the state it belongs to.
      const run = kind === "done" && waits === "timer" ? "waiting" : kind === "running" && waits === "place" ? "queued" : kind;
      // The question keeps its turn open, so it reads as running.
      const own = asking.has(id) && (run === "running" || run === "done") ? "asking" : run;
      const state = own === "done" && below.some(isLive) ? "waiting" : own;
      const took = LIVE.has(state) || startedAt === undefined || row.lastActivityAt < startedAt ? undefined : row.lastActivityAt - startedAt;
      return [{ row, depth, state, title: description ?? row.name, type: description === undefined ? undefined : (type ?? row.name), model, since: sinceOf(row), took }, ...below];
    });
    const rankOf = (block: readonly AgentLine[]) => Math.min(...block.map(({ state }) => RANK[state]));
    // `toSorted` keeps the order of equals: the newest first.
    return blocks.toSorted((a, b) => rankOf(a) - rankOf(b)).flat();
  };
  return linesUnder("", 0);
}

/** How many are in each state worth a word, in the rows' order; a queued one waits, a stopped one is done. */
export function countsOf(lines: readonly AgentLine[]): readonly AgentCount[] {
  const count = (...states: readonly AgentState[]) => lines.filter(({ state }) => states.includes(state)).length;
  const counts: readonly AgentCount[] = [
    { state: "asking", count: count("asking") },
    { state: "running", count: count("running") },
    { state: "failed", count: count("failed") },
    { state: "waiting", count: count("waiting", "queued") },
    { state: "done", count: count("done", "stopped") },
  ];
  return counts.filter(({ count }) => count > 0);
}

/**
 * The lines worth a place while agents work: the live ones, and those that ended since the first of these began.
 * None once all are done: Pi Roam's own chip and list keep them.
 */
export function roundOf(lines: readonly AgentLine[]): readonly AgentLine[] {
  const live = lines.filter(isLive);
  if (live.length === 0) return [];
  // One without a time yet says nothing about the round.
  const since = Math.min(...live.map(({ since }) => since).filter((at) => at !== NO_TIME));
  const keep = new Set(live.map(({ row }) => row.conversation));
  return lines.filter(({ row }) => keep.has(row.conversation) || row.lastActivityAt >= since);
}

/** The one `typed` names: exactly, else the only one that differs in case alone, as the CLI's `/agent <type>`. */
export function profileNamed<T extends { readonly name: string }>(profiles: readonly T[], typed: string): T | undefined {
  const exact = profiles.find(({ name }) => name === typed);
  if (exact !== undefined) return exact;
  const folded = profiles.filter(({ name }) => name.toLowerCase() === typed.toLowerCase());
  return folded.length === 1 ? folded[0] : undefined;
}
