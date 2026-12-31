// The page half's words.
import type { AgentCount, AgentState } from "./agents.ts";
import { subagentsPlugin } from "./plugin.ts";

/** Those the command menu shows, which takes Pi Roam's own messages. */
export const messages = subagentsPlugin.messages({
  en: {
    agent: "Agent profile",
    nextAgent: "Next agent profile",
    nextModel: "Next model",
    lastModel: "Previous model",
    loading: "Loading…",
    noAgent: "No agent type matches",
    words: (text: string) => text,
  },
});

/** A sent message's card. */
export const SENT = {
  to: "To",
  /** Between an agent and the chat it is in. */
  in: "in",
  someone: "another agent",
  chat: "another chat",
  role: "message",
  more: "Show more",
  less: "Show less",
  arrived: "Delivered",
  cut: "This is only the start. The whole message is where it was sent.",
  failed: (why: string | undefined) => (why === undefined ? "Not delivered." : `Not delivered. ${why}`),
  sent: "Sent a message to",
  sending: "Sending a message to",
};

/** The new chat's folder was changed to one that hasn't the profile picked; its model stays. */
export const goneWords = (name: string, why: "no" | "asks") =>
  why === "no"
    ? `This folder has no profile ${name}. The model stays.`
    : `This folder's own agents wait for your yes, which the chat asks for, and there is no other profile ${name}. The model stays.`;

/** The chat the first message made refused the profile picked before it; its model came with the message. */
export const lostWords = (name: string, why: string) => `This chat didn't take the profile ${name}: ${why}`;

/** How many rows stand above the message box before "more". */
export const SHOWN = 4;

export const WORDS = {
  title: "Agents",
  more: (count: number) => `${count} more`,
  fewer: "Show fewer",
  agents: (count: number) => (count === 1 ? "1 agent" : `${count} agents`),
  between: " · ",
  stop: "Stop this agent",
  couldNotStop: (why: string) => `Couldn't stop. ${why}`,
  noAnswer: "No answer yet. Reload the page to see if it stopped.",
  couldNotCancel: "Couldn't cancel. Reload the page.",
  in: "in",
  /** A countdown: "4:39", "1:04:39". */
  left: (seconds: number) => {
    const [hours, minutes, rest] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, String(seconds % 60).padStart(2, "0")];
    return hours === 0 ? `${minutes}:${rest}` : `${hours}:${String(minutes).padStart(2, "0")}:${rest}`;
  },
  runsOn: (model: string) => `runs on ${model}`,
  state: { asking: "Waiting for you", running: "Working", waiting: "Waiting", queued: "Queued", failed: "Failed", stopped: "Stopped", done: "Done" } satisfies Record<AgentState, string>,
  elapsed: (seconds: number) =>
    seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s` : `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`,
};

export const countWords = ({ state, count }: AgentCount): string => `${count} ${state === "asking" ? "waiting for you" : state === "running" ? "working" : state}`;

type Step = { readonly kind: "thinking" | "compacting" | "working" } | { readonly kind: "tools"; readonly names: readonly string[] };

const TOOLS: Readonly<Record<string, string>> = {
  bash: "Running a command",
  read: "Reading",
  edit: "Editing",
  write: "Writing",
  codemode: "Running a script",
  Agent: "Starting an agent",
};

export function stepWords(step: Step | undefined): string {
  if (step === undefined || step.kind === "working") return "Working";
  if (step.kind === "thinking") return "Thinking";
  if (step.kind === "compacting") return "Compacting";
  const [first] = step.names;
  return first === undefined ? "Working" : (TOOLS[first] ?? first);
}
