import { beforeEach, describe, expect, it, vi } from "vitest";
import { type EventBus, PROTOCOL_VERSION, type RpcDeps, registerRpcHandlers, type SpawnCapable } from "../src/cross-extension-rpc.js";
import { ISOLATED_REMOVED } from "../src/invocation-config.js";
import { fakeModelRegistry } from "./helpers/model-registry.js";

/** Simple in-process event bus for testing. */
function createEventBus(): EventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => { listeners.get(event)?.delete(handler); };
    },
    emit(event, data) {
      for (const handler of listeners.get(event) ?? []) handler(data);
    },
  };
}

describe("cross-extension RPC", () => {
  let events: EventBus;
  let manager: SpawnCapable;
  let ctx: object | undefined;
  let deps: RpcDeps;

  beforeEach(() => {
    events = createEventBus();
    manager = {
      spawn: vi.fn().mockReturnValue({ id: "agent-42" }),
      abort: vi.fn().mockReturnValue(true),
      // A top-level record by default: the ownership guard lets it through.
      resolveRecord: vi.fn((idOrPrefix: string) => ({
        record: { id: idOrPrefix, type: "general-purpose", description: "d", parentAgentId: undefined },
      })),
      consumeResult: vi.fn().mockReturnValue(true),
      steer: vi.fn().mockReturnValue(true),
      refusalOf: vi.fn(),
    };
    ctx = { session: true };
    deps = { events, pi: { events }, getCtx: () => ctx, manager };
  });

  // --- ping ---

  describe("ping RPC", () => {
    it("replies with protocol version", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:ping:reply:req-1", reply);
      events.emit("subagents:rpc:ping", { requestId: "req-1" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { version: PROTOCOL_VERSION } });
    });

    it("scopes replies — other requestIds do not receive it", async () => {
      registerRpcHandlers(deps);
      const wrongReply = vi.fn();
      events.on("subagents:rpc:ping:reply:req-other", wrongReply);
      events.emit("subagents:rpc:ping", { requestId: "req-1" });

      await new Promise((r) => setTimeout(r, 20));
      expect(wrongReply).not.toHaveBeenCalled();
    });

    it("unsub stops responding to pings", async () => {
      const { unsubPing } = registerRpcHandlers(deps);
      unsubPing();

      const reply = vi.fn();
      events.on("subagents:rpc:ping:reply:req-1", reply);
      events.emit("subagents:rpc:ping", { requestId: "req-1" });

      await new Promise((r) => setTimeout(r, 20));
      expect(reply).not.toHaveBeenCalled();
    });
  });

  // --- spawn ---

  describe("spawn RPC", () => {
    it("returns agent id on success", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s1", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s1", type: "general-purpose", prompt: "do stuff",
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "do stuff", {},
      );
    });

    it("does not seed the session model when the caller omits one", async () => {
      ctx = { session: true, model: { provider: "live", id: "parent-model" } };
      deps = { events, pi: { events }, getCtx: () => ctx, manager };
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s1b", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s1b", type: "general-purpose", prompt: "do stuff",
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "do stuff", {},
      );
    });

    it("passes options through to manager.spawn", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s2", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s2", type: "Explore", prompt: "find it",
        options: { description: "search" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "Explore", "find it",
        { description: "search" },
      );
    });

    it("forwards caller-supplied options verbatim, including unknown fields", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s2b", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s2b", type: "general-purpose", prompt: "do stuff",
        options: { isBackground: false },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      // The flag is neither declared nor interpreted here: this only pins that
      // the RPC layer forwards the caller's options verbatim. Real pooling and
      // its completion notification are pinned against the real manager in
      // background-lifecycle.test.ts ("routes an RPC spawn through the real
      // manager: pools behind maxConcurrent").
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "do stuff",
        { isBackground: false },
      );
    });

    // Options arrive unvalidated over the bus, so the schema cannot refuse a
    // flag the caller still forwards (issue #177): the spawn must fail.
    it("refuses the removed isolated option instead of spawning", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s2c", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s2c", type: "general-purpose", prompt: "do stuff",
        options: { isolated: true },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: ISOLATED_REMOVED });
      expect(manager.spawn).not.toHaveBeenCalled();
    });

    it("returns error when no active session", async () => {
      ctx = undefined;
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s3", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s3", type: "general-purpose", prompt: "x",
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "No active session" });
      expect(manager.spawn).not.toHaveBeenCalled();
    });

    it("returns error when manager.spawn throws", async () => {
      (manager.spawn as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error("unknown agent type");
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s4", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s4", type: "bad-type", prompt: "x",
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "unknown agent type" });
    });

    it("scopes replies — other requestIds do not receive it", async () => {
      registerRpcHandlers(deps);
      const wrongReply = vi.fn();
      const rightReply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-other", wrongReply);
      events.on("subagents:rpc:spawn:reply:req-s5", rightReply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s5", type: "general-purpose", prompt: "x",
      });

      await vi.waitFor(() => expect(rightReply).toHaveBeenCalled());
      expect(wrongReply).not.toHaveBeenCalled();
    });

    it("unsub stops responding to spawns", async () => {
      const { unsubSpawn } = registerRpcHandlers(deps);
      unsubSpawn();

      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-s6", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-s6", type: "general-purpose", prompt: "x",
      });

      // Give any potential async handler time to fire
      await new Promise((r) => setTimeout(r, 20));
      expect(reply).not.toHaveBeenCalled();
    });
  });

  // --- stop ---

  describe("stop RPC", () => {
    it("returns success when agent is aborted", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-st1", reply);
      events.emit("subagents:rpc:stop", { requestId: "req-st1", agentId: "agent-42" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true });
      expect(manager.abort).toHaveBeenCalledWith("agent-42", "stop", "rpc");
    });

    it("stops a nested child too — stop acts as main (#303)", async () => {
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue({
        record: { id: "nested-7", type: "scout", description: "d", parentAgentId: "parent-9" },
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-st5", reply);
      events.emit("subagents:rpc:stop", { requestId: "req-st5", agentId: "nested-7" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true });
      expect(manager.abort).toHaveBeenCalledWith("nested-7", "stop", "rpc");
    });

    it("stops by name or prefix, acting on the resolved id", async () => {
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue({
        record: { id: "agent-42-full", name: "audit", type: "general-purpose", description: "d", parentAgentId: undefined },
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-st6", reply);
      events.emit("subagents:rpc:stop", { requestId: "req-st6", agentId: "audit" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.abort).toHaveBeenCalledWith("agent-42-full", "stop", "rpc");
    });

    it("returns error when agent not found", async () => {
      // No record behind the id — the ownership check refuses it before abort is
      // even consulted, which is what a stale id from a caller looks like.
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-st2", reply);
      events.emit("subagents:rpc:stop", { requestId: "req-st2", agentId: "nonexistent" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "Agent not found" });
      expect(manager.abort).not.toHaveBeenCalled();
    });

    it("scopes replies — other requestIds do not receive it", async () => {
      registerRpcHandlers(deps);
      const wrongReply = vi.fn();
      const rightReply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-other", wrongReply);
      events.on("subagents:rpc:stop:reply:req-st3", rightReply);
      events.emit("subagents:rpc:stop", { requestId: "req-st3", agentId: "agent-42" });

      await vi.waitFor(() => expect(rightReply).toHaveBeenCalled());
      expect(wrongReply).not.toHaveBeenCalled();
    });

    it("unsub stops responding to stop requests", async () => {
      const { unsubStop } = registerRpcHandlers(deps);
      unsubStop();

      const reply = vi.fn();
      events.on("subagents:rpc:stop:reply:req-st4", reply);
      events.emit("subagents:rpc:stop", { requestId: "req-st4", agentId: "agent-42" });

      await new Promise((r) => setTimeout(r, 20));
      expect(reply).not.toHaveBeenCalled();
    });
  });

  // --- concurrent requests ---

  describe("steer RPC", () => {
    it("routes the message through manager.steer and replies success on a delivered outcome", async () => {
      (manager.steer as ReturnType<typeof vi.fn>).mockResolvedValue("resumed");
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:steer:reply:req-sg1", reply);
      events.emit("subagents:rpc:steer", { requestId: "req-sg1", agentId: "agent-42", message: "go on" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.steer).toHaveBeenCalledWith("agent-42", "go on", { from: "main", sender: "main" });
      expect(reply).toHaveBeenCalledWith({ success: true });
    });

    it("acts on the resolved id, not the caller's prefix", async () => {
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue({
        record: { id: "agent-42-full", type: "general-purpose", description: "d", parentAgentId: undefined },
      });
      (manager.steer as ReturnType<typeof vi.fn>).mockResolvedValue("delivered");
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:steer:reply:req-sg3", reply);
      events.emit("subagents:rpc:steer", { requestId: "req-sg3", agentId: "agent-4", message: "go on" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.steer).toHaveBeenCalledWith("agent-42-full", "go on", { from: "main", sender: "main" });
      expect(reply).toHaveBeenCalledWith({ success: true });
    });

    it("replies the delivery text when the outcome is refused", async () => {
      (manager.steer as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:steer:reply:req-sg2", reply);
      events.emit("subagents:rpc:steer", { requestId: "req-sg2", agentId: "agent-42", message: "go on" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({
        success: false,
        error: expect.stringContaining("Nothing was delivered to agent"),
      });
    });
  });

  describe("steer RPC refusal reason", () => {
    it("T9: replies the manager's refusal reason, not the cause list", async () => {
      (manager.steer as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      (manager.refusalOf as ReturnType<typeof vi.fn>).mockReturnValue("branch pi-agent-x is gone");
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:steer:reply:req-sg9", reply);
      events.emit("subagents:rpc:steer", { requestId: "req-sg9", agentId: "agent-42", message: "go on" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({
        success: false,
        error: "Nothing was delivered to agent agent-42: branch pi-agent-x is gone",
      });
    });
  });

  describe("consume RPC", () => {
    it("still refuses a nested child: its object is a notification addressed to main (#303)", async () => {
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue({
        record: { id: "nested-7", type: "scout", description: "d", parentAgentId: "parent-9" },
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:consume:reply:req-cs4", reply);
      events.emit("subagents:rpc:consume", { requestId: "req-cs4", agentId: "nested-7" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "Agent is owned by another agent" });
      expect(manager.consumeResult).not.toHaveBeenCalled();
    });


    it("marks the agent's result read and replies success", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:consume:reply:req-cs1", reply);
      events.emit("subagents:rpc:consume", { requestId: "req-cs1", agentId: "agent-42" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.consumeResult).toHaveBeenCalledWith("agent-42");
      expect(reply).toHaveBeenCalledWith({ success: true });
    });

    it("acts on the resolved id, not the caller's prefix", async () => {
      (manager.resolveRecord as ReturnType<typeof vi.fn>).mockReturnValue({
        record: { id: "agent-42-full", type: "general-purpose", description: "d", parentAgentId: undefined },
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:consume:reply:req-cs2", reply);
      events.emit("subagents:rpc:consume", { requestId: "req-cs2", agentId: "agent-4" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.consumeResult).toHaveBeenCalledWith("agent-42-full");
    });

    it("replies an error when there is no result to consume", async () => {
      (manager.consumeResult as ReturnType<typeof vi.fn>).mockReturnValue(false);
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:consume:reply:req-cs3", reply);
      events.emit("subagents:rpc:consume", { requestId: "req-cs3", agentId: "agent-42" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "Agent not found or still running" });
    });
  });
  describe("concurrent requests", () => {
    it("handles multiple simultaneous spawn requests independently", async () => {
      let callCount = 0;
      (manager.spawn as ReturnType<typeof vi.fn>).mockImplementation(() => ({ id: `agent-${++callCount}` }));
      registerRpcHandlers(deps);

      const reply1 = vi.fn();
      const reply2 = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-a", reply1);
      events.on("subagents:rpc:spawn:reply:req-b", reply2);

      events.emit("subagents:rpc:spawn", { requestId: "req-a", type: "Explore", prompt: "first" });
      events.emit("subagents:rpc:spawn", { requestId: "req-b", type: "Plan", prompt: "second" });

      await vi.waitFor(() => {
        expect(reply1).toHaveBeenCalled();
        expect(reply2).toHaveBeenCalled();
      });

      expect(reply1).toHaveBeenCalledWith({ success: true, data: { id: "agent-1" } });
      expect(reply2).toHaveBeenCalledWith({ success: true, data: { id: "agent-2" } });
    });
  });

  // --- model override resolution (regression for cross-extension callers
  //     that forward a serializable string instead of a Model object) ---

  describe("spawn RPC model override", () => {
    const fakeModel = { id: "gpt-5.5", provider: "openai-codex", name: "GPT 5.5" };
    const registry = () => fakeModelRegistry([fakeModel], { authed: ["openai-codex"] });

    beforeEach(() => {
      ctx = { session: true, modelRegistry: registry() };
      deps = { events, pi: { events }, getCtx: () => ctx, manager };
    });

    it("resolves a string model to a Model instance before manager.spawn", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m1", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m1", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "x",
        { model: fakeModel, thinkingLevel: undefined },
      );
    });

    it("takes the string's :suffix as the level", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m1s", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m1s", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5:high" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "x",
        { model: fakeModel, thinkingLevel: "high" },
      );
    });

    it("refuses a string whose provider has no API key", async () => {
      const unauthed = fakeModelRegistry([fakeModel], { authed: [] });
      ctx = { session: true, modelRegistry: unauthed };
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m1n", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m1n", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      const call = (reply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.success).toBe(false);
      expect(call.error).toBe('No API key found for openai-codex (model "openai-codex/gpt-5.5"). Use /login to log into a provider via OAuth or API key.');
      expect(manager.spawn).not.toHaveBeenCalled();
    });

    it("negative control: a checkAuth credential lets the same string through", async () => {
      const unauthed = fakeModelRegistry([fakeModel], { authed: [], checkAuth: async () => ({ type: "api_key" }) });
      ctx = { session: true, modelRegistry: unauthed };
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m1p", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m1p", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
      expect((manager.spawn as ReturnType<typeof vi.fn>).mock.calls[0][4].model).toBe(fakeModel);
    });

    it("passes a Model object through unchanged", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m2", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m2", type: "general-purpose", prompt: "x",
        options: { model: fakeModel },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(manager.spawn).toHaveBeenCalledWith(
        deps.pi, ctx, "general-purpose", "x",
        { model: fakeModel },
      );
    });

    it("surfaces a clear error when the model string can't be resolved", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m3", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m3", type: "general-purpose", prompt: "x",
        options: { model: "nope/does-not-exist" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      const call = (reply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.success).toBe(false);
      expect(call.error).toBe('Model "nope/does-not-exist" not found. Use --list-models to see available models.');
      expect(manager.spawn).not.toHaveBeenCalled();
    });

    // Issue #294: pi resolves an unknown id as a custom model id with a warning. A
    // caller that typoed the id has no UI to read it on, so the reply carries it.
    it("carries pi's custom-id warning for a string it resolved as a custom id", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m5", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m5", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-9-exotic" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({
        success: true,
        data: {
          id: "agent-42",
          warnings: ['Model "gpt-9-exotic" not found for provider "openai-codex". Using custom model id.'],
        },
      });
      // The warning is about the model the spawn actually uses.
      expect((manager.spawn as ReturnType<typeof vi.fn>).mock.calls[0][4].model.id).toBe("gpt-9-exotic");
    });

    it("omits warnings for a string pi resolved from its catalog", async () => {
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m6", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m6", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      // Exact equality: no `warnings` key at all, not `warnings: []`.
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
    });

    it("errors when ctx has no modelRegistry but a string model is given", async () => {
      ctx = { session: true }; // no modelRegistry
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-m4", reply);
      events.emit("subagents:rpc:spawn", {
        requestId: "req-m4", type: "general-purpose", prompt: "x",
        options: { model: "openai-codex/gpt-5.5" },
      });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      const call = (reply as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.success).toBe(false);
      expect(call.error).toMatch(/modelRegistry is unavailable/);
      expect(manager.spawn).not.toHaveBeenCalled();
    });
  });

  // The spawner resolves an agent's own `model:` pin (prepareTopLevel), where the
  // Agent tool notifies the warning. An RPC caller has no UI: the warning it hands
  // back is the reply's, sanitized the same way.
  describe("spawn RPC warnings from the spawner", () => {
    it("carries the warnings the spawner hands back", async () => {
      manager.spawn = vi.fn().mockReturnValue({
        id: "agent-42",
        warnings: ['Model "gpt-9-exotic" not found for provider "openai-codex". Using custom model id.'],
      });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-w1", reply);
      events.emit("subagents:rpc:spawn", { requestId: "req-w1", type: "general-purpose", prompt: "x" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({
        success: true,
        data: {
          id: "agent-42",
          warnings: ['Model "gpt-9-exotic" not found for provider "openai-codex". Using custom model id.'],
        },
      });
    });

    it("sanitizes a spawner's warning into a single control-free line", async () => {
      manager.spawn = vi.fn().mockReturnValue({ id: "agent-42", warnings: ["\u001b[31mred\u001b[0m\ncustom\tid"] });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-w2", reply);
      events.emit("subagents:rpc:spawn", { requestId: "req-w2", type: "general-purpose", prompt: "x" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42", warnings: ["red custom id"] } });
    });

    it("omits the field when the spawner hands back no warnings", async () => {
      manager.spawn = vi.fn().mockReturnValue({ id: "agent-42", warnings: [] });
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-w3", reply);
      events.emit("subagents:rpc:spawn", { requestId: "req-w3", type: "general-purpose", prompt: "x" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
    });
  });

  describe("spawn RPC awaits an async SpawnCapable.spawn", () => {
    it("replies with the id an adopting facade resolves", async () => {
      manager.spawn = vi.fn().mockReturnValue(Promise.resolve({ id: "agent-42" }));
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-a1", reply);
      events.emit("subagents:rpc:spawn", { requestId: "req-a1", type: "general-purpose", prompt: "x" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: true, data: { id: "agent-42" } });
    });

    it("turns a rejected spawn into an error reply", async () => {
      // `spawnTopLevelChecked`'s liveness refusal and no-auth throw arrive as a rejection.
      manager.spawn = vi.fn().mockReturnValue(Promise.reject(new Error("session ended")));
      registerRpcHandlers(deps);
      const reply = vi.fn();
      events.on("subagents:rpc:spawn:reply:req-a2", reply);
      events.emit("subagents:rpc:spawn", { requestId: "req-a2", type: "general-purpose", prompt: "x" });

      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      expect(reply).toHaveBeenCalledWith({ success: false, error: "session ended" });
    });
  });
});
