/**
 * nested-tools.ts — the child-safe delegation tools a subagent gets when it
 * opts into nesting (`allowed_subagents`) and the branch still has depth left.
 *
 * These are injected as the child session's `customTools`, so the main session's
 * tool spec cost stays zero: an agent that never opts in never pays for them,
 * and an agent at the depth cap gets nothing at all (which is what makes
 * `maxSubagentDepth` 0/1 mean "nesting off" rather than "nesting always fails").
 *
 * Every tool is ownership-scoped to the parent agent instance that created the
 * set, and nested spawns resolve agent types from a registry built for the
 * branch's own config root instead of the process-global one.
 *
 * This fork launches background runs only, so — unlike upstream's foreground
 * path — the Agent tool always returns an id. Nothing blocks on a child: a
 * parent ends its turn and is woken with each child's result, or checks it with
 * `get_subagent_result` without waiting. The report keeps the fork's full format
 * (turn/max-turns header, latest checkpoint, artifact paths).
 */

import type { Model } from "@earendil-works/pi-ai";
import { type AgentSession, defineTool, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { type AgentResolution, ambiguousAgentIdText, shortAgentId } from "./agent-id.js";
import type { DeliverOptions } from "./agent-manager.js";
import { agentAmbiguousResponse, agentNotFoundResponse, agentReportResponse, alreadyDeliveredResponse, consumeResult, ownedResolution } from "./agent-result-tool.js";
import { buildAgentRegistry, getAgentConfigIn, getAvailableTypesIn, isValidTypeIn, resolveTypeIn } from "./agent-types.js";
import { saveCheckpoint } from "./checkpoint.js";
import { isStrictAgentFilesEnabled, loadCustomAgents } from "./custom-agents.js";
import { deliveryText } from "./delivery-text.js";
import { isolatedParamError, isolationParam, resolveAgentInvocationConfig } from "./invocation-config.js";
import { resolveSpawnModel } from "./model-resolver.js";
import { modelScopeWarning } from "./model-scope.js";
import { createOutputFilePath, getOutputTranscriptDefault, streamToOutputFile, writeInitialEntry } from "./output-file.js";
import type { AgentConfig, AgentInvocation, AgentRecord, DeliverOutcome, IsolationMode, ThinkingLevel } from "./types.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

/**
 * Hard ceiling on nesting for every branch: main session = 0, its subagents = 1,
 * their children = 2. `0`/`1` disables nesting entirely. Set from
 * `subagents.json` (`maxSubagentDepth`). Read when a subagent session is built,
 * so a change applies to sessions started after it.
 */
let maxSubagentDepth = 2;

export function getMaxSubagentDepth(): number { return maxSubagentDepth; }
export function setMaxSubagentDepth(n: number): void { maxSubagentDepth = Math.max(0, Math.floor(n)); }

/** Spawn options a nested tool hands the manager. A subset of the manager's
 *  SpawnOptions plus the branch metadata it must carry down. */
export interface NestedSpawnOptions {
  description: string;
  model?: Model<any>;
  maxTurns?: number;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  isolation?: IsolationMode;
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
  /** Resolve a caller-supplied id or prefix; ownership is applied by the tool, after resolution. */
  resolveRecord(idOrPrefix: string): AgentResolution<AgentRecord> | undefined;
  /** True when a settled child's result is already in its parent's context (sent batch or delivered). */
  resultReachedParent(child: AgentRecord): boolean;
  /** True while a draining activation still holds the run; its children stay with it. */
  isDraining(id: string): boolean;
  listAgents(): AgentRecord[];
}

export interface NestedToolContext {
  manager: NestedAgentManager;
  pi: ExtensionAPI;
  /** The agent this set belongs to — the ownership key for every call. */
  parentAgentId: string;
  /** This agent's own depth; children spawn at depth + 1. */
  depth: number;
  maxSubagentDepth: number;
  /** "all" = any enabled agent; string[] = only those types. Never empty. */
  allowedSubagents: "all" | string[];
  /** Root used for agent/config discovery; may differ from the agent's working directory. */
  configCwd: string;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError, details: undefined };
}

/** Build child-safe orchestration tools scoped to one parent agent instance. */
export function createNestedSubagentTools(context: NestedToolContext): ToolDefinition[] {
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
  const allowedTypesIn = (registry: Map<string, AgentConfig>): Set<string> | undefined =>
    context.allowedSubagents === "all"
      ? undefined
      : new Set(context.allowedSubagents.map(name => resolveTypeIn(registry, name) ?? name));
  const availableIn = (registry: Map<string, AgentConfig>): string[] => {
    const allowed = allowedTypesIn(registry);
    return getAvailableTypesIn(registry).filter(name => allowed === undefined || allowed.has(name));
  };

  const agentTool = defineTool({
    name: "Agent",
    label: "Agent",
    description:
      "Launch a child-safe nested subagent for bounded delegated work. Runs in the background and returns an " +
      "agent ID; check it with get_subagent_result. Only the agent types this parent is allowed to delegate to " +
      "are accepted, and nesting is depth-limited.",
    promptSnippet: "Launch a nested subagent for bounded delegated work",
    promptGuidelines: [
      "Nested subagents run in the background. End your turn after launching them: you are woken when each one settles. Use get_subagent_result to check one without waiting.",
      "Never delegate understanding — hand over the exact task, files, and what you already know.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "Self-contained task for the nested agent." }),
      description: Type.String({ description: "Short 3-5 word task description." }),
      subagent_type: Type.String({
        description: `Allowed nested agent type. Available: ${availableIn(loadRegistry()).join(", ") || "none"}.`,
      }),
      max_turns: Type.Optional(
        Type.Number({ description: "Maximum number of agentic turns before stopping. Omit for the agent's own limit.", minimum: 1 }),
      ),
      inherit_context: Type.Optional(
        Type.Boolean({ description: "If true, fork this agent's conversation into the nested agent." }),
      ),
      // Same shape as the top-level tool: the parameter disappears entirely when
      // worktree isolation is switched off, so a model filling every optional
      // field cannot select a mode the project refuses.
      ...isolationParam(isWorktreeIsolationEnabled()),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const isolatedError = isolatedParamError(params);
      if (isolatedError) return textResult(isolatedError, true);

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
        return textResult(`Unknown or disabled nested agent type: "${rawType}".`, true);
      }
      const allowed = allowedTypesIn(registry);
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
      // Snapshot the one ctx value the spawn needs after it returns. A nested spawn is a background
      // start: the child's session is built after this call, and the parent's run can end (and its
      // session be torn down, invalidating this ctx) in that window — the "start the lenses and
      // stop" shape. pi's ctx getters throw once that happens, so a read from onSessionCreated below
      // would kill a nested run that had already started.
      const cwd = ctx.cwd;
      const scopeWarning = await modelScopeWarning({
        model,
        cwd: context.configCwd,
        modelRegistry: ctx.modelRegistry,
        agentLabel: config?.displayName ?? resolvedType,
        modelInput: invocation.modelInput,
      });

      // The whole branch shares the root session's transcript directory; read it
      // off the owning parent rather than this child session's own id.
      const rootSessionId = context.manager.getRecord(context.parentAgentId)?.rootSessionId;
      const childDepth = context.depth + 1;

      // Transcript wiring, same gate as the top-level path: the child's
      // `output_transcript` frontmatter wins, else the project default. Filed
      // under the ROOT session so a nested transcript lands in the same
      // `tasks/` directory as its ancestors' rather than in a directory of its
      // own.
      const transcriptSessionId =
        rootSessionId !== undefined && (config?.outputTranscript ?? getOutputTranscriptDefault())
          ? rootSessionId
          : undefined;
      let childId: string | undefined;

      const options: NestedSpawnOptions = {
        description: params.description,
        model,
        maxTurns: invocation.maxTurns,
        inheritContext: invocation.inheritContext,
        thinkingLevel,
        isolation: invocation.isolation,
        invocation: {
          thinking: thinkingLevel,
          maxTurns: invocation.maxTurns,
          inheritContext: invocation.inheritContext,
          isolation: invocation.isolation,
        },
        agentConfig: config,
        depth: childDepth,
        parentAgentId: context.parentAgentId,
        maxSubagentDepth: context.maxSubagentDepth,
        configCwd: context.configCwd,
        rootSessionId,
        // Fires inside runAgent once the child session exists. The record's
        // outputFile is attached synchronously after spawn returns, so this
        // reads it lazily rather than closing over a value that doesn't exist yet.
        onSessionCreated: (session) => {
          const rec = childId === undefined ? undefined : context.manager.getRecord(childId);
          if (rec?.outputFile && childId !== undefined) {
            rec.outputCleanup = streamToOutputFile(session, rec.outputFile, childId, cwd);
          }
        },
      };

      // `ctx` is forwarded to the manager unmodified, never captured at
      // tool-build time: each AgentSession builds its own ExtensionRunner from
      // that session's cwd/sessionManager/modelRegistry, so this is the CHILD's
      // context. Capturing one earlier would silently give a grandchild the
      // wrong worktree base, the wrong conversation under inherit_context, and
      // the wrong config root.
      //
      // spawn() throws on strict worktree-isolation failure and cwd validation —
      // report it as a tool error, like the top-level Agent tool does, instead
      // of letting it escape into the child's turn.
      let id: string;
      try {
        id = context.manager.spawn(context.pi, ctx, resolvedType, params.prompt, options);
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
      childId = id;

      if (transcriptSessionId !== undefined) {
        const rec = context.manager.getRecord(id);
        if (rec) {
          rec.outputFile = createOutputFilePath(context.configCwd, id, transcriptSessionId);
          writeInitialEntry(rec.outputFile, id, params.prompt, cwd);
        }
      }

      const record = context.manager.getRecord(id);
      return textResult(
        `Nested agent ${record?.status === "queued" ? "queued" : "started"} in background.\n` +
        `Agent ID: ${id}\n` +
        `Type: ${resolvedType}\n` +
        `Description: ${params.description}\n` +
        (record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
        (scopeWarning ? `Warning: ${scopeWarning}\n` : "") +
        (pinWarning ? `Warning: ${pinWarning}\n` : "") +
        `\nUse get_subagent_result to retrieve its result. Do not duplicate its work.`,
      );
    },
  });

  const resultTool = defineTool({
    name: "get_subagent_result",
    label: "Get Nested Agent Result",
    description:
      "Report a nested agent owned by this parent as it stands now. It never waits: a running agent is " +
      "reported as running, and the parent is woken when it settles. " +
      "An id may be given as any unique prefix of at least 4 characters, case-insensitive.",
    promptSnippet: "Check a nested subagent's result without waiting",
    parameters: Type.Object({
      agent_id: Type.String({ description: "The nested agent ID returned by the Agent tool, or any unique prefix of at least 4 characters, case-insensitive." }),
    }),
    execute: async (_toolCallId, params) => {
      const resolved = ownedResolution(context.manager.resolveRecord(params.agent_id), context.parentAgentId);
      if (resolved && "ambiguous" in resolved) return agentAmbiguousResponse(params.agent_id, resolved.ambiguous);
      const record = resolved?.record;
      if (!record) return agentNotFoundResponse(params.agent_id);
      if (context.manager.resultReachedParent(record)) return alreadyDeliveredResponse(params.agent_id);
      consumeResult(record);
      return agentReportResponse(record);
    },
  });

  const sendMessageTool = defineTool({
    name: "SendMessage",
    label: "Send Message",
    description:
      "Send a message to a nested agent owned by this parent. A running agent takes it as a steer; " +
      "a finished agent is resumed with it. The message is attributed to you, the sending agent, not to the user: " +
      "text the user types into the agent stays a user turn. " +
      "Use the agent's ID as `to`; an id may be given as any unique prefix of at least 4 characters, case-insensitive.",
    promptSnippet: "Send a message to a nested subagent (resumes it if it has finished)",
    parameters: Type.Object({
      to: Type.String({ description: "The nested agent ID to message, or any unique prefix of at least 4 characters, case-insensitive." }),
      message: Type.String({ description: "The message to send. The agent receives it framed as a message from you (this agent's id), not as the user's." }),
    }),
    execute: async (_toolCallId, params) => {
      const resolved = ownedResolution(context.manager.resolveRecord(params.to), context.parentAgentId);
      if (resolved && "ambiguous" in resolved) {
        return textResult(ambiguousAgentIdText(params.to, resolved.ambiguous), true);
      }
      const record = resolved?.record;
      if (!record) {
        return textResult(`Nested agent not found or not owned by this parent: "${params.to}".`, true);
      }
      const outcome = await context.manager.deliver(record.id, params.message, { from: shortAgentId(context.parentAgentId) });
      // pi's restore warning for the reopen this delivery made, read once (#264).
      const modelFallback = outcome === "resumed" || outcome === "resumedAfterCrash"
        ? context.manager.modelFallbackOf(record.id)
        : undefined;
      const text = deliveryText(record.id, outcome, context.manager.refusalOf(record.id));
      return textResult(modelFallback ? `${text}\nWarning: ${modelFallback}` : text, outcome === false);
    },
  });

  const checkpointTool = defineTool({
    name: "checkpoint",
    label: "Checkpoint",
    description:
      "Save a progress checkpoint for the parent. Call at milestones — when you finish a phase, hit a dead end, " +
      "or change approach. Include what you just did and what you're doing next.",
    promptSnippet: "Save a progress checkpoint for the parent",
    parameters: Type.Object({
      summary: Type.String({ description: "1-2 sentences: what you just did, what you're doing next" }),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      // Records live in the manager that spawned this session — resolve by the
      // child's own session id rather than by ownership, exactly as the
      // top-level registration does.
      const sessionId = ctx.sessionManager.getSessionId();
      const record = context.manager.listAgents().find(r => r.sessionId === sessionId);
      // Nothing was saved: a failed result, so the calling child's model and transcript see the refusal (#231).
      if (!record) return textResult("Checkpoint failed: agent record not found.", true);
      return textResult(saveCheckpoint(record, params.summary));
    },
  });

  return [agentTool, resultTool, sendMessageTool, checkpointTool];
}
