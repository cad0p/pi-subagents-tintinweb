// What the page draws of a chat's agents that Pi Roam's own list doesn't say: what each was asked (the Agent call's
// description), its type and who started it. Pi Roam keeps the rest (name, run, step, times) on the session's agent thing.
import { arr, bool, int, method, obj, oneOf, opt, Session, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey, ModelChoice, ThinkingLevel } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

const AgentNote = obj({
  conversation: str(),
  /** The conversation that started it: the main chat's, or another agent's. */
  parent: str(),
  type: opt(str()),
  description: opt(str()),
  startedAt: opt(int({ min: 0 })),
  /** Why it isn't on the model its shipped file names. */
  onChatModel: opt(str()),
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

/** What /agent offers a chat, read from the person's files at each call, for whoever may change the chat's model. */
export const AgentProfiles = subagentsPlugin.remote("agent-profiles", {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    /** `refusal`: why the files can't be read. */
    list: method(obj({ conversation: ConversationKey }), obj({ profiles: arr(Profile), refusal: opt(str()) })),
  },
  ticks: { configure: { gives: ["list"] } },
});
