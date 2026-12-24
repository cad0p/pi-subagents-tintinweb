/**
 * A fork of a chat that a host's own job asks the engine for (src/durable/chat-fork.ts), on the built bundle a slice loads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

type Bench = Awaited<ReturnType<typeof openBench>>;

describe("a fork of a chat that a host's own job asks for", () => {
  let dir: string;
  let bench: Bench | undefined;
  const open = async (respond: Respond) => {
    bench = await openBench(dir, respond);
    return bench;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "chat-fork-"));
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const NAME = "pc.subagents.chat-fork";
  const initial = (input: any) => (input.to === undefined ? { phase: "make" } : { phase: input.archive === true ? "archive" : "send", fork: input.to });
  /** Runs the task as another extension of the conversation would: by its name. */
  const fork = async (b: Bench, input: object) => {
    const id = await b.harness.commit(
      (tx: any) =>
        tx.createTask({ definition: { name: NAME, version: 1, initial } }, input, {
          ownership: { kind: "conversation" },
          conversationId: b.root.id,
          background: true,
        }),
      b.context,
    );
    b.harness.resume();
    const end = Date.now() + 8000;
    for (;;) {
      const task = await b.harness.commit((tx: any) => tx.task(id), b.context);
      if (task.state.status === "terminal") return task.state.outcome.result;
      if (Date.now() > end) throw new Error("the fork did not end: " + JSON.stringify(task.state));
      await sleep(20);
    }
  };
  const answers: Respond = (text) => {
    if (text.includes("try the script")) return { code: "return await tools.ListAgents({});" };
    if (text.includes("try to start one")) return call("Agent", { prompt: "x", description: "a b c", subagent_type: "general-purpose" });
    // The host's message comes with its sender in front.
    return "answer to: " + text.replace(/^<sender[^>]*>\s*/, "").slice(0, 40);
  };

  it("starts at the newest entry, on the chat's model, and answers its host, not the chat", async () => {
    const b = await open(answers);
    await b.ask(b.root, "my cat is called Miso");
    const before = await b.transcript(b.root);
    const made = await fork(b, { name: "your-notes", description: "Write notes", allow: ["codemode"], prompt: "what is new?" });
    expect(made).toMatchObject({ state: "answered", text: "answer to: what is new?" });
    const asked = b.requests.at(-1)!;
    expect(asked.model).toBe("main-model");
    expect(asked.given).toContain("answer to: my cat is called Miso");
    expect(await b.transcript(b.root)).toEqual(before);
    expect((await b.rows())[made.conversation]).toMatchObject({ name: "your-notes", type: "fork", allow: ["codemode"] });
    const again = await fork(b, { to: made.conversation, prompt: "and now?" });
    expect(again).toEqual({ conversation: made.conversation, state: "answered", text: "answer to: and now?" });
    expect(await fork(b, { to: made.conversation, archive: true })).toMatchObject({ state: "archived" });
    expect((await b.rows())[made.conversation].archived).toBe(true);
    // Put away, its name is free again.
    const next = await fork(b, { name: "your-notes", allow: [], prompt: "once more" });
    expect((await b.rows())[next.conversation].name).toBe("your-notes");
  });

  it("is stopped when its host's time is over, and the chat goes on", async () => {
    const b = await open(async (text, ...rest) => {
      if (text.includes("slow one")) await sleep(2_000);
      return answers(text, ...rest);
    });
    await b.ask(b.root, "hello");
    const made = await fork(b, { name: "slow", allow: [], prompt: "slow one", forMs: 300 });
    expect(made).toMatchObject({ state: "stopped", text: "it took longer than it may" });
    await b.ask(b.root, "still there?");
    expect((await b.transcript(b.root)).at(-1)).toContain("answer to: still there?");
  });

  it("refuses every tool its host did not allow, also inside a script", async () => {
    const b = await open(answers);
    await b.ask(b.root, "hello");
    const made = await fork(b, { name: "reader", allow: ["codemode"], prompt: "try to start one" });
    await fork(b, { to: made.conversation, prompt: "try the script" });
    const said = b.requests.filter(({ text }) => text.includes("Not in this copy of the chat"));
    expect(said).toHaveLength(2);
    expect(Object.keys(await b.rows())).toEqual([made.conversation]);
  });
});
