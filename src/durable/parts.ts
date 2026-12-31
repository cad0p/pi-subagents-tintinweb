/**
 * parts.ts — which of Pi Roam's parts an agent runs with, and which of their tools: its file's `extensions:`,
 * `exclude_extensions:`, `ext:` entries, `tools:` and `disallowed_tools:`, by the CLI's own rules
 * (`shared/extension-scope.ts`).
 *
 * Pi Roam calls an extension by its own name (`pc.napkin`); an agent file was written for the CLI (`pi-napkin`). A
 * part answers to both. It stays or goes whole: one that asks before a tool runs holds the tool and the question.
 */
import type { Extension, RegistrySnapshot } from "@earendil-works/pi-durable";
import { extensionScope, SUBAGENT_TOOL_NAMES, toolNameMatcher } from "../shared/index.js";
import { HOST_LIST, HOST_SEND } from "./host-messages.js";

/** What an agent's file says about its tools and extensions, as its row keeps it. */
export type HelperParts = {
  extensions: true | string[] | false;
  excludeExtensions?: string[];
  extSelectors?: string[];
  disallowedTools?: string[];
  /** Pi's own tools it names; null: all. */
  tools: string[] | null;
  /** Whether it may start agents: without, it is offered neither Agent nor TaskStop. */
  spawns: boolean;
};

type Tool = NonNullable<Extension["tools"]>[number];

/** The CLI's extensions and the Pi Roam parts that do the same: a part's name, or what it starts with up to a dot. */
const CLI_NAMES: Readonly<Record<string, readonly string[]>> = {
  "pi-steering": ["pc.steering"],
  "pi-napkin": ["pc.napkin", "pc.distill"],
  "napkin-context": ["pc.napkin"],
  distill: ["pc.distill"],
  "pi-heartbeat": ["pc.timers"],
  "navigate-tree": ["pi-tree-navigator"],
  "pi-fallback-provider": ["fallback-accounts"],
  "bash-timeout": ["pc.bashtimeout"],
  "git-editor-env": ["pc.giteditor"],
  "system-prompt": ["pc.systemprompt"],
  "session-name-notice": ["pc.sessionname"],
  "classification-guideline": ["pc.classification"],
  "builtin:codemode": ["codemode"],
  "builtin:mcp": ["pi.mcp"],
};

/** The CLI's extensions without a part here: naming one changes nothing, and is no mistake. */
const CLI_ONLY = [
  "agent-launch-gate", "autopatch", "builtin:tool-search", "cache-warming-policy", "codemode-workers", "escalation-gate",
  "malloc-env", "mcp-env", "memtrace", "mistral-vibe-billing", "pi-background-work", "pi-context-view",
  "pi-steering-github", "pi-timestamps", "pi-usage", "provider-trace", "secret-read-guard", "session-breakdown",
  "uv-tree-redirect-guard",
];

/** What isn't an extension in the CLI: Pi itself, the server's own, and this engine. No agent file switches it. */
const PI_ITSELF = [
  "fit-images", "memberframe", "pc-chat-full", "pc.cache-miss", "pc.host.left-gate", "pc.notify", "pc.prompt", "pc.retryhint",
  "pc.subagents",
  "pi.agent-to-agent", "pi.docs.agent", "pi.environments", "pi.harness.inputs", "pi.harness.replies",
  "pi.harness.things", "pi.mentions", "pi.prompt", "pi.providers", "pi.sessions", "pi.subagents.tasks", "pi.tools.coding",
];

/** Pi Roam's tools for other chats that ours call: an agent has them as long as it has one of ours that does. */
const CALLED_BY_OURS: ReadonlyMap<string, readonly string[]> = new Map([
  [HOST_SEND, [SUBAGENT_TOOL_NAMES.SEND_MESSAGE]],
  [HOST_LIST, [SUBAGENT_TOOL_NAMES.SEND_MESSAGE, SUBAGENT_TOOL_NAMES.LIST_AGENTS]],
]);

const PI_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
const SPAWN_PAIR = new Set<string>([SUBAGENT_TOOL_NAMES.AGENT, SUBAGENT_TOOL_NAMES.TASK_STOP]);
const OUR_TOOLS = new Set<string>(Object.values(SUBAGENT_TOOL_NAMES));

const under = (part: string, name: string) => part === name || part.startsWith(name + ".") || part.startsWith(name + ":") || part.startsWith(name + "@");

/**
 * THE ONE PART THAT IS NOT AN EXTENSION'S TO TAKE OR GIVE (pc-tenant patch 0055). It is the check that fails closed when
 * steering cannot load: with it and no steering it refuses every call after 60 s; with steering and without it a broken
 * steering runs unjudged — the hole 0055 closed. So it follows steering exactly: the file keeps steering, it stays; the
 * file drops steering, it goes with it. A file that names it by itself changes nothing.
 */
const RULES_FIRST = "pi.harness.rules-first";

/** Every name a part answers to in an agent file: its own, its plugin's and the CLI's. */
function namesOf(part: string): string[] {
  const name = part.toLowerCase();
  // "acme.notes.tools" is "acme.notes" and "acme" too, but never the bare "pi" or "pc" of Pi Roam's own.
  const plugins = [...name.matchAll(/[.:@]/g)].map(({ index }) => name.slice(0, index)).filter((one) => one !== "" && one !== "pi" && one !== "pc");
  return [
    name,
    ...plugins,
    ...Object.entries(CLI_NAMES).flatMap(([cli, parts]) => (parts.some((one) => under(name, one)) ? [cli] : [])),
  ];
}

/** What the steering rules answer to: the CLI's name for them and Pi Roam's. */
export const STEERING_NAMES: readonly string[] = namesOf("pc.steering.gate");

/** Whether `file` takes anything away. */
export function narrows(file: HelperParts): boolean {
  return (
    file.extensions !== true ||
    file.tools !== null ||
    !file.spawns ||
    [file.excludeExtensions, file.extSelectors, file.disallowedTools].some((list) => list !== undefined && list.length > 0)
  );
}

/**
 * What of `installed` an agent with `file` runs with; `offered` are the tools this host gives an agent at all.
 */
export function partsOf(
  file: HelperParts,
  installed: RegistrySnapshot,
  offered: ReadonlySet<string>,
): { extensions: Extension[]; tools: Tool[] } {
  // Paths count by their name alone: Pi Roam loads no file of an agent's.
  const scope = extensionScope(file, "/");
  const disallowed = toolNameMatcher(file.disallowedTools ?? []);
  const isAsked = (part: string, tool: string): boolean => {
    if (OUR_TOOLS.has(tool)) return file.spawns || !SPAWN_PAIR.has(tool);
    const callers = CALLED_BY_OURS.get(tool);
    if (callers !== undefined) return callers.some((own) => !disallowed(own));
    if (file.tools?.includes(tool) === true) return true;
    if (PI_TOOLS.has(tool)) return file.tools === null;
    const names = namesOf(part);
    return scope.keeps(names) && scope.offers(names, tool);
  };
  // THE FILE'S OWN WORD, never the install's (reader, 2026-12-25: asked of the install, a slice whose steering had not
  // loaded found no steering to keep, so every file looked like one that drops it and the check went with it — agents ran
  // unjudged, which is the one thing 0055 exists to prevent). If the file asks to keep steering, rules-first stays, so it
  // fails closed when steering cannot load; if it does not, both go. Every file may
  // take steering away, as in the CLI (Pier, 2026-12-24 15:27Z: "No it must be all off"), and Pi Roam refuses such a file
  // in plain words until the person's yes for it exists (engine.ts, right after the plan).
  const keepsSteering = scope.keeps(STEERING_NAMES);
  const extensions = (installed.installed() as readonly Extension[]).filter(
    ({ name }) => (under(name, RULES_FIRST) ? keepsSteering : PI_ITSELF.some((one) => under(name, one)) || scope.keeps(namesOf(name))),
  );
  const tools = new Map<string, Tool>();
  // The last part that has a tool of a name gives it.
  for (const { name, tools: own } of extensions)
    for (const tool of own ?? []) {
      if (offered.has(tool.name) && isAsked(name, tool.name) && !disallowed(tool.name)) tools.set(tool.name, tool);
      else tools.delete(tool.name);
    }
  return {
    // Code mode hides the tools its scripts call: without the tool to run one, they are called directly.
    extensions: tools.has("codemode") ? extensions : extensions.filter(({ name }) => name !== "codemode"),
    tools: [...tools.values()],
  };
}

/** What `file`, an agent of type `type`, names that isn't here, in the CLI's words. */
export function partWarnings(type: string, file: HelperParts, installed: RegistrySnapshot): string[] {
  const scope = extensionScope(file, "/");
  const all = (installed.installed() as readonly Extension[]).map(({ name }) => namesOf(name));
  const known = [...CLI_ONLY, ...Object.keys(CLI_NAMES)];
  return scope.warnings(
    type,
    new Set([...all.filter((names) => scope.keeps(names)).flat(), ...CLI_ONLY]),
    new Set([...all.flat(), ...known]),
  );
}
