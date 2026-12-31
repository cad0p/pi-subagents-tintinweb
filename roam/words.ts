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

/** A list of models one goes on with. */
export const LIST = {
  which: "Which models",
  kinds: { own: "A list of its own", settings: "As in your settings", none: "None" },
  everyModel: "Your settings have no list, so every model.",
  noneMeans: "It stays on its model.",
  all: (provider: string) => `All ${provider} accounts`,
  allNow: (provider: string, count: number) => `All ${provider} accounts, ${count} now`,
  allMeans: (now: string) => (now === "" ? "Also accounts you add later." : `Also accounts you add later. Now: ${now}.`),
  noAccount: "No account chosen",
  hasNot: "Doesn't have this model",
  matches: (models: string, accounts: string) => `Matches ${models} on ${accounts}`,
  choose: "Choose a model",
  pattern: "Pattern",
  level: "Thinking",
  ownLevel: "Model's own",
  levelMeans: "Set whenever a chat switches to this model.",
  order: {
    move: (name: string) => `Move ${name}`,
    how: "Drag, or use the arrow keys",
    moved: (name: string, place: number, of: number) => `${name} is now ${place} of ${of}`,
  },
  remove: "Remove",
  add: "Add a model",
  unfinished: "One of the fallback models has no model or no account yet.",
  empty: "The list of its own is empty. Add a model, or choose None.",
};

/** A profile's page, and the row that makes a new one. */
const THERE = { personal: "the global one", project: "the one in .pi/agents/", workspace: "the one in .agents/agents/" };

export const EDIT = {
  add: "New profile",
  edit: (name: string) => `Edit ${name}`,
  loading: "Loading…",
  // Pi Roam's own words for the places.
  from: { personal: "Global", project: "Project", workspace: "Project", "built-in": "Built in. Saving makes a copy." },
  file: "File",
  newFile: { global: "~/.pi/agent/agents/", project: ".pi/agents/" },
  overridden: "In this project, its own file is used instead of this one.",
  /** A tab whose place has no file of this name. */
  notHere: { global: "Global has no profile of this name, only this project has.", project: "This project has no file of its own for this profile. It uses the global one.", builtIn: "This project has no file of its own for this profile. It uses the built-in one." },
  held: { asks: "This project brings agents of its own. They wait for your yes, which a chat in this project asks for.", no: "This project's own agents are turned off." },
  copy: { global: "Copy to Global", project: "Copy to this project" },
  copied: { global: (name: string) => `Copied ${name} to Global`, project: (name: string) => `Copied ${name} to this project` },
  name: "Name",
  nameHint: "code-reviewer",
  description: "Description",
  descriptionHint: "What it is good at",
  thinking: "Thinking",
  /** What holds where the file says nothing. */
  unsaid: {
    chats: "As the chat",
    none: "None",
    noLimit: "No limit",
    yours: (value: string | number) => `${value}, from your settings`,
    asked: "Only when asked",
    no: "No",
  },
  notSetMeans: "Where the model or the thinking isn't set, a chat keeps its own. An agent started with this profile takes your default.",
  tools: "Tools",
  toolsAre: { all: "All", "read-only": "Read only", none: "None", custom: "Chosen" },
  theseTools: "Which tools",
  models: "Fallback models",
  modelsMean: "When the model above is used up, the chat goes on with the first of these that has room left.",
  shownName: "Name shown",
  mode: "Instructions are",
  modes: { append: "Added to pi's own", replace: "In place of pi's own" },
  skills: "Skills",
  extensions: "Extensions",
  starts: "May start agents",
  someAre: { all: "All", none: "None", custom: "Chosen" },
  which: { skills: "Which skills", extensions: "Which extensions", allowed_subagents: "Which agents" },
  names: "Names, with commas between",
  turns: "Most turns",
  turnsMean: "0 is no limit.",
  more: "More settings",
  fewer: "Fewer settings",
  memory: "Memory",
  memoryIs: { user: "For everything", project: "For this project", local: "For this project, not in git" },
  isolation: "Own copy of the repository",
  isolationIs: { worktree: "Always", off: "Never" },
  noTools: "Tools it never gets",
  noExtensions: "Extensions it never gets",
  depth: "Levels of agents",
  depthMeans: "Counted from the chat. Never more than your settings allow.",
  instructions: "Instructions",
  wholeFile: "The whole file",
  asText: "Edit the whole file as text",
  asFields: "Back to the fields",
  unknownModel: (model: string) => `The file names the model ${model}, which isn't connected here. It stays until you choose another.`,
  kept: "You closed this before saving. What you typed is still here.",
  changed: "This file was changed after you opened it, so nothing was saved. What you typed is still here.",
  changedTurn: "This file was changed after you opened it, so nothing was done.",
  load: "Show what is there now",
  over: "Save mine anyway",
  cancel: "Cancel",
  save: "Save",
  create: "Create",
  off: "Disabled",
  isOff: "Disabled: no chat and no agent can use it.",
  disable: "Disable",
  enable: "Enable",
  delete: "Delete",
  reset: "Reset to default",
  deleteAsk: (name: string) => `Delete ${name}?`,
  deleteText: (path: string, under: "personal" | "project" | "workspace" | undefined) =>
    `This deletes the file ${path}. It can't be brought back. ${under === undefined ? "After that, there is no profile of this name." : `After that, ${THERE[under]} of the same name is used here.`}`,
  resetAsk: (name: string) => `Reset ${name} to its default?`,
  resetText: (path: string) => `This deletes the file ${path}. It can't be brought back. After that, the built-in profile is used again.`,
  turned: {
    off: (name: string) => `Disabled ${name}`,
    on: (name: string) => `Enabled ${name}`,
    gone: (name: string) => `Deleted ${name}`,
    reset: (name: string) => `${name} is back to its default`,
  },
  saved: (name: string) => `Saved ${name}`,
  waits: (name: string) => `Saved ${name}. This folder's own agents wait for your yes, which its chat asks for.`,
};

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
