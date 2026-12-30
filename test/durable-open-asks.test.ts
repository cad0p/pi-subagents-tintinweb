/**
 * An agent with a question open to a person reports when it has nothing left to do, and again when the answer has woken it.
 * On the built bundle a slice loads, with a list in place of the host's questions.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { CAP_REPORT_STEER, OPEN_ASK_NOTE } from "../src/shared/tool-texts.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

const agent = (name: string, prompt: string, type = "general-purpose") => ({
  call: "Agent",
  args: { prompt, description: name, subagent_type: type, name },
});
/** Only an agent whose file says so may start others. */
const LEAD = ["---", 'description: "Starts others."', "prompt_mode: append", "extensions: true", "allowed_subagents: all", "---", "Do the task."].join("\n") + "\n";

describe("an agent with a question open to a person", () => {
  let dir: string;
  let bench: Awaited<ReturnType<typeof openBench>> | undefined;
  /** The open questions by the helper's conversation. */
  const open = new Map<string, string[]>();
  let failing = false;
  /** The host was asked with the engine's stand-in for the session's worker, on which it can get nothing. */
  let standIn = false;
  const respond: Respond = async (text) => {
    if (text === "begin") return { calls: [agent("asker", "ask for it")] };
    if (text === "begin nested") return { calls: [agent("lead", "start the asker", "lead")] };
    if (text.endsWith("start the asker")) return { calls: [agent("asker", "ask for it")] };
    if (text === "who") return call("ListAgents", {});
    if (text === "halt") return call("TaskStop", { task_id: "asker" });
    if (text === CAP_REPORT_STEER) return call("SendMessage", { to: "@parent", message: "still waiting" });
    if (text.includes("ask for it")) return "waits for the yes";
    if (text.includes("the answer")) return "acted on " + text;
    return "noted";
  };
  const start = async () => {
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(dir, "project"), { recursive: true });
    writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ maxSubagentDepth: 2 }));
    writeFileSync(join(agentDir, "agents", "lead.md"), LEAD);
    bench = await openBench(dir, respond, {
      rules: { host: durableHost({ agentDir, builtinToolNames: ["read", "bash", "codemode"] }), cwd: join(dir, "project") },
      asks: {
        open: async (helper: string, context: Context) => {
          // This bench has no worker: only the stand-in answers.
          standIn ||= await (async () => chord(async () => true, context))().catch(() => false);
          if (failing) throw new Error("not there");
          return open.get(helper) ?? [];
        },
        takeBack: async (helper: string) => void open.delete(helper),
      },
    } as never);
    return bench;
  };
  type Bench = Awaited<ReturnType<typeof start>>;
  const until = async (what: string, test: () => Promise<boolean>) => {
    const end = Date.now() + 8000;
    while (!(await test().catch(() => false))) {
      if (Date.now() > end) throw new Error("not in time: " + what + "\n" + (await bench!.transcript(bench!.root)).join("\n"));
      await sleep(20);
    }
  };
  /** The question is there as soon as the helper is. */
  const asks = async (b: Bench, ...questions: string[]) => {
    failing = true;
    await until("the helper", async () => (await b.conversation("asker")) !== undefined);
    open.set(String((await b.conversation("asker")).id), questions);
    failing = false;
  };
  const answer = async (b: Bench, said: string, left: string[] = []) => {
    const chat = await b.conversation("asker");
    await chat.submit({ type: "input", content: said, whenBusy: "steer", requestId: said }, BACKGROUND_CONTEXT);
    open.set(String(chat.id), left);
  };
  const heard = async (b: Bench, from: string, by = b.root) =>
    (await b.transcript(by)).filter((line) => line.startsWith("user") && line.includes('name="' + from + '"'));
  const reports = (b: Bench, from: string, count: number) =>
    until(count + " reports of " + from, async () => (await heard(b, from)).length === count);
  const said = async (b: Bench, asked: string) => {
    await b.ask(b.root, asked);
    return (await b.transcript(b.root)).findLast((line) => line.startsWith("toolResult"))!;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-open-asks-"));
    open.clear();
    failing = false;
    standIn = false;
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports at once, once per answer, and is done after the last", async () => {
    const b = await start();
    failing = true;
    await b.ask(b.root, "begin");
    await asks(b, "one", "two");
    await reports(b, "asker", 1);
    expect((await heard(b, "asker"))[0]).toContain("waits for the yes");
    expect((await heard(b, "asker"))[0]).toContain(OPEN_ASK_NOTE);
    expect(await said(b, "who")).toMatch(/asker.*running/s);
    await sleep(600);
    expect(await heard(b, "asker")).toHaveLength(1);
    await answer(b, "the answer to one", ["two"]);
    await reports(b, "asker", 2);
    expect((await heard(b, "asker"))[1]).toContain("acted on the answer to one");
    expect((await heard(b, "asker"))[1]).toContain(OPEN_ASK_NOTE);
    await answer(b, "the answer to two");
    await reports(b, "asker", 3);
    expect((await heard(b, "asker"))[2]).not.toContain(OPEN_ASK_NOTE);
    await until("no carrier", async () => (await b.messagesUnderWay()) === 0);
    expect(await said(b, "who")).not.toMatch(/asker.*running/s);
    expect(standIn).toBe(false);
  });

  it("hears the answer after a restart", async () => {
    let b = await start();
    failing = true;
    await b.ask(b.root, "begin");
    await asks(b, "one");
    await reports(b, "asker", 1);
    await b.close();
    b = await start();
    await answer(b, "the answer to one");
    await reports(b, "asker", 2);
    expect((await heard(b, "asker"))[1]).toContain("acted on the answer to one");
  });

  it("lets the agent that started it report too, and again after it", async () => {
    const b = await start();
    failing = true;
    await b.ask(b.root, "begin nested");
    await asks(b, "one");
    await until("a report of lead", async () => (await heard(b, "lead")).length > 0);
    const before = (await heard(b, "lead")).length;
    expect((await heard(b, "lead")).at(-1)).toContain(OPEN_ASK_NOTE);
    await answer(b, "the answer to one");
    await until("another report of lead", async () => (await heard(b, "lead")).length > before);
    await until("no carrier", async () => (await b.messagesUnderWay()) === 0);
    expect((await heard(b, "lead")).at(-1)).not.toContain(OPEN_ASK_NOTE);
    expect(await heard(b, "asker", await b.conversation("lead"))).toHaveLength(2);
  });

  it("takes its questions back when it is stopped, and says once that it was", async () => {
    const b = await start();
    failing = true;
    await b.ask(b.root, "begin");
    await asks(b, "one");
    await reports(b, "asker", 1);
    await said(b, "halt");
    expect(open.size).toBe(0);
    await until("no carrier", async () => (await b.messagesUnderWay()) === 0);
    await reports(b, "asker", 2);
    expect((await heard(b, "asker"))[1]).toContain("stopped");
    expect(await said(b, "who")).not.toMatch(/asker.*running/s);
  });

  it("isn't reported a second time for the message the time cap asked for", async () => {
    const b = await start();
    failing = true;
    await b.ask(b.root, "begin");
    await asks(b, "one");
    await reports(b, "asker", 1);
    await answer(b, CAP_REPORT_STEER, ["one"]);
    await until("the message", async () => (await b.transcript(b.root)).some((line) => line.includes("still waiting")));
    await sleep(1000);
    expect((await heard(b, "asker")).filter((line) => line.includes(OPEN_ASK_NOTE))).toHaveLength(1);
    await answer(b, "the answer to one");
    await until("the last report", async () => (await heard(b, "asker")).some((line) => line.includes("acted on the answer")));
  });
});
