/**
 * Cross-extension RPC handlers for the subagents extension.
 *
 * Exposes ping, spawn, stop, consume and steer RPCs over the pi.events event
 * bus, using per-request scoped reply channels.
 *
 * Reply envelope follows pi-mono convention:
 *   success → { success: true, data?: T }
 *   error   → { success: false, error: string }
 */

import { type AgentResolution, ambiguousAgentIdText } from "./agent-id.js";
import type { DeliverOptions } from "./agent-manager.js";
import { deliveryText } from "./delivery-text.js";
import { isolatedParamError } from "./invocation-config.js";
import { MAIN_SENDER } from "./message-frame.js";
import { type ModelRegistry, resolveSpawnModel } from "./model-resolver.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentRecord, DeliverOutcome } from "./types.js";

/** Minimal event bus interface needed by the RPC handlers. */
export interface EventBus {
  on(event: string, handler: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

/** RPC reply envelope — matches pi-mono's RpcResponse shape. */
export type RpcReply<T = void> =
  | { success: true; data?: T }
  | { success: false; error: string };

/** RPC protocol version — bumped when the envelope or method contracts change. */
export const PROTOCOL_VERSION = 2;

/**
 * What a spawn hands back: the new agent's id, and every warning the Agent tool
 * would show for the same spawn — pi's custom-id warning for a model string or an
 * agent's `model:` pin. `warnings` is omitted when the spawn had nothing to say.
 */
export interface SpawnOutcome {
  id: string;
  warnings?: string[];
}

/** Minimal AgentManager interface needed by the spawn/stop/consume/steer RPCs. */
export interface SpawnCapable {
  spawn(pi: unknown, ctx: unknown, type: string, prompt: string, options: any): SpawnOutcome | Promise<SpawnOutcome>;
  abort(id: string): boolean;
  /** Why the last delivery to a record was refused, when it was. */
  refusalOf(id: string): string | undefined;
  /**
   * Resolve a caller-supplied id or prefix, for the ownership check stop,
   * consume and steer share. Narrowed to the fields that check and its
   * ambiguity error read, so the RPC layer keeps its deliberately shallow view
   * of the manager.
   */
  resolveRecord(
    idOrPrefix: string,
  ): AgentResolution<Pick<AgentRecord, "id" | "type" | "description" | "parentAgentId">> | undefined;
  /**
   * Mark a settled agent's result as read by the caller, suppressing the
   * completion notification — the caller already showed the model that result.
   * False when there is no such agent, or it has not settled yet.
   */
  consumeResult(id: string): boolean;
  /**
   * Deliver a message to an agent's conversation, as main's `SendMessage` would: any running
   * agent takes it, a finished one is resumed if main owns it. False when the agent is unknown
   * or cannot take input.
   */
  steer(id: string, message: string, options?: DeliverOptions): Promise<DeliverOutcome>;
}

export interface RpcDeps {
  events: EventBus;
  pi: unknown;                    // passed through to manager.spawn
  getCtx: () => unknown | undefined;  // returns current ExtensionContext
  manager: SpawnCapable;
}

export interface RpcHandle {
  unsubPing: () => void;
  unsubSpawn: () => void;
  unsubStop: () => void;
  unsubConsume: () => void;
  unsubSteer: () => void;
}

/**
 * Wire a single RPC handler: listen on `channel`, run `fn(params)`,
 * emit the reply envelope on `channel:reply:${requestId}`.
 */
function handleRpc<P extends { requestId: string }>(
  events: EventBus,
  channel: string,
  fn: (params: P) => unknown | Promise<unknown>,
): () => void {
  return events.on(channel, async (raw: unknown) => {
    const params = raw as P;
    try {
      const data = await fn(params);
      const reply: { success: true; data?: unknown } = { success: true };
      if (data !== undefined) reply.data = data;
      events.emit(`${channel}:reply:${params.requestId}`, reply);
    } catch (err: any) {
      events.emit(`${channel}:reply:${params.requestId}`, {
        success: false, error: err?.message ?? String(err),
      });
    }
  });
}

/**
 * Register ping, spawn, stop, consume and steer RPC handlers on the event bus.
 * Returns unsub functions for cleanup.
 */
export function registerRpcHandlers(deps: RpcDeps): RpcHandle {
  const { events, pi, getCtx, manager } = deps;

  const unsubPing = handleRpc(events, "subagents:rpc:ping", () => {
    return { version: PROTOCOL_VERSION };
  });

  const unsubSpawn = handleRpc<{ requestId: string; type: string; prompt: string; options?: any }>(
    events, "subagents:rpc:spawn", async ({ type, prompt, options }) => {
      const ctx = getCtx();
      if (!ctx) throw new Error("No active session");

      // Options arrive unvalidated, so the removed flag would otherwise reach
      // the manager and be ignored — a failed result is the honest answer.
      const isolatedError = isolatedParamError(options);
      if (isolatedError) throw new Error(isolatedError);

      // Cross-extension RPC callers (e.g. pi-tasks TaskExecute) naturally
      // forward serializable values, so options.model can be a string like
      // "openai-codex/gpt-5.5". Resolve it with pi's own resolver here, so a
      // string pi refuses — or whose provider has no API key — is an error
      // reply instead of a silently different model. The call's thinkingLevel,
      // then the string's `:suffix`, are the explicit level and beat the agent's
      // `thinking:` downstream, exactly as `--thinking` beats the suffix. pi resolves
      // an unknown id as a custom model id with a warning, and a caller over the bus has
      // no UI for it: the warning rides the reply instead.
      const warnings: string[] = [];
      let normalizedOptions = options ?? {};
      if (typeof normalizedOptions.model === "string") {
        const registry = (ctx as { modelRegistry?: ModelRegistry }).modelRegistry;
        if (!registry) {
          throw new Error(
            `Model override "${normalizedOptions.model}" provided but ctx.modelRegistry is unavailable`,
          );
        }
        const resolved = await resolveSpawnModel(registry, normalizedOptions.model, normalizedOptions.thinkingLevel);
        if ("error" in resolved) throw new Error(resolved.error);
        if (resolved.warning) warnings.push(resolved.warning);
        normalizedOptions = { ...normalizedOptions, model: resolved.model, thinkingLevel: resolved.thinkingLevel };
      }

      const spawned = await manager.spawn(pi, ctx, type, prompt, normalizedOptions);
      // The spawner's own warnings (an agent's `model:` pin) join the model string's. Sanitized once at
      // the reply boundary — the resolvers already return `toSingleLine` text, and a spawn path that adds
      // a warning later cannot put a newline or a control byte into the field. Empty is "no warnings".
      const replyWarnings = [...warnings, ...(spawned.warnings ?? [])]
        .map(toSingleLine)
        .filter((warning) => warning.length > 0);
      return replyWarnings.length > 0 ? { id: spawned.id, warnings: replyWarnings } : { id: spawned.id };
    },
  );

  // Only the session's own agents are this RPC's to stop or consume. A nested
  // child is owned by the agent *waiting on it*, and aborting or silencing it out
  // from under that owner turns another extension's request into a failed step
  // here. Defence in depth rather than a live hole: no RPC hands out agent ids, so
  // a caller has no ordinary way to name one it does not own — but the guard is
  // cheap and the id may leak some other way.
  //
  // `steer` is deliberately the exception: it acts as main, and main may steer any
  // running agent. Resuming a settled one is still the owner's call, decided inside
  // `deliver`, so a steer cannot reopen another owner's work. #303 revisits the
  // pair when it defines subtree stop.
  //
  // Resolution comes first, then ownership filters the candidates: a prefix that
  // matches a nested child and a top-level agent resolves to the top-level one,
  // and an ambiguous prefix never names another owner's child. Returns the
  // resolved id, which is what the verb acts on — never the caller's prefix.
  const assertOwned = (agentId: string): string => {
    const resolved = manager.resolveRecord(agentId);
    if (!resolved) throw new Error("Agent not found");
    const candidates = "record" in resolved ? [resolved.record] : resolved.ambiguous;
    const owned = candidates.filter((record) => !record.parentAgentId);
    if (owned.length === 0) throw new Error("Agent is owned by another agent");
    if (owned.length > 1) throw new Error(ambiguousAgentIdText(agentId, owned));
    return owned[0].id;
  };

  const unsubStop = handleRpc<{ requestId: string; agentId: string }>(
    events, "subagents:rpc:stop", ({ agentId }) => {
      if (!manager.abort(assertOwned(agentId))) throw new Error("Agent not found");
    },
  );

  // A caller that has already shown the model an agent's result — pi-tasks'
  // TaskOutput is the one in practice — says so here, so the completion
  // notification for that same result is not delivered on top of it and does
  // not cost the parent a turn. Deliberately outside the ping version
  // handshake: an extension built against protocol v2 simply never calls it.
  const unsubConsume = handleRpc<{ requestId: string; agentId: string }>(
    events, "subagents:rpc:consume", ({ agentId }) => {
      if (!manager.consumeResult(assertOwned(agentId))) throw new Error("Agent not found or still running");
    },
  );

  // An extension that spawned an agent over the bus and then learns something
  // that agent needs — a second CI failure on the head it is already fixing, a
  // review that landed mid-run — can hand it over instead of spawning a second
  // agent for the same work or dropping the fact. Outside the ping version
  // handshake, like consume: additive and best-effort. A name works wherever an
  // id does (the shared resolver accepts both); the documented contract stays
  // "by id", because an out-of-process caller has no way to learn a name.
  const unsubSteer = handleRpc<{ requestId: string; agentId: string; message: unknown }>(
    events, "subagents:rpc:steer", async ({ agentId, message }) => {
      if (typeof message !== "string" || message.trim().length === 0) {
        throw new Error("Steer message must be a non-empty string");
      }
      // Main's audience, not the top-level one: an out-of-process caller may steer a nested child, and only the
      // owner is checked, inside `deliver`, when the target has already settled.
      const resolved = manager.resolveRecord(agentId);
      if (!resolved) throw new Error("Agent not found");
      if ("ambiguous" in resolved) throw new Error(ambiguousAgentIdText(agentId, resolved.ambiguous));
      const id = resolved.record.id;
      const outcome = await manager.steer(id, message, { from: MAIN_SENDER, sender: "main" });
      if (outcome === false) throw new Error(deliveryText(id, outcome, manager.refusalOf(id)));
    },
  );

  return { unsubPing, unsubSpawn, unsubStop, unsubConsume, unsubSteer };
}
