/**
 * The Pi Roam half of @cad0p/pi-subagents-tintinweb: the CLI's four subagent tools (Agent, SendMessage, ListAgents,
 * TaskStop) on Pi Roam's own engine, in every chat of the session.
 *
 * WHAT IT DOES NOT DRAW: Pi Roam's subagents plugin keeps the bar, the list and each helper's tab, and they read the
 * session's agent thing — so a helper this engine starts IS a chat that page shows, with its own composer and its own
 * Stop. What changes here is who writes the rows and who answers the model: the tool names, fields and sentences are
 * the CLI's, from the shared half, and the engine's tools are there only where the built-in ones are off (host.ts), so
 * a model never sees two sets.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, contribute, defineFacet, reportWarning, SessionRequestWrites, until, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationId, type ConversationKey, type ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { admitBySessionAccess, chord, type ConversationId, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
  SessionHarness,
  SessionSettings,
  type SessionObjects,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
  Cell,
  createRoamEngine,
  envOf,
  helperPartsNow,
  homeOf,
  keepPick,
  modelListOf,
  offList,
  onTimers,
  type PersonEnv,
  type PersonNow,
  piTools,
  readFolderFile,
  readPersonFiles,
  readPicks,
  readRows,
  settledBy,
  walkOf,
} from "./engine.js";
import { mentionExpander } from "@earendil-works/pi-roam/v1/worker/mentions";
import { otherModel } from "./agents.ts";
import { type AgentNote, AgentNotes, AgentNotesHere, AgentProfiles, type Picked, PicksHere, type Profile } from "./contract.ts";
import { followCosts, serveCosts } from "./cost-worker.ts";
import { EXPLAIN, ExplainSettings } from "./explain-settings.ts";
import { offer, ownFiles, runsHere } from "./host.ts";
import type { NeedsAYes } from "./own-files.ts";
import { filesHere, filesThere, hostModels, machineIdOf, onASlice, personHomeOnSlice, THIS_DEVICE } from "./person.ts";
import { subagentsPlugin } from "./plugin.ts";
import { hereNow, labelOf, listOf, modelsOf, type Offers, type RunsAs, stepOf } from "./profile-answers.ts";
import { DEFAULT_PROFILE, type HostModels, modelSettingsOf, personRules, pickedModels, projectModels, settingsUnreadText, withProjectSettings } from "./profile-rules.js";

/** Told by the slice's prompt plugin: the folder's own settings.json as text, once it counts for this chat; else null. */
const PROJECT_FILES = Symbol.for("pc.prompt.project-files");
type ProjectFiles = { now(conversation: string, context: unknown): Promise<{ readonly settings: string | null } | undefined> };
/** Asked by pi-fallback-provider's plugin when a chat's accounts are used up: the models this helper may go on with. */
const HELPER_MODELS = Symbol.for("pi.helper-models");
/** The same for a person's chat with a profile that brings a list. A question of its own: a chat tries each model once
 *  and stops, a helper goes round until one answers. */
const CHAT_MODELS = Symbol.for("pi.chat-models");
/** Between this engine and the plugin that draws the approval cards: which file a call needs a yes for, and whether it has it. */
const NEEDS_A_YES = Symbol.for("pc.subagents.own-instructions");
const HAS_A_YES = Symbol.for("pc.approvals.own-instructions");
/** To the same plugin: which folder a call needs the owner's yes for, on a slice. */
const FOLDER_TO_ASK = Symbol.for("pc.subagents.folder-to-ask");

/** Asked by the harness (pc-tenant's patch) at each follow: the extensions and tools a helper's file leaves it. */
const HELPER_PARTS = Symbol.for("pi.helper-parts");
/** Answered by the slice's approvals plugin: the person's list of trusted folders, which only their own user may open, and the folders
 *  of the agents' own machine they said yes to on a card. */
const TRUSTED_FOLDERS = Symbol.for("pc.approvals.trusted-folders");
/** Answered by the same plugin: whether the person let the folder a chat works in bring agents and settings of its own. */
const FOLDER_WORD = Symbol.for("pc.approvals.folder-word");
/** To the same plugin: the folder whose own agents and settings are left out because the person wasn't asked yet. */
const PROJECT_HELD = Symbol.for("pc.subagents.project-held");
/** To the plugins that read a setting of the folder a chat works in: its text once the person let that folder bring settings. */
const PROJECT_FILE = Symbol.for("pc.subagents.project-file");
/** The files PROJECT_FILE answers for, by their name in the folder's `.pi`. */
const REWIND_FILE = "tree-navigator.json";
const FILES_FOR_OTHERS: readonly unknown[] = [REWIND_FILE, "background-work.json"];
/** Asked of pc-approvals: a helper's conversation in, its questions to a person whose answer hasn't reached it yet out. */
const OPEN_ASKS = Symbol.for("pc.approvals.open-asks");
type OpenAsks = (helper: ConversationId, context: object) => Promise<string[]>;

/** How long the plugin that asks may take to load after this one. */
const ASKS_LOAD_MS = 30_000;
/** How long an answer to PROJECT_HELD stands: it is asked before each request to the model. */
const HELD_MS = 10_000;

/** A computer the person added to Pi Roam, by SSH or through Radius. pc-approvals asks about the folders there too. */
const ADDED = /^pi\.(?:ssh|radius):/;

/** What the person said about `folder`. Nobody to ask, or a store that can't be read: "no". */
async function folderWord(folder: string, home: string, env: PersonEnv, context: unknown): Promise<"yes" | "no" | "unknown"> {
  const ask = (globalThis as Record<symbol, unknown>)[FOLDER_WORD] as
    | ((home: string, folder: string, env?: PersonEnv, context?: unknown) => Promise<"yes" | "no" | "unknown">)
    | undefined;
  try {
    // Another machine's own pi list counts for its folders, so the plugin reads it there.
    return (await (machineIdOf(env) === THIS_DEVICE ? ask?.(process.env.HOME ?? "", folder) : ask?.(home, folder, env, context))) ?? "no";
  } catch (error) {
    reportWarning("pc.subagents: whether " + folder + " may bring agents of its own could not be asked — " + (error instanceof Error ? error.message : String(error)));
    return "no";
  }
}

/**
 * The list as the slice's own service read it, for the home these files are read in, merged with the cards' answers by
 * pc-approvals/folders.ts's one rule (mergeTrustFiles): a second copy here would be a second rule. A yes counts only in
 * that home; a yes on a card is about the agents' container and counts wherever the folder is; his own no wins over it;
 * a store that can't be read is no list at all.
 */
async function trustFilesOf(home: string, env: PersonEnv, context: unknown): Promise<{ list: string | null; settings: string | null }> {
  const read = (globalThis as Record<symbol, unknown>)[TRUSTED_FOLDERS] as
    | ((home: string, env?: PersonEnv, context?: unknown) => Promise<{ list: string | null; settings: string | null }>)
    | undefined;
  const files = await (machineIdOf(env) === THIS_DEVICE ? read?.(home) : read?.(home, env, context));
  // A pc-approvals from before that rule answers with the raw list and an `ok`: his yes to a folder outside the home would count, and a card's no wouldn't.
  if (files === undefined || "ok" in files)
    throw new Error("The list of folders the person trusts can't be read on this piercloud now, so no agent can work in another folder.");
  return files;
}

/** One tick of the session's agent thing, as Roam's own tools take it. */
type Ticked = {
  addAgent(row: object, context: unknown): Promise<unknown>;
  archiveAgent(change: object, context: unknown): Promise<unknown>;
  setModel(change: object, context: unknown): Promise<unknown>;
  setTools(change: object, context: unknown): Promise<unknown>;
};

/** Where a chat's agent files are. */

/** What AgentProfiles answers with, for one conversation at a time. */
type ChatProfiles = {
  list(conversation: string, context: unknown): Promise<{ profiles: Profile[]; refusal?: string }>;
  pick(conversation: string, name: string, context: unknown): Promise<void>;
  label(conversation: string, now: ModelChoice | undefined, context: unknown): Promise<{ name: string; label: string }>;
  step(conversation: string, now: ModelChoice | undefined, back: boolean, context: unknown): Promise<{ choice?: ModelChoice; said: string }>;
};

export default defineFacet((host, self) => {
  mentionExpander(self, ExplainSettings, {
    ids: () => [],
    available: () => ({ kind: "readable" }),
    expand: async () => ({ kind: "expanded", attributes: [], content: [{ type: "text", text: await readFile(pluginFile(`${EXPLAIN}.md`), "utf8") }] }),
  });
  host.serve(AgentNotesHere, (_params, self) => {
    const notes = self.writable<readonly AgentNote[]>([]);
    return {
      notes: self.derive([notes], ([value]) => [...value]),
      tell: async (now) => {
        if (JSON.stringify(now) !== JSON.stringify(notes.value)) notes.set(now);
        return null;
      },
    };
  });
  host.serve(
    AgentNotes,
    (_params, _principal, _admitted, self) => {
      const { notes } = self.get(AgentNotesHere, {});
      return { notes: () => self.derive([notes], ([value]) => [...value]) };
    },
    { admit: admitBySessionAccess(AgentNotes) },
  );
  serveCosts(host);
  host.serve(PicksHere, (_params, self) => {
    const picks = self.writable<readonly Picked[]>([]);
    return {
      picks: self.derive([picks], ([value]) => [...value]),
      tell: async (now) => {
        picks.set(now);
        return null;
      },
    };
  });
  /** Made with the engine below, which reads the person's files. */
  let profiles: ChatProfiles | undefined;
  host.serve(
    AgentProfiles,
    (_params, _principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const { picks } = self.get(PicksHere, {});
      // The session's files and rows are there once its harness is.
      const ready = async (context: Parameters<typeof until>[2]) => {
        await until(harness, (now) => now !== undefined, context);
        return profiles;
      };
      return {
        picks: () => self.derive([picks], ([value]) => [...value]),
        list: async ({ conversation }, context) => (await (await ready(context))?.list(conversation, context)) ?? { profiles: [], refusal: "this chat has no agents" },
        pick: async ({ conversation, name }, context) => {
          await (await ready(context))?.pick(conversation, name, context);
          return null;
        },
        label: async ({ conversation, now }, context) => (await (await ready(context))?.label(conversation, now, context)) ?? { name: "", label: "" },
        step: async ({ conversation, now, back }, context) => (await (await ready(context))?.step(conversation, now, back, context)) ?? { said: "" },
      };
    },
    { admit: admitBySessionAccess(AgentProfiles) },
  );
  contribute(host, subagentsPlugin.id("engine"), (self) => {
    if (!runsHere()) return;
    const settings = self.registry(SessionSettings);
    const harness = self.registry(SessionHarness);
    const runtime = self.registry(WorkerRuntime);
    /** The session's objects as the last call had them; the engine reads the agent thing through this. */
    const given = new Cell<SessionObjects | undefined>(undefined);

    const objects = (): SessionObjects | undefined => {
      const now = harness.value?.objects;
      if (now !== undefined) given.set(now);
      return now;
    };

    // THE CARRIER WAITS FOR THESE, so they are given as soon as the harness has them, not when a tool call happens to
    // ask: Roam's carrier setup waits on `given` for the session's objects before it starts its helper's first
    // conversation (`until(sources.given, () => open.objects !== undefined)`). MEASURED with only the lazy setting
    // above: a spawn answered the CLI's sentence and the helper's row appeared in the bar — and its conversation never
    // ran (ListAgents said "idle" for ever, no request left the worker).
    objects();
    self.on(harness, () => void objects());

    followCosts(self);

    // What the page draws of each agent (contract.ts), read from the store: when the harness opens, and after a start.
    // Archived ones too: a person can bring one back.
    const noted = self.get(AgentNotesHere, {});
    /** What the engine last said of the agents that wait. */
    const waiting = new Map<string, "timer" | "place">();
    /** The harness whose armed timers were read: after a restart the engine says nothing of an agent that only rests. */
    let timersOf: unknown;
    const note = async (): Promise<readonly AgentNote[]> => {
      const durable = harness.value?.durable;
      if (durable === undefined) return [];
      if (timersOf !== durable) {
        // Can't be read now: the next note asks again, and this one goes out without.
        const armed = await onTimers(durable as never, BACKGROUND_CONTEXT).catch(() => undefined);
        if (armed !== undefined && timersOf !== durable) {
          timersOf = durable;
          for (const conversation of armed) if (!waiting.has(conversation)) waiting.set(conversation, "timer");
        }
      }
      const rows = await readRows(durable as never, BACKGROUND_CONTEXT);
      // A person picks another model past the engine, in the session's own settings.
      const chosen = settings.value?.known === true ? settings.value : undefined;
      const pickedModel = (conversation: string) => chosen?.conversations.get(conversation as never)?.model as ModelChoice | null | undefined;
      const listed = Object.entries(rows).filter(([, { quiet }]) => quiet !== true);
      const now = listed.map(([conversation, { parent, type, description, startedAt }]) => ({
        conversation,
        parent,
        ...(type === undefined ? {} : { type }),
        ...(description === undefined ? {} : { description }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...otherModel(conversation, rows, pickedModel, chosen?.model),
        ...(waiting.has(conversation) ? { waits: waiting.get(conversation) } : {}),
      }));
      await noted.tell(now, BACKGROUND_CONTEXT);
      return now;
    };
    const noteNow = () => void note().catch(() => {});
    noteNow();
    self.on(harness, noteNow);
    self.on(settings, noteNow);
    // The engine writes a new agent's description only once Pi Roam's own start is through, which can take a while.
    const noteUntilTold = async (conversation: string): Promise<void> => {
      for (const ms of [0, 300, 700, 1000, 2000, 4000, 8000, 16_000, 30_000]) {
        await new Promise((done) => setTimeout(done, ms));
        const notes = await note().catch(() => []);
        if (notes.some((one) => one.conversation === conversation && one.description !== undefined)) return;
      }
    };

    /** The agent thing as this call may use it, narrowed to one tick (Roam's own rule, withTicks). */
    const agentFor = (tick: "spawn" | "archive" | "configure"): Ticked => {
      const agent = objects()?.agent as unknown;
      if (agent === undefined) throw new Error("pc.subagents: this chat has no agent thing");
      const narrowed = withTicks(agent as never, tick as never);
      if (narrowed === undefined)
        throw new Error("pc.subagents: this chat's agents may no longer " + tick + " its helpers (ask a person)");
      return narrowed as unknown as Ticked;
    };

    /** The home each conversation was told by each machine it worked on (asked once, kept: the answer is the person's, not ours). */
    const homes = new Map<string, string>();
    const ownRule = ownFiles?.();

    /** The machine a conversation works on: its files and its commands, as the user the agent's tools run as. */
    const machine = async (conversation: string, context: unknown): Promise<PersonEnv | undefined> => {
      const open = harness.value;
      if (open === undefined) return undefined;
      const at = await open.location(conversation as never, context as never);
      return at === undefined ? undefined : ((await open.env(at as never, context as never)) as PersonEnv);
    };

    const models = hostModels(() => runtime.value.dir);
    const bothNotes = (...notes: (string | undefined)[]) => notes.filter((one) => one !== undefined).join(" ") || undefined;
    /** The settings.json a conversation goes by, as the prompt plugin holds it for a new chat too. */
    const settingsHere = async (conversation: string, context: unknown): Promise<string | undefined> => {
      const held = (globalThis as Record<symbol, unknown>)[PROJECT_FILES] as ProjectFiles | undefined;
      const durable = harness.value?.durable;
      if (held === undefined || durable === undefined) return undefined;
      const rows = await readRows(durable as never, context as never);
      return (await held.now(settledBy(rows, conversation), context).catch(() => undefined))?.settings ?? undefined;
    };
    /**
     * `models` with the settings.json of a project over the person's, once they let it count: of `folder`, where an agent is
     * to be started, else of the folder `conversation` goes by. `models` itself when none counts.
     */
    const modelsAt = async (conversation: string, context: unknown, folder?: string): Promise<HostModels> => {
      const text = folder === undefined ? await settingsHere(conversation, context) : await broughtFile(conversation, "settings.json", context, folder);
      if (text === undefined) return models;
      try {
        const own = modelSettingsOf(JSON.parse(text.replace(/^\ufeff/, "")) ?? {});
        return { ...models, settings: () => withProjectSettings(models.settings(), own), note: bothNotes(models.note, projectModels(own).note) };
      } catch {
        // pi reads no such file either.
        return { ...models, note: bothNotes(models.note, settingsUnreadText("project")) };
      }
    };
    const offers = (): Offers => ({ host: runtime.value.host, dir: runtime.value.dir, of: { workspace: runtime.value.session, agents: "own" } });

    /** What the last look at a conversation's files left out for want of an answer, for the card (PROJECT_HELD). */
    const held = new Map<string, { readonly at: number; readonly folder: { readonly machine: string; readonly folder: string } | undefined }>();

    /**
     * The folder whose yes counts for the one a conversation works in, by its real path: a helper's own copy of a repo is
     * judged by the repo it was made from, never by its place in the temporary folder. Undefined: it can't be told.
     */
    const judgedBy = async (conversation: string, env: PersonEnv, context: unknown): Promise<string | undefined> => {
      const real = async (path: string) => {
        const answer = await env.canonicalPath(path, context);
        return answer.ok ? answer.value : undefined;
      };
      let folder = await real(env.cwd);
      const durable = harness.value?.durable;
      if (folder === undefined || durable === undefined) return undefined;
      const rows = await readRows(durable as never, context as never);
      for (let row = rows[conversation]; row !== undefined; row = rows[row.parent]) {
        // A copy that is gone holds no folder that is there.
        const copy = row.worktree === undefined ? undefined : await real(row.worktree.path);
        if (row.worktree === undefined || copy === undefined || (folder !== copy && !folder.startsWith(copy + "/"))) continue;
        // A copy is of the whole repo, and its parent may work in a folder inside it, whose yes doesn't cover the rest.
        let root = await real(row.worktree.from);
        while (root !== undefined && !(await env.fileInfo(join(root, ".git"), context)).ok) root = root === dirname(root) ? undefined : dirname(root);
        if (root === undefined) return undefined;
        folder = root + folder.slice(copy.length);
      }
      return folder;
    };

    // THE PERSON'S FILES, ON THE MACHINE (2026-12-23). Pi Roam's server leaves the agent's user, so `node:fs` here
    // would read the Roam account's empty home and the person's own agent types would vanish without a word. The
    // harness gives the worker an `ExecutionEnv` for the conversation's location: this reads `<home>/.pi/agent`,
    // the project's `.pi` and `subagents.json` through it, and a read that FAILED is the Agent tool's sentence.
    const person = async (api: { readonly conversationId: unknown }, context: unknown): Promise<PersonNow | { refusal: string }> => {
      if (harness.value === undefined) return { host: filesHere(), cwd: process.env.HOME ?? "/" };
      const env = await machine(String(api.conversationId), context).catch(() => undefined);
      if (env === undefined) {
        // No environment for this conversation (the machine is not held with Work right now): the files this
        // process can open are the ones we have, and the answer says so rather than pretending.
        reportWarning("pc.subagents: the machine's files are not reachable from this chat; reading this Pi's own files instead");
        return { host: filesHere(), cwd: process.env.HOME ?? "/" };
      }
      // WHERE THE PERSON'S HOME IS. On a slice the agents' user isn't the person: it works in a home of its own, the one
      // this server is given too, and the release names the person's. That machine isn't asked: the answer would come
      // from the agents' user, and it decides whose files are read. Any other is asked, once per conversation (a chat
      // in a project still has the person's global agent files; its folder would give the project's instead).
      const { id } = env as unknown as { id: string };
      const theirs = personHomeOnSlice(env);
      const onSlice = theirs !== undefined;
      const asksHere = onASlice();
      const at = String(api.conversationId) + " " + id;
      let home = onSlice ? theirs : homes.get(at);
      if (home === undefined) {
        const answer = await homeOf(env as PersonEnv, context);
        if (typeof answer !== "string") return answer;
        home = answer;
        homes.set(at, home);
      }
      // A FOLDER'S OWN AGENTS AND SETTINGS WAIT FOR THE PERSON'S YES, as its skills do (his choice 12, 2026-12-25): one of
      // them can take the place of his agent of the same name. On every machine; a member's own box is always a no.
      let word: "yes" | "no" | "unknown" | undefined;
      let folder = env.cwd;
      const project = async () => {
        const judged = await judgedBy(String(api.conversationId), env, context);
        // Which folder it is can't be told: nobody can have said yes to it.
        if (judged === undefined) {
          word = "no";
          return false;
        }
        folder = judged;
        word = await folderWord(folder, home, env, context);
        return word === "yes";
      };
      const person = await readPersonFiles(env as PersonEnv, context, { home, ...(asksHere ? { project, others: [REWIND_FILE] } : {}) });
      // A member's box is a no nobody gave: their chat says once that the folder's files are left out.
      const asks = !("refusal" in person) && person.withheld !== undefined && (word === "unknown" || (id !== THIS_DEVICE && !ADDED.test(id)));
      held.set(String(api.conversationId), { at: Date.now(), folder: asks ? { machine: id, folder } : undefined });
      if ("refusal" in person) return person;
      ownRule?.seen(person.cwd, { env, agentDir: person.agentDir });
      return {
        host: filesThere(person),
        cwd: person.cwd,
        machine: id,
        env: await envOf(env as PersonEnv, context),
        ...(onSlice || asksHere ? { trustFiles: () => trustFilesOf(home, env, context) } : {}),
        ...(person.withheld === undefined ? {} : { withheld: true }),
      };
    };

    const open = globalThis as Record<symbol, unknown>;
    self.open(
      async () =>
        (open[PROJECT_HELD] = async (conversation: unknown, context: unknown) => {
          const last = held.get(String(conversation));
          if (last === undefined || Date.now() - last.at > HELD_MS) await person({ conversationId: conversation }, context);
          return held.get(String(conversation))?.folder;
        }),
      (mine) => {
        if (open[PROJECT_HELD] === mine) delete open[PROJECT_HELD];
      },
    );

    /**
     * A file of `.pi` as the conversation's folder brings it, or `other` on the same machine. Undefined, and never a throw:
     * there is none, it can't be read, or nobody said yes. That of `other` is read under the real path the yes was asked for,
     * and not through a link that leads out of it.
     */
    const broughtFile = async (conversation: string, name: string, context: unknown, other?: string): Promise<string | undefined> => {
      try {
        const env = await machine(conversation, context);
        if (env === undefined || !onASlice()) return undefined;
        const real = other === undefined ? undefined : await env.canonicalPath(other, context);
        if (real?.ok === false) return undefined;
        const asked = join(real?.value ?? env.cwd, ".pi", name);
        if (!(await env.fileInfo(asked, context)).ok) return undefined;
        const at = real === undefined ? undefined : await env.canonicalPath(asked, context);
        if (at?.ok === false) return undefined;
        const path = at?.value ?? asked;
        const folder = real?.value ?? (await judgedBy(conversation, env, context));
        if (real !== undefined && !path.startsWith(join(real.value, "/"))) {
          reportWarning("pc.subagents: " + asked + " doesn't count — it is a link that leads out of its folder");
          return undefined;
        }
        const home = personHomeOnSlice(env) ?? (await homeOf(env, context));
        if (folder === undefined || typeof home !== "string" || (await folderWord(folder, home, env, context)) !== "yes") return undefined;
        const text = await readFolderFile(env, path, context);
        if (text.ok) return text.value;
        reportWarning("pc.subagents: " + path + " doesn't count — " + (text.error.message ?? text.error.code));
      } catch (error) {
        reportWarning("pc.subagents: the folder's " + name + " could not be read — " + (error instanceof Error ? error.message : String(error)));
      }
      return undefined;
    };
    /** One of FILES_FOR_OTHERS as the conversation's folder brings it. */
    const projectFile = async (conversation: unknown, name: unknown, context: unknown): Promise<string | undefined> =>
      typeof name === "string" && FILES_FOR_OTHERS.includes(name) ? await broughtFile(String(conversation), name, context) : undefined;
    self.open(
      async () => (open[PROJECT_FILE] = projectFile),
      (mine) => {
        if (open[PROJECT_FILE] === mine) delete open[PROJECT_FILE];
      },
    );

    // The picks, for the page: read when the harness opens, and after each one.
    const picked = self.get(PicksHere, {});
    const tellPicks = async () => {
      const durable = harness.value?.durable;
      if (durable === undefined) return;
      const picks = await readPicks(durable as never, BACKGROUND_CONTEXT);
      await picked.tell(Object.entries(picks).map(([conversation, { name }]) => ({ conversation, name })), BACKGROUND_CONTEXT);
    };
    const tellPicksNow = () => void tellPicks().catch(() => {});
    tellPicksNow();
    self.on(harness, tellPicksNow);

    /** What a conversation runs as: its pick, else a subagent's own type, else the person's settings. */
    const chat = async (conversation: string, context: unknown): Promise<(RunsAs & { readonly reached: boolean }) | { refusal: string; name: string }> => {
      const durable = harness.value?.durable;
      const rows = durable === undefined ? {} : await readRows(durable as never, context as never);
      const picks = durable === undefined ? {} : await readPicks(durable as never, context as never);
      // As in the CLI, a subagent is offered the types of the chat it all began in.
      let first = conversation;
      const seen = new Set<string>();
      for (let row = rows[first]; row !== undefined && !seen.has(first); row = rows[first]) {
        seen.add(first);
        first = row.parent;
      }
      const name = picks[conversation]?.name ?? rows[conversation]?.type ?? DEFAULT_PROFILE;
      const files = await person({ conversationId: first }, context);
      if ("refusal" in files) return { refusal: files.refusal, name };
      const { registry } = personRules(files.host, files.cwd, files.settings);
      const goesBy = await modelsAt(conversation, context);
      return {
        registry,
        reached: files.env !== undefined,
        main: first === conversation,
        name,
        patterns: (await modelListOf(rows, conversation, async (at) => pickedModels(picks[at], registry))).models ?? goesBy.settings().enabledModels ?? [],
      };
    };
    /** The list of the profile picked in a conversation, if there is one and its type is still offered. */
    const pickedNow = async (durable: unknown, conversation: string): Promise<readonly string[] | undefined> => {
      const pick = (await readPicks(durable as never, BACKGROUND_CONTEXT))[conversation];
      if (pick?.models === undefined) return undefined;
      const now = await chat(conversation, BACKGROUND_CONTEXT);
      // While the person's files can't be read the list kept with the pick stands: never the person's own in its place.
      return "refusal" in now || !now.reached ? pick.models : pickedModels(pick, now.registry);
    };
    profiles = {
      list: async (conversation, context) => {
        const now = await chat(conversation, context);
        if ("refusal" in now) return { profiles: [], refusal: now.refusal };
        return { profiles: await listOf(now, await modelsAt(conversation, context), offers(), context) };
      },
      pick: async (conversation, name, context) => {
        const durable = harness.value?.durable;
        const now = await chat(conversation, context);
        if ("refusal" in now) throw new Error(now.refusal);
        if (durable === undefined) throw new Error("this chat is closed");
        const config = now.registry.get(name);
        if (name !== DEFAULT_PROFILE && config === undefined) throw new Error(`unknown agent type ${name}`);
        await keepPick(durable as never, conversation, name, config, context as never);
        await tellPicks();
      },
      label: async (conversation, at, context) => {
        const now = await chat(conversation, context);
        // The name stays, and a press on it says why the files can't be read.
        if ("refusal" in now) return { name: now.name, label: now.name };
        return labelOf(now, at, await modelsAt(conversation, context), offers(), context);
      },
      step: async (conversation, at, back, context) => {
        const now = await chat(conversation, context);
        if ("refusal" in now) return { said: now.refusal };
        return stepOf(now, at, back, await modelsAt(conversation, context), offers(), context);
      },
    };

    /** Nobody to ask: no question of a helper outlives its run here. */
    let asksFailed = false;
    let asksSeen = false;
    const loadedAt = Date.now();
    const openAsks = async (helper: string, context: object): Promise<string[]> => {
      try {
        const ask = (globalThis as Record<symbol, unknown>)[OPEN_ASKS] as OpenAsks | undefined;
        // Its plugin is still being loaded, or loaded anew: an answer "none" would end the wait for a question that is open.
        if (ask === undefined && (asksSeen || Date.now() < loadedAt + ASKS_LOAD_MS)) throw new Error("the plugin that asks is not there now");
        asksSeen ||= ask !== undefined;
        return (await ask?.(conversationId(helper as ConversationKey), context)) ?? [];
      } catch (error) {
        // Asked again and again: the log has it once.
        if (!asksFailed) reportWarning("pc.subagents: a helper's open questions could not be read — " + (error instanceof Error ? error.message : String(error)));
        asksFailed = true;
        throw error;
      }
    };

    const engine = createRoamEngine({
      asks: {
        open: openAsks,
        takeBack: async (helper: string, context: object) => {
          let answered = 0;
          for (const request of await openAsks(helper, context))
            await chord(async (ctx) => {
              const { status } = await (await ctx.get(SessionRequestWrites, { session: runtime.value!.session })).withdraw({ request: request as never }, ctx);
              if (status !== "closed") answered++;
            }, context as never).catch(() => void answered++);
          // Answered a moment before: that answer comes, and would start the helper again. TaskStop says so.
          if (answered > 0) throw new Error("a question could not be taken back");
        },
      },
      waits: (helper, on) => {
        if (waiting.get(helper) === on) return;
        if (on === undefined) waiting.delete(helper);
        else waiting.set(helper, on);
        noteNow();
      },
      offList: async (conversation, model, context) => offList((await listNow(conversation)).models, model, (list) => modelsOf(list, offers(), context)),
      session: {
        settings,
        harness,
        given,
        agent: {
          get granted() {
            const agent = objects()?.agent as unknown as { granted?: ReadonlySet<string> } | undefined;
            return agent?.granted;
          },
          addAgent: async (row, context) => {
            const made = await agentFor("spawn").addAgent(row, context);
            void noteUntilTold(String((row as { conversation: unknown }).conversation));
            return made;
          },
          archiveAgent: (change, context) => agentFor("archive").archiveAgent(change, context),
          setModel: (change, context) => agentFor("configure").setModel(change, context),
          setTools: (change, context) => agentFor("configure").setTools(change, context),
          get subagents() {
            return objects()?.agent?.subagents;
          },
          get archivedSubagents() {
            return objects()?.agent?.archivedSubagents;
          },
        },
      },
      rules: {
        models,
        modelsIn: (conversation, folder, context) => modelsAt(conversation, context, folder),
        hereNow: (settings, context) => hereNow(settings, offers(), context),
        host: filesHere(),
        cwd: () => process.env.HOME ?? "/",
        machine,
        ownInstructions: {
          projectFiles: ownRule !== undefined,
          // THE METHOD IS ASKED, NEVER A FILE READ HERE: whether the person already said yes to these exact bytes.
          allowed: async (asked: NeedsAYes, context: unknown, copies) => {
            if (ownRule !== undefined) return await ownRule.allowed(asked, context, copies);
            // No plugin that asks: no yes.
            const ask = (globalThis as Record<symbol, unknown>)[HAS_A_YES] as
              | ((question: NeedsAYes, context: unknown) => Promise<boolean>)
              | undefined;
            try {
              return (await ask?.(asked, context)) === true;
            } catch (error) {
              // The person is told once here, and the engine's own sentence says the question could not be asked: a
              // throw is not a no and never a yes, so it must not read as one (ROW6-DESIGN.md 14).
              reportWarning("pc.subagents: the question about " + asked.file + " could not be asked — " + (error instanceof Error ? error.message : String(error)));
              throw error;
            }
          },
          offer: (look) => {
            const open = globalThis as Record<symbol, unknown>;
            self.open(
              async () => (open[NEEDS_A_YES] = look),
              (mine) => {
                if (open[NEEDS_A_YES] === mine) delete open[NEEDS_A_YES];
              },
            );
          },
        },
        folders: {
          offer: (look) => {
            const open = globalThis as Record<symbol, unknown>;
            self.open(
              async () => (open[FOLDER_TO_ASK] = look),
              (mine) => {
                if (open[FOLDER_TO_ASK] === mine) delete open[FOLDER_TO_ASK];
              },
            );
          },
        },
        person,
      },
    });

    /**
     * How a conversation goes on when its model fails (`walkOf`). Read from the store, not the engine's memory: after a
     * restart a helper can fail before anyone calls a tool.
     */
    const listNow = async (conversation: string): ReturnType<typeof walkOf> => {
      const durable = harness.value?.durable;
      if (durable === undefined) return { rounds: false };
      const rows = await readRows(durable as never, BACKGROUND_CONTEXT);
      return walkOf(rows, conversation, (at) => pickedNow(durable, at));
    };
    /**
     * The list of a conversation's project, each entry as "provider/id": whoever asks passes over a "*" in the id, and
     * matches one in the provider in its own way. Undefined: the project brings none, or none of it is here, plain names
     * too, and whoever asks reads the person's own.
     */
    const projectList = async (conversation: string): Promise<readonly string[] | undefined> => {
      const list = (await modelsAt(conversation, BACKGROUND_CONTEXT)).settings().enabledModels ?? [];
      if (JSON.stringify(list) === JSON.stringify(models.settings().enabledModels ?? [])) return undefined;
      // Not told in time which models there are: the plain names of the list still count.
      const there = await spelled(list).catch(() => list.filter((pattern) => /^[^/*?[\]]+\/[^*?[\]]+$/.test(pattern)));
      return there.length === 0 ? undefined : there;
    };
    /** `list` as the models here that it means, worked out as for ctrl+p. */
    const spelled = async (list: readonly string[]) =>
      (await modelsOf(list, offers(), BACKGROUND_CONTEXT)).scope.map(({ model, thinkingLevel }) => `${model.provider}/${model.id}${thinkingLevel === undefined ? "" : `:${thinkingLevel}`}`);
    const asked = globalThis as Record<symbol, unknown>;
    self.open(
      async () =>
        (asked[HELPER_MODELS] = async (conversation: string) => {
          const { rounds, models: list } = await listNow(conversation);
          return !rounds ? undefined : (list ?? (await projectList(conversation)));
        }),
      (mine) => {
        if (asked[HELPER_MODELS] === mine) delete asked[HELPER_MODELS];
      },
    );
    self.open(
      async () =>
        (asked[CHAT_MODELS] = async (conversation: string) => {
          const { rounds, models: picked } = await listNow(conversation);
          if (rounds) return undefined;
          // Without a list of its profile a chat goes by its project's, as in the CLI.
          const own = picked ?? (await projectList(conversation));
          if (own === undefined) return undefined;
          // Whoever asks reads "provider/id" and a "*" in the provider. Any wider pattern is worked out here, as for ctrl+p.
          if (own.every((pattern) => /^[^/]+\/[^*?[\]]+$/.test(pattern))) return own;
          // Not told in time which models there are: the exact ones of the list still count.
          const here = await spelled(own).catch(() => []);
          return here.length === 0 ? own : here;
        }),
      (mine) => {
        if (asked[CHAT_MODELS] === mine) delete asked[CHAT_MODELS];
      },
    );

    self.open(
      async () => (asked[HELPER_PARTS] = helperPartsNow.bind(undefined)),
      (mine) => {
        if (asked[HELPER_PARTS] === mine) delete asked[HELPER_PARTS];
      },
    );

    // The engine's own tasks (the anchor and the carrier that resumes after a restart) and its four tools, and Pi's
    // grep, find and ls, in every conversation of the session.
    offer(self, engine, [piTools()]);
  });
});
