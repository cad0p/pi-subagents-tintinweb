/**
 * Pi Roam's subagent engine behind src/durable/engine.ts, on the built bundle: what a slice would load.
 *
 * These are also the gate for a new Pi Roam version: the engine's files are not part of its public exports, so a bump
 * may change them without a word. A bump that breaks one of these behaviours fails here.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configure } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

const root = fileURLToPath(new URL("..", import.meta.url));
type Bench = Awaited<ReturnType<typeof openBench>>;
const say = (lines: string[], text: string) => lines.filter((line) => line.startsWith("user:") && line.includes(text));

describe("roam engine", () => {
  let dir: string;
  let bench: Bench | undefined;
  const open = async (respond: Respond, options?: Parameters<typeof openBench>[2]) => {
    bench = await openBench(dir, respond, options);
    return bench;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "roam-engine-"));
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("brings a helper's answer back to the conversation that started it", async () => {
    const b = await open((text) => {
      if (text.includes("review it")) return act("spawn", { name: "reviewer", task: "Look at the diff" });
      if (text.includes("Look at the diff")) return "Found 3 issues.";
      return "ok";
    });
    expect(await b.ask(b.root, "review it")).toBe("done");
    expect(await b.quiet()).toBe(true);
    expect(say(await b.transcript(b.root), "Found 3 issues.")).toHaveLength(1);
    // No model asked for: its parent's.
    expect(b.requests.find(({ text }) => text.includes("Look at the diff"))?.model).toBe("main-model");
    const rows = await b.rows();
    expect(b.helpersOf(rows, b.root.id)).toMatchObject([{ name: "reviewer", parent: String(b.root.id) }]);
    expect(b.reports).toEqual([]);
  });

  it("changes a helper's model, and gives its parent's back on null", async () => {
    const model = { provider: "faux", model: "helper-model", thinking: "off" };
    const b = await open((text) => {
      if (text.includes("start one")) return act("spawn", { name: "one", task: "first task", model });
      if (text.includes("follow me")) return act("update", { name: "one", model: null });
      if (text.includes("again")) return act("send", { to: "one", message: "second task" });
      return "done";
    });
    for (const text of ["start one", "follow me", "again"]) {
      await b.ask(b.root, text);
      expect(await b.quiet()).toBe(true);
    }
    const asked = (task: string) => b.requests.find(({ text }) => text.includes(task))?.model;
    expect([asked("first task"), asked("second task")]).toEqual(["helper-model", "main-model"]);
  });

  it("keeps two threads apart, also with the same helper name", async () => {
    const b = await open((text) => {
      const thread = /ask from (\w+)/.exec(text)?.[1];
      if (thread !== undefined) return act("spawn", { name: "helper", task: `question of ${thread}` });
      const of = /question of (\w+)/.exec(text)?.[1];
      return of === undefined ? "ok" : `answer for ${of}`;
    });
    const second = await b.thread();
    await Promise.all([b.ask(b.root, "ask from first"), b.ask(second, "ask from second")]);
    expect(await b.quiet([b.root, second])).toBe(true);
    const [one, two] = [await b.transcript(b.root), await b.transcript(second)];
    expect([say(one, "answer for first"), say(one, "answer for second")].map((l) => l.length)).toEqual([1, 0]);
    expect([say(two, "answer for first"), say(two, "answer for second")].map((l) => l.length)).toEqual([0, 1]);
  });

  it("holds a helper's report until its own helper answered, and sends the newest answer", async () => {
    const b = await open(async (text) => {
      if (text.includes("lead it")) return act("spawn", { name: "lead", task: "Lead the work" });
      if (text.includes("Lead the work")) return act("spawn", { name: "digger", task: "Dig" });
      if (text.includes("Dig")) {
        await sleep(300);
        return "Dug it up.";
      }
      if (text.includes("Dug it up.")) return "All done: dug up.";
      return "ok";
    });
    await b.ask(b.root, "lead it");
    expect(await b.quiet()).toBe(true);
    const main = (await b.transcript(b.root)).filter((line) => line.startsWith("user:"));
    expect(main).toHaveLength(2);
    expect(main[1]).toContain("All done: dug up.");
    const rows = await b.rows();
    const digger = await b.conversation("digger");
    expect([b.depthOf(rows, b.root.id), b.depthOf(rows, digger.id)]).toEqual([0, 2]);
  });

  it("does not hold two helpers that write to each other", async () => {
    const b = await open((text) => {
      if (text.includes("start b")) return act("spawn", { name: "b", task: "Wait for a" });
      if (text.includes("start a")) return act("spawn", { name: "a", task: "Greet b" });
      if (text.includes("Greet b")) return act("send", { to: "b", message: "hi from a" });
      if (text.includes("hi from a")) return act("send", { to: "a", message: "hi from b" });
      return "ok";
    });
    await b.ask(b.root, "start b");
    expect(await b.quiet()).toBe(true);
    await b.ask(b.root, "start a");
    expect(await b.quiet([b.root], 5000)).toBe(true);
    expect(say(await b.transcript(await b.conversation("a")), "hi from b")).toHaveLength(1);
  });

  it("lists what each helper is doing, and a helper's own helpers beside its siblings", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(async (text) => {
      if (text.includes("start busy")) return act("spawn", { name: "busy", task: "Take long" });
      if (text.includes("start lead")) return act("spawn", { name: "lead", task: "Lead" });
      if (text.includes("Take long")) await held;
      if (text.includes("Lead")) return act("spawn", { name: "digger", task: "Dig" });
      if (text.includes("who")) return act("list", {});
      return "ok";
    });
    await b.ask(b.root, "start busy");
    await b.ask(b.root, "start lead");
    const lead = await b.conversation("lead");
    await lead.waitForIdle(b.context);
    const listed = async (of: any) => {
      await b.ask(of, "who");
      const result = (await b.transcript(of)).filter((line) => line.startsWith("toolResult:")).at(-1)!;
      return [...result.matchAll(/"?name"?:\s*"(\w+)"[\s\S]*?"?state"?:\s*"(\w+)"/g)].map(([, name, state]) => [name, state]);
    };
    const main = await listed(b.root);
    expect(main).toEqual(expect.arrayContaining([["busy", "working"]]));
    expect(main.map(([name]) => name)).not.toContain("digger");
    expect((await listed(lead)).map(([name]) => name).sort()).toEqual(["busy", "digger", "lead"]);
    release();
    expect(await b.quiet()).toBe(true);
  });

  // Both ways a message reaches a helper: an agent's `send`, and a person writing in the helper's own chat.
  const helperModel = { provider: "faux", model: "helper-model", thinking: "off" };
  const helperCalls = (b: Bench) => b.requests.filter(({ model }) => model === "helper-model");

  it.each(["agent", "person"])("puts a message from the %s in a working helper's next model call", async (writer) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(async (text) => {
      if (text.includes("start it")) return act("spawn", { name: "painter", task: "Paint the door", model: helperModel });
      if (text.includes("tell it")) return act("send", { to: "painter", message: "make it blue" });
      if (text.includes("Paint the door")) {
        await held;
        return act("list", {});
      }
      if (text.includes("make it blue")) return "Painted, in the colour you said.";
      return "ok";
    });
    await b.ask(b.root, "start it");
    await b.delivered(1);
    if (writer === "agent") {
      await b.ask(b.root, "tell it");
      await b.delivered(2);
    } else {
      // As pc-agentd admits what a person writes while a turn runs (bb's turn/steer).
      const input = { type: "input", content: "make it blue", whenBusy: "steer" };
      await (await b.conversation("painter")).submit(input, b.context);
    }
    release();
    expect(await b.quiet()).toBe(true);
    // The very next call after the one it was on: not a run of its own once the work is done.
    expect(helperCalls(b)).toHaveLength(2);
    expect(helperCalls(b)[1]!.text).toContain("make it blue");
    expect(say(await b.transcript(b.root), "Painted, in the colour you said.")).toHaveLength(1);
  });

  it.each(["agent", "person"])("lets the %s write to a finished helper, which still knows its work", async (writer) => {
    const b = await open((text) => {
      if (text.includes("start it")) return act("spawn", { name: "painter", task: "Paint the door blue", model: helperModel });
      if (text.includes("ask it")) return act("send", { to: "painter", message: "which colour" });
      if (text.includes("Paint the door blue")) return "Painted.";
      if (text.includes("which colour")) return "The one you asked for.";
      return "ok";
    });
    await b.ask(b.root, "start it");
    expect(await b.quiet()).toBe(true);
    const painter = await b.conversation("painter");
    await b.ask(writer === "agent" ? b.root : painter, writer === "agent" ? "ask it" : "which colour");
    expect(await b.quiet([b.root, painter])).toBe(true);
    const second = helperCalls(b).find(({ text }) => text.includes("which colour"));
    expect(second?.given).toContain("Paint the door blue");
    expect(second?.given).toContain("Painted.");
    expect((await b.transcript(painter)).at(-1)).toBe("assistant: The one you asked for.");
    // What a person asks a helper is between the two of them: the main agent isn't told.
    const told = say(await b.transcript(b.root), "The one you asked for.");
    expect(told).toHaveLength(writer === "agent" ? 1 : 0);
  });

  /** A host that trusts every folder, and one that trusts none: the two halves of the shared check. */
  const trusting = (trusted: boolean) => ({
    trust: {
      override: () => undefined,
      decision: () => trusted,
      needsDecision: () => true,
      trustedByDefault: () => false,
      howToTrust: "ask the person, in this chat, to trust it",
    },
  });

  it("runs a helper in the folder it names, and the folder is on its own conversation", async () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const b = await open(
      (text) => {
        if (text.includes("there")) return act("spawn", { name: "one", task: "paint the door", location: { folder: elsewhere } });
        if (text.includes("paint the door")) return "painted it";
        return "ok";
      },
      trusting(true),
    );
    await b.ask(b.root, "there");
    expect(await b.quiet()).toBe(true);
    expect((await b.agentOf(await b.conversation("one"))).cwd).toBe(elsewhere);
    // The answer still comes back to the conversation that started it.
    expect(say(await b.transcript(b.root), "painted it")).toHaveLength(1);
    expect((await b.rows())[String((await b.conversation("one")).id)]).toMatchObject({ cwd: elsewhere });
  });

  it("refuses a folder the host does not trust, with the shared sentence, and starts nothing", async () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const b = await open(
      (text) => {
        if (text.includes("there")) return act("spawn", { name: "one", task: "work there", location: { folder: elsewhere } });
        return "ok";
      },
      trusting(false),
    );
    await b.ask(b.root, "there");
    const result = (await b.transcript(b.root)).filter((line) => line.startsWith("toolResult:")).at(-1)!;
    expect(result).toContain("is not a trusted project, so no agent can run there");
    expect(result).toContain("ask the person, in this chat, to trust it");
    expect(await b.rows()).toEqual({});
    expect(b.requests.filter(({ text }) => text.includes("work there"))).toEqual([]);
  });

  it("refuses a folder that is the conversation's own, and a location on an update", async () => {
    const own = join(dir, "here");
    mkdirSync(own, { recursive: true });
    const b = await open(
      (text) => {
        if (text.includes("here")) return act("spawn", { name: "one", task: "t", location: { folder: own } });
        if (text.includes("move")) return act("update", { name: "one", location: { folder: own } });
        return "ok";
      },
      trusting(true),
    );
    // The conversation works in `own`: the folder `location` may not name, as in the CLI.
    await b.harness.commit(async (tx: any) => {
      await configure(tx, b.root.id, { cwd: own });
    }, b.context);
    await b.ask(b.root, "here");
    await b.ask(b.root, "move");
    const results = (await b.transcript(b.root)).filter((line) => line.startsWith("toolResult:"));
    expect(results[0]).toContain("this session's own directory");
    expect(results[1]).toContain("folder is set when it starts");
    expect(await b.rows()).toEqual({});
  });

  it("refuses a reply schema", async () => {
    const b = await open((text) => {
      if (text.includes("schema")) return act("spawn", { name: "x", task: "t", wait: true, schema: { type: "object" } });
      return "ok";
    }, trusting(true));
    await b.ask(b.root, "schema");
    const results = (await b.transcript(b.root)).filter((line) => line.startsWith("toolResult:"));
    expect(results[0]).toContain("schema is not available here");
    expect(await b.rows()).toEqual({});
  });

  it("delivers the answer once after the process was killed mid-answer", async () => {
    const script = fileURLToPath(new URL("./helpers/roam-engine-bench.ts", import.meta.url));
    const killed = spawnSync(process.execPath, [script, dir], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const b = await open((text) => (text.includes("Think long") ? "Slow answer." : "ok"));
    b.harness.resume();
    expect(await b.quiet()).toBe(true);
    expect(say(await b.transcript(b.root), "Slow answer.")).toHaveLength(1);
  }, 30_000);

  it("tells the host once per helper, with who started it and its task", async () => {
    const started: any[] = [];
    const b = await open(
      (text) => {
        if (text.includes("start one")) return act("spawn", { name: "one", task: "Read the logs" });
        if (text.includes("tell it")) return act("send", { to: "one", message: "then the config" });
        return "ok";
      },
      { helperStarted: (helper: any) => void started.push(helper) },
    );
    await b.ask(b.root, "start one");
    expect(await b.quiet()).toBe(true);
    await b.ask(b.root, "tell it");
    expect(await b.quiet()).toBe(true);
    const one = await b.conversation("one");
    expect(started).toEqual([{ parent: String(b.root.id), conversation: String(one.id), name: "one", task: "Read the logs", model: null }]);
  });

  it("ends a first message whose helper was never registered", async () => {
    const b = await open(() => "ok", { rowWaitMs: 100 });
    const Carrier = b.engine.tasks.find((task: any) => task.definition.name === "pi.subagents.reporter");
    await b.harness.commit(async (tx: any) => {
      const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const author = { kind: "agent", conversation: String(b.root.id) };
      const input = { to: child.id, name: "lost", text: "never sent", author, first: true };
      await tx.createTask(Carrier, input, { ownership: { kind: "conversation" }, conversationId: b.root.id, background: true });
    }, b.context);
    expect(await b.messagesUnderWay()).toBe(1);
    b.harness.resume();
    expect(await b.quiet([], 3000)).toBe(true);
    expect(b.requests).toEqual([]);
  });
});
