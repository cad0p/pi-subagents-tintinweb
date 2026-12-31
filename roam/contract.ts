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

/** Where an agent file is (`AgentPlace` in src/shared/agent-file-edit.ts); a built-in type has none yet. */
const From = oneOf("personal", "project", "workspace", "built-in");
export type From = Static<typeof From>;

/** An agent type a chat can be put on (`AgentProfile` in src/shared/agent-profiles.ts). */
const Profile = obj({
  name: str(),
  model: opt(str()),
  choice: opt(ModelChoice),
  keepsLevel: opt(bool()),
  thinking: opt(ThinkingLevel),
  refusal: opt(str()),
  /** Where its file is; none: there is nothing to edit. */
  from: opt(From),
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

/** An agent file's fields as the page has them, by their names in the file; an empty one isn't in it. */
const line = () => opt(str({ max: 4000 }));
const Fields = {
  display_name: line(),
  description: line(),
  tools: line(),
  prompt_mode: line(),
  extensions: line(),
  exclude_extensions: line(),
  skills: line(),
  disallowed_tools: line(),
  allowed_subagents: line(),
  max_subagent_depth: line(),
  max_turns: line(),
  isolation: line(),
  instructions: opt(str()),
};
/** The models an agent goes on with (`ModelList` in src/shared/model-list.ts), in the file's words: "own" has `patterns`. */
const Models = obj({ kind: oneOf("settings", "none", "own"), patterns: opt(arr(str({ max: 400 }), { max: 200 })) });
export type Models = Static<typeof Models>;
const AgentFile = obj({
  text: str(),
  /** Its model in the file's own words. */
  fields: obj({ ...Fields, model: opt(str()), thinking: opt(str()) }),
  models: Models,
  /** That model, where this Pi Roam has its provider. */
  choice: opt(ModelChoice),
  path: opt(str()),
  /** The same from the home or the project it is in. */
  short: opt(str()),
  /** `enabled: false` stands in it. */
  off: opt(bool()),
  /** Where the profile of this name is that counts once this file is gone. */
  under: opt(From),
});
export type AgentFile = Static<typeof AgentFile>;

/** What a person changed: the whole text, the fields that differ, or one of Disable, Enable and Delete (Reset to default) of /agents. */
const AgentChange = obj({
  text: opt(str()),
  fields: opt(obj({ ...Fields, choice: opt(ModelChoice), noModel: opt(bool()), thinking: opt(str({ max: 40 })), models: opt(Models) })),
  turn: opt(oneOf("off", "on", "gone")),
});
export type AgentChange = Static<typeof AgentChange>;

/** What a page needs to show a list of models as rows (`modelList` in src/durable/profile-models.ts). */
const ModelsMean = obj({
  /** The accounts there are: `name` as a file writes it, `base` the provider it is an account of. */
  accounts: arr(obj({ name: str(), base: str(), provider: str() })),
  /** What each pattern asked about matches now, and the CLI's own warning about it. */
  means: arr(obj({ models: arr(obj({ provider: str(), model: str() })), warning: opt(str()) })),
  /** The person's own list (`enabledModels`). */
  settings: arr(str()),
});
export type ModelsMean = Static<typeof ModelsMean>;

/** What holds where an agent file says nothing, from the person's settings by the CLI's order. */
const Unsaid = obj({
  /** 0: no limit. */
  turns: int(),
  /** The deepest level an agent may be on: an agent the chat starts is on 1. */
  depth: int(),
  /** Whether an agent can get its own copy of the repository. */
  copies: bool(),
  /** The level of a model without one of its own in `levels`; none: a chat keeps its own. */
  level: opt(str()),
  levels: arr(obj({ provider: str(), model: str(), level: str() })),
});
export type Unsaid = Static<typeof Unsaid>;

/** The rows of /agents → Settings that count here (`SETTING_KEYS` in src/shared/settings.ts), as the two files say them: numbers, "true" and "false" as words too. */
const SettingRow = obj({ key: str(), global: opt(str()), project: opt(str()), otherwise: str(), range: opt(obj({ least: int(), most: int() })) });
const AgentSettings = obj({
  rows: arr(SettingRow),
  /** The profiles that can stand in for one that isn't found; `from` a project's counts there only. */
  profiles: arr(obj({ name: str(), from: From })),
  /** The files whose fallback profile can't stand in now. */
  gone: arr(oneOf("global", "project")),
  /** The folder brings settings of its own which don't count: turned off, or not yet asked about. */
  held: opt(oneOf("no", "asks")),
});
export type AgentSettings = Static<typeof AgentSettings>;

/** What one of pi's two settings files says a new chat starts on. */
const DefaultHere = obj({
  /** In the file's words, "provider/model". */
  model: opt(str()),
  /** That model, where this Pi Roam has its provider. */
  choice: opt(ModelChoice),
  level: opt(str()),
  /** The level kept for the model that counts there, before `level`. */
  ownLevel: opt(str()),
  /** The models to go on with, none: every model. */
  models: opt(arr(str())),
});
export type DefaultHere = Static<typeof DefaultHere>;
const DefaultsHere = obj({
  global: DefaultHere,
  project: opt(DefaultHere),
  /** The default model isn't one of the list, so pi starts on the list's first. */
  unlisted: opt(bool()),
  /** The same for a chat in the project, with what its file says. */
  projectUnlisted: opt(bool()),
  /** What of the project's file doesn't count, and why (projectModels). The page doesn't show it as set. */
  unused: opt(str()),
  /** The project's file waits for the person's yes. */
  waits: opt(bool()),
  /** Why the project's file can't be changed. */
  held: opt(str()),
});
export type DefaultsHere = Static<typeof DefaultsHere>;

/** One AGENTS.md of the field "Additional instructions". */
const InstructionsAt = obj({
  /** As the page names it: "~/.pi/agent/AGENTS.md", or the name of the one that counts in the project's folder. */
  file: str(),
  /** None: there is no such file. */
  text: opt(str()),
  /** Why it can't be changed here. */
  held: opt(str()),
  /** The chats of this Pi Roam read an older text until it starts again. */
  late: opt(bool()),
});
export type InstructionsAt = Static<typeof InstructionsAt>;
const InstructionsHere = obj({ global: InstructionsAt, project: opt(InstructionsAt) });
export type InstructionsHere = Static<typeof InstructionsHere>;

/** The files behind the profiles of a chat in `folder`, as /agents of the CLI changes them. */
export const AgentFiles = subagentsPlugin.remote("agent-files", {
  version: 1,
  params: { workspace: WorkspaceId, machine: MachineId, folder: str() },
  hostAddress: () => Server(),
  admission: obj({ kind: str(), person: str() }),
  methods: {
    /** `may`: whether this person changes them: on a piercloud only its owner. Without it the page draws no button, and a save asks again. */
    rules: method(obj({}), obj({ may: bool(), readOnlyTools: str(), defaults: opt(bool()), instructions: opt(bool()) })),
    /** The profile "default", which is pi's settings.json and no agent file; `rules` says whether it can be changed here. */
    defaults: method(obj({}), DefaultsHere),
    /** One row of it, taken out of that file without its value. `was`: what the page showed there. */
    setDefault: method(
      obj({
        place: oneOf("global", "project"),
        key: oneOf("model", "level", "models"),
        was: opt(str({ max: 700 })),
        wasModels: opt(arr(str({ max: 400 }), { max: 500 })),
        choice: opt(ModelChoice),
        level: opt(ThinkingLevel),
        models: opt(arr(str({ max: 400 }), { max: 200 })),
      }),
      obj({ refusal: opt(str()), changed: opt(bool()) }),
    ),
    /** The person's own AGENTS.md on this piercloud and the project's; `rules` says whether they can be changed here. */
    instructions: method(obj({}), InstructionsHere),
    /** The whole text of one. `was`: what the page showed, none for no file. The answer as for `setDefault`. */
    setInstructions: method(obj({ place: oneOf("global", "project"), was: opt(str()), text: str() }), obj({ refusal: opt(str()), changed: opt(bool()) })),
    /** For a chat about these pages: the person's own pi folder there, ~/.pi, where one about what counts everywhere works ("": there is none). */
    own: method(obj({}), obj({ folder: str() })),
    /** The person's home there, which their folders are shown from ("": it can't be read now). */
    home: method(obj({}), obj({ home: str() })),
    /** The profiles that are turned off, which no list of a chat has. */
    off: method(obj({}), arr(obj({ name: str(), from: From }))),
    /** Which files of `name` there are, the built-in type with them. `held`: the folder brings agents of its own which don't count: turned off, or not yet asked about. */
    where: method(obj({ name: str({ max: 200 }) }), obj({ has: arr(From), held: opt(oneOf("no", "asks")) })),
    open: method(obj({ name: str({ max: 200 }), from: From }), AgentFile),
    unsaid: method(obj({}), Unsaid),
    settings: method(obj({}), AgentSettings),
    /** `was`: what the page showed there. No `value`: the line goes. The answer as for `save`. */
    set: method(
      obj({ place: oneOf("global", "project"), key: str({ max: 40 }), was: opt(str({ max: 200 })), value: opt(str({ max: 200 })) }),
      obj({ refusal: opt(str()), changed: opt(bool()), waits: opt(bool()) }),
    ),
    models: method(obj({ patterns: arr(str({ max: 400 }), { max: 200 }) }), ModelsMean),
    /**
     * `was`: the text it was opened with. `refusal`: why nothing was written. `changed`: somebody else saved it meanwhile.
     * `waits`: it is written, and the folder's own agents wait for the person's yes.
     */
    save: method(
      obj({ name: str({ max: 200 }), from: oneOf("personal", "project", "workspace", "built-in", "new"), to: opt(oneOf("personal", "project")), was: opt(str()), change: AgentChange }),
      obj({ refusal: opt(str()), changed: opt(bool()), waits: opt(bool()) }),
    ),
  },
});
