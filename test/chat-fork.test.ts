/**
 * A fork of a chat that a host's own job asks the engine for (src/durable/chat-fork.ts), on the built bundle a slice loads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDoc, configure } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modelListOf, offList, settledBy, walkOf } from "../dist/durable/engine.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

type Bench = Awaited<ReturnType<typeof openBench>>;

it("takes the settings of the other folder an agent was started in, else of the chat's", () => {
  const rows = { there: { parent: "chat", folder: "/other" }, under: { parent: "there" }, copy: { parent: "chat", worktree: {} }, deep: { parent: "copy" } } as never;
  expect(["chat", "there", "under", "copy", "deep"].map((one) => settledBy(rows, one))).toEqual(["chat", "there", "there", "chat", "chat"]);
});

describe("a fork of a chat that a host's own job asks for", () => {
  let dir: string;
  let bench: Bench | undefined;
  const open = async (respond: Respond, options?: Parameters<typeof openBench>[2]) => {
    bench = await openBench(dir, respond, options);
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
    expect(again).toEqual({ conversation: made.conversation, tookMs: expect.any(Number), state: "answered", text: "answer to: and now?" });
    expect(await fork(b, { to: made.conversation, archive: true })).toMatchObject({ state: "archived" });
    expect((await b.rows())[made.conversation].archived).toBe(true);
    // Put away, its name is free again.
    const next = await fork(b, { name: "your-notes", allow: [], prompt: "once more" });
    expect((await b.rows())[next.conversation].name).toBe("your-notes");
  });

  it("is in no list when it is quiet, and takes nobody's name", async () => {
    const b = await open(answers);
    await b.ask(b.root, "my cat is called Miso");
    const made = await fork(b, { name: "word-maker", quiet: true, allow: [], prompt: "try to start one" });
    expect(made.state).toBe("answered");
    expect(b.requests.some(({ text }) => text.includes("Not in this copy of the chat"))).toBe(true);
    await b.ask(b.root, "try the script");
    expect(b.requests.at(-1)!.given + b.requests.at(-1)!.text).not.toContain("word-maker");
    const listed = await fork(b, { name: "word-maker", allow: [], prompt: "what is new?" });
    expect((await b.rows())[listed.conversation].name).toBe("word-maker");
    expect(await fork(b, { to: made.conversation, archive: true })).toMatchObject({ state: "archived" });
    // The session checks whether a chat may use a model; for a quiet fork it isn't asked.
    const other = { provider: "p", model: "another" };
    expect(await fork(b, { quiet: true, allow: [], model: other, prompt: "hello" })).toMatchObject({ state: "failed", text: "A quiet fork runs on the chat's own model." });
  });

  it("runs on the model picked since the last answer when it goes on as the chat does", async () => {
    const b = await open((text) => (text.includes("start a fork") ? call("Agent", { prompt: "agent fork", description: "a b c", subagent_type: "fork" }) : answers(text, "", "")));
    const modelFor = (text: string) => b.requests.find((one) => one.text.includes(text))!.model;
    await b.ask(b.root, "my cat is called Miso");
    await fork(b, { quiet: true, allow: [], prompt: "nothing picked" });
    expect(modelFor("nothing picked")).toBe("main-model");
    await b.harness.commit((tx: any) => configure(tx, b.root.id, { model: { provider: "faux", modelId: "helper-model" }, thinkingLevel: "high" } as never), b.context);
    const quiet = await fork(b, { quiet: true, allow: [], prompt: "a summary" });
    expect(modelFor("a summary")).toBe("helper-model");
    expect(await b.harness.snapshot(AgentDoc, Number(quiet.conversation), b.context)).toMatchObject({ thinkingLevel: "high" });
    // The host's own job in the list of agents (pi-napkin's distill) keeps the model of the entry it starts at, in a chat without a list.
    await fork(b, { allow: [], prompt: "the notes" });
    expect(modelFor("the notes")).toBe("main-model");
    await b.ask(b.root, "start a fork");
    await b.quiet();
    expect(modelFor("agent fork")).toBe("helper-model");
  });

  it("goes on with the chat's list of models when it is the chat's copy", async () => {
    const rows = {
      fork: { parent: "chat", name: "a", type: "fork" },
      quiet: { parent: "chat", name: "b", type: "fork", allow: [], quiet: true as const },
      job: { parent: "chat", name: "c", type: "fork", allow: [] },
      helper: { parent: "chat", name: "d", type: "worker" },
      own: { parent: "chat", name: "e", type: "worker", models: ["b/m"] },
      none: { parent: "chat", name: "f", type: "worker", models: [] },
      ownFork: { parent: "own", name: "g", type: "fork" },
      noneFork: { parent: "none", name: "h", type: "fork" },
      circle: { parent: "circle", name: "i", type: "fork" },
    };
    const of = (conversation: string, picks: Record<string, string[]> = { chat: ["a/m"] }) => modelListOf(rows, conversation, async (at: string) => picks[at]);
    for (const copy of ["chat", "fork", "quiet", "job"]) expect(await of(copy)).toEqual({ of: "chat", models: ["a/m"] });
    expect(await of("helper")).toEqual({ of: "helper" });
    for (const its of ["own", "ownFork"]) expect(await of(its)).toEqual({ of: "helper", models: ["b/m"] });
    for (const its of ["none", "noneFork"]) expect(await of(its)).toEqual({ of: "helper", models: [] });
    expect(await of("fork", {})).toEqual({ of: "chat" });
    expect(await of("fork", { chat: ["a/m"], fork: ["c/m"] })).toEqual({ of: "helper", models: ["c/m"] });
    await expect(of("circle")).rejects.toThrow("can't be found");
    const walk = (conversation: string, picks: Record<string, string[]> = { chat: ["a/m"] }) => walkOf(rows, conversation, async (at: string) => picks[at]);
    // Somebody waits for a job's answer, so it tries each model once, also on a helper's list.
    for (const once of ["chat", "fork", "job"]) expect(await walk(once)).toEqual({ rounds: false, models: ["a/m"] });
    expect(await walk("own")).toEqual({ rounds: true, models: ["b/m"] });
    expect(await walk("none")).toEqual({ rounds: true, models: [] });
    expect(await walk("job", { chat: [] })).toEqual({ rounds: false });
  });

  it("is off its chat's list only when there is one without its model", async () => {
    const found = async (list: readonly string[]) => ({ scope: list.map((one) => ({ model: { thing: one.split("/")[0], id: one.split("/")[1] } })) }) as any;
    const at = { provider: "a", modelId: "m" };
    expect(await offList(["b/m", "a/m"], at, found)).toBe(false);
    expect(await offList(["b/m", "a/other"], at, found)).toBe(true);
    for (const none of [undefined, []]) expect(await offList(none, at, found)).toBe(false);
    const fails = async () => {
      throw new Error("no store");
    };
    expect(await offList(["a/m"], at, fails)).toBe(true);
  });

  it("goes to the chat's present model when its own isn't on the chat's list, on a later message too", async () => {
    const asked: unknown[] = [];
    let off = "main-model";
    const b = await open(answers, {
      offList: async (_conversation: string, model: { modelId: string }) => {
        asked.push(model.modelId);
        return model.modelId === off;
      },
    });
    const modelFor = (text: string) => b.requests.find((one) => one.text.includes(text))!.model;
    await b.ask(b.root, "my cat is called Miso");
    await b.harness.commit((tx: any) => configure(tx, b.root.id, { model: { provider: "faux", modelId: "helper-model" }, thinkingLevel: "high" } as never), b.context);
    await fork(b, { allow: [], prompt: "the notes" });
    expect(modelFor("the notes")).toBe("helper-model");
    await b.ask(b.root, "and my dog Rex");
    await b.harness.commit((tx: any) => configure(tx, b.root.id, { model: { provider: "faux", modelId: "main-model" } } as never), b.context);
    const { conversation: to } = await fork(b, { allow: [], prompt: "more notes" });
    expect(modelFor("more notes")).toBe("helper-model");
    expect(asked).toEqual(["main-model", "helper-model"]);
    off = "helper-model";
    await fork(b, { to, prompt: "the last notes" });
    expect(modelFor("the last notes")).toBe("main-model");
    // A model the job named itself is its asker's choice.
    await fork(b, { allow: [], model: { provider: "faux", model: "helper-model" }, prompt: "notes by name" });
    expect(modelFor("notes by name")).toBe("helper-model");
  });

  describe("whose model fails", () => {
    const GOES_ON = Symbol.for("pi.goes-on");
    const world = globalThis as unknown as Record<symbol, unknown>;
    let goesOn = true;
    const stopped: string[] = [];
    beforeEach(() => {
      goesOn = true;
      stopped.length = 0;
      world[GOES_ON] = {
        asks: () => goesOn,
        stop: (conversation: string) => {
          stopped.push(conversation);
          goesOn = false;
        },
      };
    });
    afterEach(() => {
      delete world[GOES_ON];
    });
    const failsFirst = (times: number): Respond => {
      let failed = 0;
      return (text, ...rest) => {
        if ((text.includes("the notes") || text.includes("go on")) && failed++ < times) throw new Error('402: {"type":"insufficient_quota","message":"usage limit reached · resets 5pm (UTC)"}');
        return answers(text, ...rest);
      };
    };
    const forkOf = async (b: Bench) => {
      for (;;) {
        const id = Object.keys(await b.rows())[0];
        const found = id === undefined ? undefined : await b.harness.conversation(Number(id), b.context);
        if (found !== undefined && b.requests.some(({ text }) => text.includes("the notes"))) return found;
        await sleep(20);
      }
    };

    it("waits for the next model, and ends with its answer", async () => {
      const b = await open(failsFirst(1));
      await b.ask(b.root, "hello");
      const made = fork(b, { allow: [], prompt: "the notes" });
      const copy = await forkOf(b);
      await copy.waitForIdle(b.context);
      await sleep(200);
      await copy.submit({ type: "continue", requestId: "go-on" }, b.context);
      await copy.waitForIdle(b.context);
      goesOn = false;
      expect(await made).toMatchObject({ state: "answered", text: "answer to: the notes" });
    }, 12_000);

    it("says which account failed once none is left", async () => {
      const b = await open(failsFirst(9));
      await b.ask(b.root, "hello");
      setTimeout(() => {
        goesOn = false;
      }, 700);
      expect(await fork(b, { allow: [], prompt: "the notes" })).toMatchObject({ state: "failed", text: expect.stringMatching(/^faux reached its usage limit \(resets [^)]*UTC\)$/) });
    }, 12_000);

    it("stops waiting when its host's time is over", async () => {
      const b = await open(failsFirst(9));
      await b.ask(b.root, "hello");
      const made = await fork(b, { allow: [], prompt: "the notes", forMs: 400 });
      expect(made).toMatchObject({ state: "stopped", by: "time", text: "it took longer than it may" });
      expect(stopped).toEqual([made.conversation]);
    }, 12_000);

    it("doesn't wait when it is quiet: its session can't move it to another model", async () => {
      const b = await open(failsFirst(9));
      await b.ask(b.root, "hello");
      expect(await fork(b, { quiet: true, allow: [], prompt: "the notes" })).toMatchObject({ state: "failed", text: "model_error" });
    }, 12_000);
  });

  it("asks a session for nothing when it is quiet", async () => {
    const cell = (value: unknown) => ({ value, watch: async () => ({ value, closed: new Promise(() => {}), start() {}, stop: async () => {} }) });
    const refuses = async () => {
      throw new Error("the session was told");
    };
    const agent = { granted: new Set(["spawn", "archive", "configure"]), addAgent: refuses, archiveAgent: refuses, setModel: refuses, setTools: refuses, subagents: [], archivedSubagents: [] };
    const settings = cell({ known: true, ended: false, main: "1", conversations: new Map() });
    const b = await open(answers, { session: { agent, settings, harness: cell({ ready: async () => {}, objects: { agent }, closing: false }), given: cell({ agent }) } });
    await b.ask(b.root, "hello");
    const made = await fork(b, { name: "word-maker", quiet: true, allow: [], prompt: "what is new?" });
    expect(made).toMatchObject({ state: "answered", text: "answer to: what is new?" });
    expect(await fork(b, { to: made.conversation, archive: true })).toMatchObject({ state: "archived" });
  });

  it("starts while the chat works, behind the last round that has all its results", async () => {
    let end = () => {};
    const over = new Promise<void>((resolve) => {
      end = resolve;
    });
    let held = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const hold = {
      name: "hold",
      description: "Waits.",
      parameters: { type: "object", properties: {} },
      direct: true,
      execute: async () => {
        held();
        await over;
        return { output: [{ type: "text", text: "held" }] };
      },
    };
    const b = await open((text, ...rest) => (text.includes("wait in a tool") ? call("hold", {}) : answers(text, ...rest)), {
      extension: { name: "test.hold", tools: [hold] },
    });
    await b.ask(b.root, "my cat is called Miso. " + "It likes fish. ".repeat(800));
    const working = b.ask(b.root, "wait in a tool");
    await holding;
    const made = await fork(b, { name: "notes", allow: [], prompt: "what is new?" });
    expect(made).toMatchObject({ state: "answered", text: "answer to: what is new?" });
    const { given } = b.requests.find(({ text }) => text.includes("what is new?"))!;
    expect(given).toContain("my cat is called Miso");
    expect(given).toContain("wait in a tool");
    const read = await b.transcript(await b.harness.conversation(Number(made.conversation), b.context));
    expect(read.join()).not.toContain("<toolCall>");
    // The test's provider keeps a cache per conversation, so this fork pays its chat's whole prompt again, and says so.
    expect(made.miss).toMatchObject({ missedTokens: expect.any(Number), modelChanged: false });
    expect(made.miss.missedTokens).toBeGreaterThan(2_000);
    end();
    expect(await working).toBe("done");
    // Once the round is whole, a fork starts behind it.
    const later = await fork(b, { name: "notes", allow: [], prompt: "and now?" });
    expect(later.at).toBeGreaterThan(made.at);
    expect(b.requests.find(({ text }) => text.includes("and now?"))!.given).toContain("held");
  });

  it("takes the open reply along behind a changed system prompt, with its calls closed", async () => {
    let notes = "old";
    let held = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    let end = () => {};
    const over = new Promise<void>((resolve) => {
      end = resolve;
    });
    const hold = {
      name: "hold",
      description: "Waits.",
      parameters: { type: "object", properties: {} },
      direct: true,
      execute: async () => {
        held();
        await over;
        return { output: [{ type: "text", text: "held" }] };
      },
    };
    const b = await open((text, ...rest) => {
      if (text.includes("wait in a tool")) return call("hold", {});
      if (text.includes("start a fork")) return call("Agent", { prompt: "what is new?", description: "a b c", subagent_type: "fork" });
      return answers(text, ...rest);
    }, { extension: { name: "test.notes", tools: [hold], sections: [{ key: "notes", render: () => notes }] } });
    /** The roles a fork's first request starts its own part with, and the result that closes the chat's call. */
    const partOf = async (conversation: string) => {
      const { messages } = await (await b.harness.conversation(Number(conversation), b.context)).context(b.context);
      const closed = messages.findIndex((message: any) => JSON.stringify(message).includes("don't make the call again"));
      return messages.slice(closed - 2, closed + 2).map(({ role }: any) => role);
    };
    await b.ask(b.root, "hello");
    notes = "new";
    const working = b.ask(b.root, "wait in a tool");
    await holding;
    const made = await fork(b, { name: "notes", allow: [], prompt: "what is new?" });
    expect(made).toMatchObject({ state: "answered", text: "answer to: what is new?" });
    expect(await partOf(made.conversation)).toEqual(["system", "assistant", "toolResult", "user"]);
    end();
    await working;
    notes = "newer";
    // The Agent tool's fork starts before its chat's turn, so only a turn without a message of its own starts with a reply:
    // one that goes on by itself, as after a rewind.
    await b.quiet();
    const said = { role: "user", content: "start a fork", timestamp: Date.now() };
    await b.root.submit({ type: "write", entry: { kind: "test.note", model: [said] } }, b.context);
    await (await b.root.submit({ type: "continue" }, b.context)).wait(b.context);
    await b.quiet();
    const agent = Object.keys(await b.rows()).find((id) => id !== made.conversation)!;
    expect(await partOf(agent)).toEqual(["system", "assistant", "toolResult", "user"]);
  });

  it("is stopped when its host's time is over, and the chat goes on", async () => {
    const b = await open(async (text, ...rest) => {
      if (text.includes("slow one")) await sleep(2_000);
      return answers(text, ...rest);
    });
    await b.ask(b.root, "hello");
    const made = await fork(b, { name: "slow", allow: [], prompt: "slow one", forMs: 300 });
    expect(made).toMatchObject({ state: "stopped", by: "time", text: "it took longer than it may" });
    await b.ask(b.root, "still there?");
    expect((await b.transcript(b.root)).at(-1)).toContain("answer to: still there?");
  });

  it("says who stopped it", async () => {
    const b = await open(async (text, ...rest) => {
      if (text.includes("slow")) await sleep(3_000);
      return text.includes("stop the helper") ? call("TaskStop", { task_id: "notes" }) : answers(text, ...rest);
    });
    await b.ask(b.root, "hello");
    const asked = async (text: string) => {
      while (!b.requests.some((one) => one.text.includes(text))) await sleep(20);
    };
    const first = fork(b, { name: "notes", allow: [], prompt: "slow one" });
    await asked("slow one");
    await b.ask(b.root, "stop the helper");
    const { conversation: to, ...said } = await first;
    expect(said).toMatchObject({ state: "stopped", by: "agent", text: "the chat's agent stopped it" });
    // What the agent did then isn't said of a later stop, which is the person's.
    const second = fork(b, { to, prompt: "slow two" });
    await asked("slow two");
    await (await b.harness.conversation(Number(to), b.context))!.abort(b.context);
    expect(await second).toMatchObject({ state: "stopped", by: "person", text: "you stopped it" });
  }, 15_000);

  it("does not count the time in which its model can't be reached", async () => {
    let failed = 0;
    // pi asks again after two seconds, which is behind the host's time.
    const b = await open((text, ...rest) => {
      if (text.includes("cut off") && failed < 1) {
        failed += 1;
        throw new Error("503 service unavailable");
      }
      return answers(text, ...rest);
    });
    await b.ask(b.root, "hello");
    const made = await fork(b, { name: "cut-off", allow: [], prompt: "cut off", forMs: 1_500 });
    expect(made).toMatchObject({ state: "answered", text: "answer to: cut off" });
    expect(failed).toBe(1);
    // The host subtracts this from the time it has for a next question.
    expect(made.tookMs).toBeLessThan(1_500);
  }, 12_000);

  it("takes another name when a person took an archived fork back out, and after a restart waits to know the names", async () => {
    // Roam's session refuses a second helper of one name; what is archived there does not count.
    const names = new Map<string, { name: string; archived?: boolean }>([["900", { name: "notes" }]]);
    const known = () => ({ known: true, ended: false, main: "1", conversations: new Map(names) });
    const cell = (value: unknown) => ({ value, watch: async () => ({ value, closed: new Promise(() => {}), start() {}, stop: async () => {} }) });
    const settings = cell({ known: false });
    const choices: unknown[] = [];
    const agent = {
      granted: new Set(["spawn", "archive", "configure"]),
      addAgent: async (row: { conversation: string; name: string }) => {
        if ([...names.values()].some(({ name, archived }) => name === row.name && archived !== true)) throw new Error(row.name + " exists already");
        names.set(row.conversation, { name: row.name });
        settings.value = known();
      },
      archiveAgent: async () => {},
      setModel: async (choice: unknown) => void choices.push(choice),
      setTools: async () => {},
      subagents: [],
      archivedSubagents: [],
    };
    const session = { agent, settings, harness: cell({ ready: async () => {}, objects: { agent }, closing: false }), given: cell({ agent }) };
    const b = await open(answers, { session });
    await b.ask(b.root, "hello");
    setTimeout(() => {
      settings.value = known();
    }, 300);
    const made = await fork(b, { name: "notes", allow: [], prompt: "one" });
    expect(made).toMatchObject({ state: "answered" });
    expect(names.get(made.conversation)).toEqual({ name: "notes-2" });
    names.set(made.conversation, { name: "notes-2", archived: true });
    names.set("900", { name: "notes", archived: true });
    settings.value = known();
    const next = await fork(b, { name: "notes", allow: [], prompt: "two" });
    expect(names.get(next.conversation)).toEqual({ name: "notes" });
    // The session takes a model of the fork's own only with a level.
    const own = await fork(b, { name: "own", allow: [], prompt: "three", model: { provider: "p", model: "m" } });
    expect(choices).toEqual([{ conversation: own.conversation, model: { provider: "p", model: "m", thinking: expect.any(String) } }]);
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
