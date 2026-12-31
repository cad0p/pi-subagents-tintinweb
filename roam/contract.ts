// What the page draws of a chat's agents that Pi Roam's own list doesn't say: what each was asked (the Agent call's
// description), its type and who started it. Pi Roam keeps the rest (name, run, step, times) on the session's agent thing.
import { arr, bool, int, method, num, obj, oneOf, opt, Server, Session, SessionId, type Static, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { ConversationKey, ModelChoice, ThinkingLevel } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

const AgentNote = obj({
  conversation: str(),
  /** The conversation that started it: the main chat's, or another agent's. */
  parent: str(),
  type: opt(str()),
  description: opt(str()),
  startedAt: opt(int({ min: 0 })),
  /** The model it runs on, only where that isn't the model of its chat. */
  model: opt(str()),
  /** Pi Roam calls the first done and the second busy: only a timer will wake it, or its run waits for a place. */
  waits: opt(oneOf("timer", "place")),
});
export type AgentNote = Static<typeof AgentNote>;

/** The worker's copy of the engine's rows. In memory only: read again from the store when the worker starts. */
export const AgentNotesHere = subagentsPlugin.local("agent-notes-here", {
  version: 1,
  params: {},
  members: { notes: arr(AgentNote), tell: method(arr(AgentNote)) },
});

/** Dollars by kind, as pi-ai counts them. */
const Cost = obj({ input: num(), output: num(), cacheRead: num(), cacheWrite: num(), total: num() });
export type Cost = Static<typeof Cost>;

/** What the agents below each conversation cost; `counted`: false until the ledgers were read. */
const AgentCosts = { counted: bool(), below: arr(obj({ conversation: str(), cost: Cost })) };
export type AgentCosts = { readonly counted: boolean; readonly below: readonly { readonly conversation: string; readonly cost: Cost }[] };

/** The worker's sums, for every conversation. In memory only: read again from the ledgers when the worker starts. */
export const AgentCostsHere = subagentsPlugin.local("agent-costs-here", {
  version: 1,
  params: {},
  members: { ...AgentCosts, tell: method(obj(AgentCosts)) },
});

/** One conversation's sum for the page, for whoever may read the session: how many agents and which of them isn't said. */
export const AgentsCost = subagentsPlugin.remote("agents-cost", {
  version: 1,
  params: { session: SessionId, conversation: ConversationKey },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: { counted: bool(), cost: Cost },
  ticks: { read: { gives: ["counted", "cost"] } },
});

/** The profile a person picked in a conversation. */
const Picked = obj({ conversation: str(), name: str() });
export type Picked = Static<typeof Picked>;

/** The worker's copy of the picks, as AgentNotesHere. */
export const PicksHere = subagentsPlugin.local("agent-picks-here", {
  version: 1,
  params: {},
  members: { picks: arr(Picked), tell: method(arr(Picked)) },
});

/** The same for the page, for whoever may read the session. */
export const AgentNotes = subagentsPlugin.remote("agent-notes", {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: { notes: arr(AgentNote) },
  ticks: { read: { gives: ["notes"] } },
});

/** An agent type a chat can be put on (`AgentProfile` in src/shared/agent-profiles.ts). */
const Profile = obj({
  name: str(),
  model: opt(str()),
  choice: opt(ModelChoice),
  keepsLevel: opt(bool()),
  thinking: opt(ThinkingLevel),
  refusal: opt(str()),
});
export type Profile = Static<typeof Profile>;

/** The model a conversation is on, as the page has it. */
const At = { conversation: ConversationKey, now: opt(ModelChoice) };

const Listed = obj({ profiles: arr(Profile), refusal: opt(str()) });
const Stepped = obj({ choice: opt(ModelChoice), said: str() });

/** What /agent and ctrl+p offer a chat, read from the person's files at each call, for whoever may change the chat's model. */
export const AgentProfiles = subagentsPlugin.remote("agent-profiles", {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: { picks: arr(Picked) },
  methods: {
    /** `refusal`: why the files can't be read. */
    list: method(obj({ conversation: ConversationKey }), Listed),
    /** Keeps the profile the chat was just put on, as the CLI keeps it in the session. */
    pick: method(obj({ conversation: ConversationKey, name: str() })),
    /** The profile, and what stands at the message box: its name, or "(custom)" once the chat left what it allows. */
    label: method(obj(At), obj({ name: str(), label: str() })),
    /** The model ctrl+p moves to (`back`: shift+ctrl+p) and what to say; no `choice`: it stays. */
    step: method(obj({ ...At, back: bool() }), Stepped),
  },
  ticks: { configure: { gives: ["picks", "list", "pick", "label", "step"] } },
});

/** The model a chat not made yet will start on, and the profiles picked for it so far, the last one last. */
const Will = { picks: arr(str({ max: 200 }), { max: 100 }), now: opt(ModelChoice) };

/**
 * The same for a chat that isn't made yet: it has no worker to ask and nothing to keep a pick in, so the server answers,
 * for the folder it will work in on `machine` ("": a scratch folder, which brings nothing of its own), and the page
 * says what was picked. For whoever may use that machine there.
 */
export const NewChatProfiles = subagentsPlugin.remote("new-chat-profiles", {
  version: 1,
  params: { workspace: WorkspaceId, machine: MachineId, folder: str() },
  hostAddress: () => Server(),
  /** The machine's kind, from the server's own answer. */
  admission: obj({ kind: str() }),
  methods: {
    list: method(obj({}), Listed),
    /** `gone`: the last pick isn't offered in this folder, or ("asks") may be once the person let the folder bring agents. */
    label: method(obj(Will), obj({ name: str(), label: str(), gone: opt(oneOf("no", "asks")) })),
    step: method(obj({ ...Will, back: bool() }), Stepped),
  },
});
