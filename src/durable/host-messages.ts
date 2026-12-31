/**
 * Pi Roam's own tools for other chats (`pi.agent-to-agent`), as an agent that has SendMessage sees them. There is one
 * way to write to a chat and one list of them, as in the CLI: SendMessage and ListAgents. Pi Roam's `send` and `list`
 * are left out of what scripts can call and find, and its texts name ours. So is its `stop`, for every agent: as in the
 * CLI, an agent stops its own agents and all below them (TaskStop), and no other chat. All three stay installed:
 * SendMessage and ListAgents call two of them themselves, and a script that was under way goes on. `answer` gives a
 * chat's newest answers only, so it goes too where Pi Roam's `read` takes a `chat` (cad0p/pc-tenant patch 0178), which
 * searches and reads the whole of it by the same right. `inbox` stays: no tool of ours does that.
 */

import { SUBAGENT_TOOL_NAMES } from "../shared/index.js";

const NAMESPACE = "pi__agent_to_agent__messages";
export const HOST_SEND = NAMESPACE + "__send";
export const HOST_LIST = NAMESPACE + "__list";
export const HOST_ANSWER = NAMESPACE + "__answer";
const HOST_STOP = NAMESPACE + "__stop";
/** Pi Roam's reader of an agent's own history; with `chat` of another chat's. */
export const HOST_READ = "pi__context__tools__read";

const { SEND_MESSAGE, LIST_AGENTS, TASK_STOP } = SUBAGENT_TOOL_NAMES;
const OURS: ReadonlyMap<string, string> = new Map([
  [HOST_SEND, SEND_MESSAGE],
  [HOST_LIST, LIST_AGENTS],
]);

type Tool = { readonly name: string; readonly description?: string; readonly parameters?: object };
type Namespace = { readonly name: string; readonly description: string; readonly instructions?: string };
type AgentView = {
  readonly callable: readonly Tool[];
  readonly extensions: readonly { readonly namespace?: Namespace }[];
};

/** Whether this agent has both of ours; one whose file leaves one out keeps Pi Roam's two. */
const hasOurs = ({ callable }: Pick<AgentView, "callable">): boolean =>
  [...OURS.values()].every((name) => callable.some((tool) => tool.name === name));

/** Whether this agent may read another chat with `HOST_READ`: an older Pi Roam's reads its own history alone. */
export const readsChats = ({ callable }: Pick<AgentView, "callable">): boolean => {
  const parameters = callable.find(({ name }) => name === HOST_READ)?.parameters as { properties?: object } | undefined;
  return parameters?.properties !== undefined && Object.hasOwn(parameters.properties, "chat");
};

/** `text` with our tools where it names the ones left out. */
const renamed = (text: string): string => {
  let out = text.replaceAll(HOST_SEND + " to that session", SEND_MESSAGE + ' to "session:<that session>"');
  for (const [host, own] of OURS) out = out.replaceAll(host, own);
  return out;
};

const withoutStop = (namespace: Namespace): Namespace => ({
  ...namespace,
  description: namespace.description.replace("message, read the answers of and stop", "message and read the answers of"),
});

const inOurWords = (reads: boolean) => (namespace: Namespace): Namespace => ({
  ...namespace,
  // The prompt shows about 95 characters of it.
  description: reads
    ? `Agent to agent: this session's inbox. To write to a session, use ${SEND_MESSAGE}.`
    : `Agent to agent: read other sessions' answers. To write to a session, use ${SEND_MESSAGE}.`,
  instructions:
    `\`session\` is a session's id: from ${LIST_AGENTS}. To write to a session, use ${SEND_MESSAGE} with to: "session:<id>"; ` +
    "each message a session sent you allows one back. A refusal says why." +
    (reads ? ` To read a session you may write to, use ${HOST_READ} with chat: "session:<id>".` : ""),
});

/** The agent as code mode shows it to the model: without Pi Roam's `stop`, and its `send` and `list` where it has ours. */
export function withOneWayToWrite<A extends AgentView>(agent: A): A {
  const ours = hasOurs(agent);
  const reads = readsChats(agent);
  const hidden = (name: string): boolean => name === HOST_STOP || (ours && OURS.has(name)) || (reads && name === HOST_ANSWER);
  if (!agent.callable.some(({ name }) => hidden(name))) return agent;
  const inWords = ours ? inOurWords(reads) : withoutStop;
  return {
    ...agent,
    callable: agent.callable
      .filter(({ name }) => !hidden(name))
      .map((tool) =>
        ours && tool.name.startsWith(NAMESPACE + "__") && tool.description !== undefined ? { ...tool, description: renamed(tool.description) } : tool,
      ),
    extensions: agent.extensions.map((extension) =>
      extension.namespace?.name === NAMESPACE ? { ...extension, namespace: inWords(extension.namespace) } : extension,
    ),
  };
}

/** Pi Roam's section on mail from another chat, naming our tool for the reply. */
export const answersWithOurs = {
  kind: "section",
  section: "a2a",
  wrap: (section: any) => ({
    ...section,
    render: async (input: any, context: unknown) => {
      const text: string | undefined = await section.render(input, context);
      return text === undefined || !hasOurs(input.agent) ? text : renamed(text);
    },
  }),
};

const ROAM_SEND = "pi__subagents__tools__send";

/** Pi Roam's section on who wrote, naming our tool where it names its own for writing to an agent of the chat. */
export const sendersWithOurs = {
  kind: "section",
  section: "senders",
  wrap: (section: any) => ({
    ...section,
    render: async (input: any, context: unknown) => {
      const text: string | undefined = await section.render(input, context);
      const has = input.agent.callable.some(({ name }: Tool) => name === SEND_MESSAGE);
      return has ? text?.replaceAll(ROAM_SEND, SEND_MESSAGE) : text;
    },
  }),
};

/** What an agent reads that calls one of the four by its name all the same. */
const hintFor = (name: string): string =>
  name === HOST_STOP
    ? `No agent stops another chat: ${HOST_STOP} is not offered here. ${TASK_STOP} stops an agent you started, or one below it. To ask another chat to stop, write to it. Nothing was stopped.`
    : name === HOST_SEND
    ? `Use ${SEND_MESSAGE}({ to: "session:<id>", message }) to write to another chat, directly or in a script: ${HOST_SEND} is not offered here. Nothing was delivered.`
    : name === HOST_ANSWER
    ? `Use ${HOST_READ}({ chat: "session:<id>", mode: "tail" }) for what a chat said last: ${HOST_ANSWER} is not offered here.`
    : `Use ${LIST_AGENTS}({}) for the chats you may write to: ${HOST_LIST} is not offered here.`;

/** Code mode's tool, whose scripts don't see the four; a script that failed for naming one is told what to use. */
export const scriptsWriteOurWay = {
  kind: "tool",
  tool: "codemode",
  wrap: (tool: any) => ({
    ...tool,
    execute: async (args: any, api: any, context: unknown) => {
      const view = new Proxy(api, {
        get: (target, key) => (key === "agent" ? async (at: unknown) => withOneWayToWrite(await target.agent(at)) : Reflect.get(target, key, target)),
      });
      const result = await tool.execute(args, view, context);
      if (result?.isError !== true) return result;
      const said = JSON.stringify(result.output ?? "");
      const named = [...OURS.keys(), HOST_STOP, HOST_ANSWER].filter((name) => said.includes(name + " does not exist"));
      if (named.length === 0) return result;
      return { ...result, output: [...(result.output ?? []), ...named.map((name) => ({ type: "text", text: hintFor(name) }))] };
    },
  }),
};

/** The same for a call the model makes directly, which Pi Roam refuses as "not available". */
export async function hintOnHostTool(
  call: { readonly name: string; readonly parent?: unknown },
  result: { readonly diagnostics?: readonly { readonly code: string }[] },
  api: { agent(context: unknown): Promise<AgentView> },
  context: unknown,
): Promise<unknown> {
  if (call.parent !== undefined || !(call.name === HOST_STOP || call.name === HOST_ANSWER || OURS.has(call.name))) return undefined;
  const diagnostics = result.diagnostics ?? [];
  if (!diagnostics.some(({ code }) => code === "tool_unavailable")) return undefined;
  const agent = await api.agent(context).catch(() => undefined);
  if (agent === undefined || !(call.name === HOST_STOP || (call.name === HOST_ANSWER ? readsChats(agent) : hasOurs(agent)))) return undefined;
  return { ...result, diagnostics: diagnostics.map((one) => (one.code === "tool_unavailable" ? { ...one, message: hintFor(call.name) } : one)) };
}
