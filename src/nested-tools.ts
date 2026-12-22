/**
 * nested-tools.ts — the child-safe delegation tools every manager-spawned
 * subagent gets: `ListAgents` and `SendMessage` always, `Agent` and `TaskStop`
 * only when the agent opts into nesting (`allowed_subagents`) and the branch
 * still has depth left.
 *
 * These are injected as the child session's `customTools`, so the main session's
 * tool spec cost stays zero. The split is structural, not a refusal: a leaf, or
 * an agent that never opted in, is given the messaging pair and no spawn tool
 * (which is what makes `maxSubagentDepth` 0/1 mean "nesting off" rather than
 * "nesting always fails").
 *
 * The spawn tool resolves agent types from a registry built for the branch's own
 * config root instead of the process-global one. Addressing is the process-wide
 * one the main session uses: a nested `SendMessage` reaches any agent in the
 * process, and `ListAgents` lists every one of them, so any-to-any steering is
 * usable from a child as well.
 *
 * This fork launches background runs only, so — unlike upstream's foreground
 * path — the Agent tool always returns an id. Nothing blocks on a child: a
 * parent ends its turn and is woken with each child's result, or asks
 * `ListAgents` what is still running.
 */

import { resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { type AgentSession, defineTool, type ExtensionAPI, type ExtensionContext, getAgentDir, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { broadcastText, wildcardNoMatchText } from "./agent-access.js";
import { type AgentResolution, shortAgentId } from "./agent-id.js";
import type { DeliverOptions } from "./agent-manager.js";
import { agentRef, assertAgentName } from "./agent-name.js";
import { createListAgentsTool } from "./agent-roster.js";
import { createTaskStopTool } from "./agent-stop.js";
import { buildAgentToolDescription, buildTypeListText, getOrBuildAgentToolSpec, SEND_MESSAGE_TOOL } from "./agent-tools-text.js";
import { buildAgentRegistry, getAgentConfigIn, getAvailableTypesIn, isValidTypeIn, resolveTypeIn } from "./agent-types.js";
import { isStrictAgentFilesEnabled, loadCustomAgents } from "./custom-agents.js";
import { deliveryText } from "./delivery-text.js";
import type { ForkAnchor } from "./fork.js";
import { removedParamError, resolveAgentInvocationConfig } from "./invocation-config.js";
import { resolveSpawnModel } from "./model-resolver.js";
import { modelScopeWarning } from "./model-scope.js";
import { resolveAddress } from "./peer-protocol.js";
import { activePeer, listPeers, peerRoster, sendToPeer } from "./peer-transport.js";
import { FORK_TYPE, isForkType } from "./shared/default-agents.js";
import { DEFAULT_SETTINGS } from "./shared/settings.js";
import type { AgentConfig, AgentInvocation, AgentRecord, DeliverOutcome, IsolationMode, ThinkingLevel } from "./types.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

/**
 * Hard ceiling on nesting for every branch: main session = 0, its subagents = 1,
 * their children = 2. `0`/`1` disables nesting entirely. Set from
 * `subagents.json` (`maxSubagentDepth`). Read when a subagent session is built,
 * so a change applies to sessions started after it.
 */
let maxSubagentDepth = DEFAULT_SETTINGS.maxSubagentDepth;

export function getMaxSubagentDepth(): number { return maxSubagentDepth; }
export function setMaxSubagentDepth(n: number): void { maxSubagentDepth = Math.max(0, Math.floor(n)); }

/** Spawn options a nested tool hands the manager. A subset of the manager's
 *  SpawnOptions plus the branch metadata it must carry down. */
export interface NestedSpawnOptions {
  name?: string;
  description: string;
  model?: Model<any>;
  maxTurns?: number;
  /** The nested fork's cut point, captured in the tool call before it awaits anything (#267). */
  forkAnchor?: ForkAnchor;
  thinkingLevel?: ThinkingLevel;
  isolation?: IsolationMode;
  /** The call's `cwd`, as given: the manager resolves it against this child's directory and checks it (#360). */
  cwd?: string;
  invocation?: AgentInvocation;
  /** Nesting depth of the CHILD being spawned. */
  depth: number;
  parentAgentId: string;
  maxSubagentDepth: number;
  configCwd: string;
  rootSessionId?: string;
  /** Resolved from this branch's registry; the run must not re-resolve it globally. */
  agentConfig?: AgentConfig;
  onSessionCreated?: (session: AgentSession) => void;
}

/** The manager surface nested tools need. Structural so tests can fake it. */
export interface NestedAgentManager {
  spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: string, prompt: string, options: NestedSpawnOptions): string;
  deliver(id: string, text: string, options?: DeliverOptions): Promise<DeliverOutcome>;
  /** Why the last delivery to a record was refused, when it was. */
  refusalOf(id: string): string | undefined;
  /** pi's "Could not restore model …" from the record's last reopen, once (#264). */
  modelFallbackOf(id: string): string | undefined;
  getRecord(id: string): AgentRecord | undefined;
  /** The run's session file, as soon as the run reports it — ordered after the report, not after the session. */
  sessionFileOf(id: string): Promise<string | undefined>;
  /** Resolve a caller-supplied name, id or prefix; addressing is process-wide, ownership is not applied. */
  resolveRecord(idOrPrefix: string): AgentResolution<AgentRecord> | undefined;
  /** True while a draining activation still holds the run; its children stay with it. */
  isDraining(id: string): boolean;
  listAgents(): AgentRecord[];
  /** Stop one record: true when the stop was taken, false when it had already settled. `by` names a model's or extension's stop. */
  abort(id: string, mode?: "stop" | "pause", by?: AgentRecord["stoppedBy"]): boolean;
  /** Ids a reload is handing over, for a query that resolves to no record. */
  adoptingIdsFor(idOrPrefix: string): string[];
  /** Hand a message to the main session, waking it when it is idle. Returns the tool text. */
  sendToMain(pi: ExtensionAPI, from: string, text: string, fromId?: string): string;
  /** Count a message this agent sent to its owner as the report the run cap asks for. */
  noteOwnerReport(senderAgentId: string): void;
}

export interface NestedToolContext {
  /**
   * The manager that owns this parent: every spawn, and the records of the children it started. A parent that a
   * draining activation still holds keeps its own, so its children are aborted, moved and resumed with it.
   */
  manager: NestedAgentManager;
  /**
   * The live root's manager: the process-wide roster and every delivery go through it, so a parent a draining
   * activation holds still reaches the agents a reload created — the root lists the draining pools and forwards
   * delivery to them.
   */
  root: NestedAgentManager;
  pi: ExtensionAPI;
  /** The agent this set belongs to — the ownership key for every call. */
  parentAgentId: string;
  /** This agent's own depth; children spawn at depth + 1. */
  depth: number;
  maxSubagentDepth: number;
  /** "all" = any enabled agent; string[] = only those types. Never empty. Absent = no spawn half; the
   *  messaging pair is unconditional. */
  allowedSubagents?: "all" | string[];
  /**
   * Declare the spawn pair although `allowedSubagents` is absent (#267). A fork has to
   * reproduce the parent's tool block byte for byte or its provider cache misses, and a spawning parent
   * always carries the four. Only the definition is carried: a call is refused in `execute`, where #304
   * checks allowed types — never by a different definition.
   */
  carriesSpawnPair?: boolean;
  /** This agent is a fork (#366): it may start any type its caller may, but never another fork. */
  fork?: boolean;
  /** This agent's own extension selection: a fork it starts loads the same extensions it does (#366). */
  extensionConfig: Pick<AgentConfig, "extensions" | "excludeExtensions" | "extSelectors">;
  /** Root used for agent/config discovery; may differ from the agent's working directory. */
  configCwd: string;
  /** Set on a `cwd` branch (#360): its Agent tool lists the agents its target defines. */
  cwdRoot?: string;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError, details: undefined };
}

/** Build child-safe orchestration tools scoped to one parent agent instance. */
export function createNestedSubagentTools(context: NestedToolContext): ToolDefinition[] {
  const listAgentsTool = createListAgentsTool(
    () => context.root.listAgents(),
    () => peerRoster(activePeer()?.sessionId),
  );

  const sendMessageTool = defineTool({
    name: "SendMessage",
    label: "SendMessage",
    description: SEND_MESSAGE_TOOL.description,
    promptSnippet: SEND_MESSAGE_TOOL.snippet,
    parameters: SEND_MESSAGE_TOOL.parameters,
    execute: async (_toolCallId, params) => {
      const senderRecord = context.manager.getRecord(context.parentAgentId);
      const fromId = shortAgentId(context.parentAgentId);
      const from = senderRecord ? agentRef(senderRecord) : fromId;
      // The run cap asks for a report to this agent's owner: main for a top-level child, its parent agent for a nested
      // one. Any address that resolves to the owner counts, "@parent" and "main" included; a message to a sibling or to
      // a grandchild is not the report the cap waits for.
      const isOwner = (ownerId?: string) =>
        senderRecord !== undefined &&
        (ownerId === undefined ? senderRecord.parentAgentId === undefined : senderRecord.parentAgentId === ownerId);
      const target = await resolveAddress(params.to, {
        records: context.root.listAgents(),
        sender: { agentId: context.parentAgentId },
        senderRecord,
        peers: await listPeers(),
        refresh: () => listPeers({ refresh: true }),
        selfSessionId: activePeer()?.sessionId,
      });
      if (target.kind === "refused") return textResult(target.reason, true);
      if (target.kind === "peer") {
        // Another pi session, not an agent in this orchestration: the frame names this agent, and the run cap is not
        // reported to, because a cross-session message is not a report to this agent's owner (#305).
        const outcome = await sendToPeer(target.peer, params.message, { agent: from });
        return textResult(outcome.text, !outcome.ok);
      }
      if (target.kind === "wildcard") {
        if (target.targets.length === 0) {
          return textResult(wildcardNoMatchText(params.to, context.root.listAgents()), true);
        }
        // Sequential, in listAgents() order: one refused target does not stop the others, and never reopens one.
        const results = [];
        for (const record of target.targets) {
          const outcome = await context.root.deliver(record.id, params.message, {
            from,
            fromId,
            sender: { agentId: context.parentAgentId },
            allowResume: false,
          });
          if (outcome !== false && isOwner(record.id)) context.manager.noteOwnerReport(context.parentAgentId);
          results.push({ record, outcome, reason: outcome === false ? context.root.refusalOf(record.id) : undefined });
        }
        const broadcast = broadcastText(results);
        return textResult(broadcast.text, broadcast.isError);
      }
      if (target.kind === "main") {
        const text = context.root.sendToMain(context.pi, from, params.message, fromId);
        if (isOwner(undefined)) context.manager.noteOwnerReport(context.parentAgentId);
        return textResult(text);
      }
      const record = target.record;
      const outcome = await context.root.deliver(record.id, params.message, {
        from,
        fromId,
        sender: { agentId: context.parentAgentId },
      });
      if (outcome !== false && isOwner(record.id)) context.manager.noteOwnerReport(context.parentAgentId);
      // pi's restore warning for the reopen this delivery made, read once (#264).
      const modelFallback = outcome === "resumed" || outcome === "resumedAfterCrash"
        ? context.root.modelFallbackOf(record.id)
        : undefined;
      const text = deliveryText(record.id, outcome, context.root.refusalOf(record.id));
      return textResult(modelFallback ? `${text}\nWarning: ${modelFallback}` : text, outcome === false);
    },
  });

  // The leaf and the agent that never opted in get the messaging pair only: no
  // spawn half, so the names are stripped by the allowlist and the call gate.
  // A fork is the exception (#267): it carries the parent's own spawn pair — the
  // definitions, not the permission — and the call is refused in `execute` below.
  const allowedSubagents = context.allowedSubagents;
  if (allowedSubagents === undefined && context.carriesSpawnPair !== true) return [listAgentsTool, sendMessageTool];

  // Agents resolve from a registry built for THIS branch's config root (under
  // worktree isolation, the copy). Never via registerAgents — that is
  // process-global state shared with the main session and every other agent.
  // Same removed-key policy the top-level load applies: a file `strictAgentFiles`
  // refuses there must not come back here, where it would be advertised and
  // spawnable as a fully-tooled nested child — exactly the silent capability
  // upgrade the refusal exists to stop. The policy is the parent's effective
  // setting, never a settings file read under this branch's config root: under
  // worktree isolation that root is the copy, and `.pi/subagents.json` is
  // untracked, so the copy reports the default while the checked-in agent file
  // it refuses sits right beside it.
  const loadRegistry = () =>
    buildAgentRegistry(
      loadCustomAgents(context.configCwd, false, { refuseRemovedKeys: isStrictAgentFilesEnabled() }),
    );
  const allowedTypesIn = (registry: Map<string, AgentConfig>, allowed: "all" | string[]): Set<string> | undefined =>
    allowed === "all"
      ? undefined
      : new Set(allowed.map(name => resolveTypeIn(registry, name) ?? name));
  const availableIn = (registry: Map<string, AgentConfig>, allowed: "all" | string[]): string[] => {
    const types = allowedTypesIn(registry, allowed);
    return getAvailableTypesIn(registry).filter(name => types === undefined || types.has(name));
  };

  // The root's frozen spec: the same name, label, description, snippet,
  // guidelines and schema the main session declares. Which types may launch,
  // how deep the branch sits and that scheduling is main-only are refused
  // inside `execute`, never by a different definition. A `cwd` branch keeps the
  // root's schema, guidelines and snippet, but its description lists the agents
  // its target defines, which are the ones it can start (#360).
  const frozenSpec = getOrBuildAgentToolSpec();
  const targetRegistry = context.cwdRoot === undefined ? undefined : loadRegistry();
  const spec = targetRegistry === undefined
    ? frozenSpec
    : {
        ...frozenSpec,
        description: buildAgentToolDescription({
          typeList: buildTypeListText(getAvailableTypesIn(targetRegistry), (name) => getAgentConfigIn(targetRegistry, name)),
          agentDir: getAgentDir(),
        }),
      };
  const agentTool = defineTool({
    ...spec,
    execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
      // Scheduling is a main-session surface (#304): the field is declared above
      // for parity, and a child that fills it is told so here. It comes first: the reason a call
      // fails is the surface it asked for, not the opt-in the child lacks (#331 F6).
      if (params.schedule !== undefined) {
        return textResult(
          'Scheduling is available only from the main session: a subagent cannot register a scheduled job. Omit "schedule" to start this agent now.',
          true,
        );
      }
      if (context.fork === true && isForkType(params.subagent_type)) {
        return textResult("A fork cannot start a fork. Start another agent type, or do the work yourself.", true);
      }
      // Carried for the parent's tool block, not for use: a fork whose agent never set
      // `allowed_subagents` has no types to spawn, and an absent list is how this function says so.
      if (allowedSubagents === undefined) {
        return textResult(
          "Nested subagent call blocked: this agent did not set `allowed_subagents`, so it cannot spawn. Complete the task directly.",
          true,
        );
      }
      const removedError = removedParamError(params);
      if (removedError) return textResult(removedError, true);

      if (context.depth >= context.maxSubagentDepth) {
        return textResult(
          `Nested subagent call blocked (depth=${context.depth}, max=${context.maxSubagentDepth}). Complete the task directly.`,
          true,
        );
      }

      // Reloaded per call so new agent files are picked up without a restart.
      const registry = loadRegistry();
      const rawType = params.subagent_type;
      const resolvedType = resolveTypeIn(registry, rawType);
      if (!resolvedType || !isValidTypeIn(registry, resolvedType)) {
        return textResult(
          `Unknown or disabled nested agent type: "${rawType}". Available: ${availableIn(registry, allowedSubagents).join(", ") || "none"}.`,
          true,
        );
      }
      const allowed = allowedTypesIn(registry, allowedSubagents);
      if (allowed !== undefined && !allowed.has(resolvedType)) {
        return textResult(
          `Nested agent type "${resolvedType}" is not allowed for this parent. Allowed: ${[...allowed].join(", ")}.`,
          true,
        );
      }

      // The config resolved here is handed to the run as well: `runAgent` would
      // otherwise resolve the type against the process-global registry, and an
      // agent that exists only in this branch's config root would silently run
      // as the unknown-type fallback — general-purpose, every tool.
      const config = getAgentConfigIn(registry, resolvedType);
      const invocation = resolveAgentInvocationConfig(config, params, {
        worktreeAllowed: isWorktreeIsolationEnabled(),
      });
      // The fork point, read before this call awaits anything (#267): pi persists this assistant
      // message before it runs its tools, so the leaf may already be the spawn's own tool result by
      // the time the fork is projected. A nested fork cuts at the child's own branch.
      const leafId = resolvedType === FORK_TYPE ? ctx.sessionManager.getLeafId() : null;
      const forkAnchor = leafId === null ? undefined : { leafId, toolCallId };
      // The agent file's pin, resolved by pi's resolver on this child's registry (which shares the
      // parent's runtime). A pin pi refuses, or whose provider has no auth, refuses the nested call
      // before any record exists — the same immediate refusal the top-level Agent tool gives.
      let model: Model<any> | undefined;
      let pinWarning: string | undefined;
      let thinkingLevel = invocation.thinking;
      if (invocation.modelInput) {
        const resolved = await resolveSpawnModel(ctx.modelRegistry, invocation.modelInput, invocation.thinking);
        if ("error" in resolved) return textResult(`Agent "${resolvedType}" refused: ${resolved.error}`, true);
        model = resolved.model;
        pinWarning = resolved.warning;
        thinkingLevel = resolved.thinkingLevel;
      }
      // Same scopeModels policy as the top-level Agent tool — a nested spawn
      // must not escape the allowlist. A child session has no UI surface to
      // toast to, so the warning rides back in the tool result where the parent
      // model can act on it.
      const scopeWarning = await modelScopeWarning({
        model,
        // A `cwd` child runs on its target's settings (#360); a bad path is refused by the spawn below.
        cwd: params.cwd !== undefined ? resolve(ctx.cwd, params.cwd) : context.configCwd,
        modelRegistry: ctx.modelRegistry,
        agentLabel: config?.displayName ?? resolvedType,
        modelInput: invocation.modelInput,
      });

      const rootSessionId = context.manager.getRecord(context.parentAgentId)?.rootSessionId;
      const childDepth = context.depth + 1;

      const options: NestedSpawnOptions = {
        name: params.name,
        description: params.description,
        model,
        maxTurns: invocation.maxTurns,
        forkAnchor,
        thinkingLevel,
        isolation: invocation.isolation,
        cwd: params.cwd,
        invocation: {
          thinking: thinkingLevel,
          maxTurns: invocation.maxTurns,
          isolation: invocation.isolation,
        },
        agentConfig: config && resolvedType === FORK_TYPE ? { ...config, ...context.extensionConfig } : config,
        depth: childDepth,
        parentAgentId: context.parentAgentId,
        maxSubagentDepth: context.maxSubagentDepth,
        configCwd: context.configCwd,
        rootSessionId,
      };

      // `ctx` is forwarded to the manager unmodified, never captured at
      // tool-build time: each AgentSession builds its own ExtensionRunner from
      // that session's cwd/sessionManager/modelRegistry, so this is the CHILD's
      // context. Capturing one earlier would silently give a grandchild the
      // wrong worktree base, the wrong conversation under a fork, and
      // the wrong config root.
      //
      // spawn() throws on strict worktree-isolation failure, cwd validation and a
      // refused or taken name — report it as a tool error, like the top-level
      // Agent tool does, instead of letting it escape into the child's turn.
      let id: string;
      try {
        // A draining activation's manager lists only its own pool, so it cannot see a name the live activation has
        // already reserved. The root lists the draining pools too, so its roster is the process-wide superset;
        // `spawn` keeps checking its own list, which is what the main surface relies on.
        if (params.name !== undefined) assertAgentName(params.name, context.root.listAgents());
        id = context.manager.spawn(context.pi, ctx, resolvedType, params.prompt, options);
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
      const record = context.manager.getRecord(id);
      // Reported by the run one await after spawn (after the child settings resolve, before the session exists).
      const sessionFile = await context.manager.sessionFileOf(id);
      return textResult(
        `Nested agent ${record?.status === "queued" ? "queued" : "started"} in background.\n` +
        `Agent ID: ${id}\n` +
        (record?.name ? `Name: ${record.name}\n` : "") +
        `Type: ${resolvedType}\n` +
        `Description: ${params.description}\n` +
        (sessionFile ? `Session: ${sessionFile} (written with the child's first message)\n` : "") +
        (scopeWarning ? `Warning: ${scopeWarning}\n` : "") +
        (pinWarning ? `Warning: ${pinWarning}\n` : "") +
        `\nUse ListAgents to see what is still running, or SendMessage to message one. Do not duplicate its work.`,
      );
    },
  });

  // The model's stop, on the same process-wide records its roster and its SendMessage read: a parent a draining
  // activation still holds reaches the agents a reload created, and the four functions are the ones the main
  // surface passes, so the definition is identical by construction (#303).
  const taskStopTool = createTaskStopTool({
    records: () => context.root.listAgents(),
    caller: () => ({ agentId: context.parentAgentId }),
    adopting: (query) => context.root.adoptingIdsFor(query),
    stop: (id, by) => context.root.abort(id, "stop", by),
  });

  return [agentTool, listAgentsTool, sendMessageTool, taskStopTool];
}
