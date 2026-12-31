/**
 * The CLI's four tools on the durable engine's own bundle: Agent, SendMessage, ListAgents and TaskStop read like the
 * laptop's, the person's agent files decide the types, the shared cap queues instead of refusing, and nothing tells a
 * parent to start its helpers again after a restart (Pi Roam resumes them).
 *
 * The engine is loaded from dist/durable/engine.js on purpose: what a slice loads is the bundle.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { WRAP_UP_TEXT } from "../src/shared/turn-limit.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

type Bench = Awaited<ReturnType<typeof openBench>>;

/** Until check() is true, or a clear failure: these tests wait on stored work, never on a fixed sleep. */
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("waited for " + what + " for " + ms + " ms");
    await sleep(20);
  }
}

/** An agent file as the person writes it: frontmatter, then instructions. */
const agentFile = (lines: string[]) => lines.join("\n") + "\n";

const REVIEWER = agentFile([
  "---",
  'description: "Reviews a diff and says what is wrong."',
  'tools: "*"',
  "prompt_mode: append",
  "extensions: true",
  "skills: true",
  "model: faux/helper-model",
  "---",
  "Review the change, then report in one line.",
]);

// `allowed_subagents` IS THE FILE'S OWN WORD (src/shared/nesting.ts, the CLI's rule): a helper whose file leaves it
// out may start no one, whatever the caller names. The nesting case below needs it, so this file has it.
const WORKER = agentFile([
  "---",
  'description: "Works through a list."',
  "prompt_mode: append",
  "extensions: true",
  "skills: true",
  "allowed_subagents: all",
  "model: faux/helper-model",
  "---",
  "Do the task and report.",
]);

/** The same helper, with no opt-in: the CLI offers it no spawn tool at all, so its Agent call is nobody's. */
const LEAF = agentFile([
  "---",
  'description: "Works alone."',
  "prompt_mode: append",
  "extensions: true",
  "skills: true",
  "model: faux/helper-model",
  "---",
  "Do the task and report.",
]);

/** The person's own agent files, as a host reads them: ~/.pi/agent/agents/*.md and its subagents.json. */
function person(
  dir: string,
  options: { maxConcurrent?: number; maxDepth?: number; agents: Record<string, string> },
): { host: ReturnType<typeof durableHost>; cwd: string } {
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  writeFileSync(
    join(agentDir, "subagents.json"),
    JSON.stringify({
      disableDefaultAgents: true,
      maxConcurrent: options.maxConcurrent ?? 24,
      maxSubagentDepth: options.maxDepth ?? 2,
    }),
  );
  for (const [name, body] of Object.entries(options.agents)) writeFileSync(join(agentDir, "agents", name + ".md"), body);
  const cwd = join(dir, "project");
  mkdirSync(cwd, { recursive: true });
  return { host: durableHost({ agentDir, builtinToolNames: ["read", "bash", "codemode"] }), cwd };
}

/** Every line of a transcript that mentions text. */
const mentioning = (lines: string[], text: string) => lines.filter((line) => line.includes(text));

describe("the CLI's four tools on this engine", () => {
  let dir: string;
  let bench: Bench | undefined;
  const open = async (respond: Respond, files: Parameters<typeof person>[1], extra?: Record<string, unknown>) => {
    // `extra.rules` joins the person's files rather than replacing them, so a case that needs one rule (a person that
    // cannot be read) keeps the host the other cases use.
    const rules = { ...person(dir, files), ...((extra?.rules as object | undefined) ?? {}) };
    const rest = { ...extra };
    delete rest.rules;
    bench = await openBench(dir, respond, { heldPollMs: 50, gatePollMs: 50, rules, ...rest } as never);
    return bench;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "durable-surface-"));
  });
  afterEach(async () => {
    await bench?.close();
    bench = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts a helper of the person's own type, on that type's model, and its answer comes back", async () => {
    const b = await open(
      (text) => {
        if (text.includes("review it"))
          return call("Agent", { prompt: "Look at the diff", description: "review the diff", subagent_type: "reviewer" });
        if (text.includes("Look at the diff")) return "Found 3 issues.";
        return "ok";
      },
      { agents: { reviewer: REVIEWER } },
    );
    expect(await b.ask(b.root, "review it")).toBe("done");
    await until(async () => mentioning(await b.transcript(b.root), "Found 3 issues.").length > 0, "the helper's answer");
    expect(await b.quiet()).toBe(true);
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "Agent started in background.")).toHaveLength(1);
    expect(mentioning(lines, "Type: reviewer")).toHaveLength(1);
    expect(mentioning(lines, "Found 3 issues.")).toHaveLength(1);
    expect(b.requests.find(({ text }) => text.includes("Look at the diff"))?.model).toBe("helper-model");
    expect(Object.values(await b.rows())).toMatchObject([{ name: "reviewer", type: "reviewer" }]);
  }, 30000);

  it("keeps the models a type's file lets its helper go on with, and none for a file without a list", async () => {
    const withList = (line: string) => REVIEWER.replace("extensions: true", "extensions: true\n" + line);
    const b = await open(
      (text) => {
        const type = /start (\w+)/.exec(text)?.[1];
        return type === undefined ? "ok" : call("Agent", { prompt: "Look", description: "look around", subagent_type: type });
      },
      { agents: { listed: withList("scoped_models: mistral*/large:max, openai/luna"), alone: withList("scoped_models: none"), plain: REVIEWER } },
    );
    for (const type of ["listed", "alone", "plain"]) await b.ask(b.root, "start " + type);
    const models = Object.fromEntries(Object.values(await b.rows()).map((row) => [row.type, row.models]));
    expect(models).toEqual({ listed: ["mistral*/large:max", "openai/luna"], alone: [], plain: undefined });
  }, 30000);

  it("tells a helper at its turn limit to wrap up, not one that has answered, and stops it after the grace turns", async () => {
    // "work 3 times": three turns with a tool call, then the answer. "stubborn" ones don't listen.
    const next = (given: string) => {
      const done = given.split("ROUND-OVER").length - 1;
      const wanted = Number(/work (\d+) times/.exec(given)?.[1] ?? 0);
      const listens = given.includes(WRAP_UP_TEXT) && !given.includes("stubborn");
      return listens || done >= wanted ? `answer after ${done}` : { code: 'return "ROUND-" + "OVER"' };
    };
    for (const [prompt, requests, told, answer] of [
      ["work 1 times", 2, 0, "answer after 1"],
      ["work 9 times", 3, 1, "answer after 2"],
      ["stubborn work 6 times", 7, 1, "answer after 6"],
      ["stubborn work 9 times", 7, 1, "hit the turn limit before completion"],
    ] as const) {
      const b = await open(
        (text, model, given) =>
          text.includes("start it")
            ? call("Agent", { prompt, description: "work", subagent_type: "worker", max_turns: 2 })
            : model === "main-model"
              ? "ok"
              : next(given),
        { agents: { worker: WORKER } },
        { afterTool: (given: string) => (given.includes("start it") ? "ok" : next(given)) },
      );
      await b.ask(b.root, "start it");
      await until(async () => mentioning(await b.transcript(b.root), answer).length > 0, prompt + ": " + answer);
      const asked = b.requests.filter(({ model }) => model === "helper-model");
      expect(asked, prompt).toHaveLength(requests);
      expect(asked.at(-1)!.given.split(WRAP_UP_TEXT).length - 1, prompt).toBe(told);
      await bench?.close();
      bench = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("says which type an unknown name fell back to, the built-in types being off", async () => {
    const b = await open(
      (text) => {
        if (text.includes("look around"))
          return call("Agent", { prompt: "Find it", description: "search around", subagent_type: "Explore" });
        return "ok";
      },
      { agents: { reviewer: REVIEWER } },
    );
    await b.ask(b.root, "look around");
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, 'Note: Unknown agent type "Explore" — using general-purpose.')).toHaveLength(1);
    expect(Object.values(await b.rows())).toMatchObject([{ type: "general-purpose" }]);
  }, 30000);

  // THE CAP, measured rather than timed (2026-12-23): the earlier shape asserted right after `quiet()`, which is true
  // in the gap between a helper's answer and the parent's wake being stored — so it failed on a fast machine and passed
  // on a slow one. What it must prove is (a) the second helper's model call does not happen while the first one is in
  // its own, (b) never two at once, and (c) both answers arrive. (a) and (b) are counters here, not sleeps.
  // OPEN RED, and itfails is the honest shape of it: measured 2026-12-23, the gate never runs (Roam's carrier does
  // not set the input field it is keyed on), so a helper spawned past the cap delivers its first message at once while
  // the Agent tool answers "Position: queued". The case counts places rather than sleeps, so it will say so the day the
  // gate holds — and then this must become `it`, not be deleted. See the note at the gate in src/durable/engine.ts.
  it("queues past the shared cap instead of refusing, and never runs more than it at once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    let peak = 0;
    const overlap = { startedJobTwoWhileJobOneRan: false };
    let jobOneAnswered = false;
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "job one", description: "first job", subagent_type: "worker" });
        if (text.includes("start two"))
          return call("Agent", { prompt: "job two", description: "second job", subagent_type: "worker" });
        if (text.includes("job one")) {
          running += 1;
          peak = Math.max(peak, running);
          await gate;
          running -= 1;
          jobOneAnswered = true;
          return "first done";
        }
        if (text.includes("job two")) {
          // The whole point of the cap: this call may not begin while the first helper's own call is in flight.
          if (!jobOneAnswered) overlap.startedJobTwoWhileJobOneRan = true;
          running += 1;
          peak = Math.max(peak, running);
          running -= 1;
          return "second done";
        }
        return "ok";
      },
      { agents: { worker: WORKER }, maxConcurrent: 1 },
    );
    await b.ask(b.root, "start one");
    // The first helper is in its model call: it holds the one place.
    await until(() => b.requests.some(({ text }) => text.includes("job one")), "the first helper's request");
    await b.ask(b.root, "start two");
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "Position: queued (max 1 concurrent)").length).toBeGreaterThanOrEqual(1);
    // Nothing of job two while job one runs: no request, and no answer.
    expect(b.requests.some(({ text }) => text.includes("job two"))).toBe(false);
    release();
    await until(() => b.requests.some(({ text }) => text.includes("job two")), "the queued helper's request");
    expect(overlap.startedJobTwoWhileJobOneRan).toBe(false);
    expect(peak).toBe(1);
    // Both answers reach the parent's own transcript: waited for, because the wake that carries them is stored after
    // the helper's run ends (a fixed point in time here is the race this test used to have).
    await until(async () => {
      const now = await b.transcript(b.root);
      return mentioning(now, "first done").length >= 1 && mentioning(now, "second done").length >= 1;
    }, "both helpers' answers in the parent's chat");
    expect(await b.quiet()).toBe(true);
  }, 60000);

  it("starts the third of a burst only when one of the first two ends", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(
      async (text) => {
        // One turn, three spawns: the calls a model makes together when it fans out. Each spawn is made before any
        // helper has had the chance to take its place.
        if (text.includes("start three jobs"))
          return {
            calls: ["one", "two", "three"].map((name) =>
              call("Agent", { prompt: "job " + name, name, description: name + " job", subagent_type: "worker" }),
            ),
          };
        if (text.includes("job one") || text.includes("job two")) {
          await gate;
          return text.includes("job one") ? "first done" : "second done";
        }
        if (text.includes("job three")) return "third done";
        return "ok";
      },
      { agents: { worker: WORKER }, maxConcurrent: 2 },
    );
    await b.ask(b.root, "start three jobs");
    await until(
      () => b.requests.some(({ text }) => text.includes("job one")) && b.requests.some(({ text }) => text.includes("job two")),
      "the first two helpers' requests",
    );
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "Agent started in background.").length).toBe(2);
    expect(mentioning(lines, "Position: queued (max 2 concurrent)").length).toBe(1);
    // The third holds no place and has sent nothing.
    expect(b.requests.some(({ text }) => text.includes("job three"))).toBe(false);
    release();
    await until(() => b.requests.some(({ text }) => text.includes("job three")), "the queued helper's request");
    await until(async () => {
      const now = await b.transcript(b.root);
      return mentioning(now, "third done").length >= 1;
    }, "the queued helper's answer in the parent's chat");
    expect(await b.quiet()).toBe(true);
  }, 60000);

  it("stops an agent that is still queued, and its first message is never delivered", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "job one", name: "one", description: "first job", subagent_type: "worker" });
        if (text.includes("start two"))
          return call("Agent", { prompt: "job two", name: "two", description: "second job", subagent_type: "worker" });
        if (text.includes("stop two")) return call("TaskStop", { task_id: "two" });
        if (text.includes("who is running")) return call("ListAgents", {});
        if (text.includes("job one")) {
          await gate;
          return "first done";
        }
        if (text.includes("job two")) return "second done";
        return "ok";
      },
      { agents: { worker: WORKER }, maxConcurrent: 1 },
    );
    await b.ask(b.root, "start one");
    await until(() => b.requests.some(({ text }) => text.includes("job one")), "the first helper's request");
    await b.ask(b.root, "start two");
    // The roster says what the spawn said: this one waits for a place.
    await b.ask(b.root, "who is running");
    const queuedLine = mentioning(await b.transcript(b.root), "Name: two").find((line) => line.includes("Status: queued"));
    expect(queuedLine).toBeDefined();
    await b.ask(b.root, "stop two");
    release();
    await until(async () => mentioning(await b.transcript(b.root), "first done").length >= 1, "the first helper's answer");
    expect(mentioning(await b.transcript(b.root), 'Stopped "two (worker)"').length).toBe(1);
    // Its owner reads that it stopped, as for one that ran.
    await until(
      async () => mentioning(await b.transcript(b.root), "second job** (STOPPED BY YOU WITH TaskStop").length === 1,
      "the stopped helper's report",
    );
    // Stopped while queued: no run to unwind, and its first message is dropped, not delivered late.
    expect(b.requests.some(({ text }) => text.includes("job two"))).toBe(false);
    expect(mentioning(await b.transcript(b.root), "second done").length).toBe(0);
    expect(await b.quiet()).toBe(true);
  }, 60000);

  it("names the messages an agent never read because it was stopped while its model answered, and drops them", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "job one", name: "one", description: "first job", subagent_type: "worker" });
        if (text.includes("write one")) return call("SendMessage", { to: "one", message: "hurry up" });
        if (text.includes("stop one")) return call("TaskStop", { task_id: "one" });
        if (text.includes("wake one")) return call("SendMessage", { to: "one", message: "go on" });
        if (text.includes("go on")) return "went on";
        if (text.includes("job one")) await gate;
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await until(() => b.requests.some(({ text }) => text.includes("job one")), "the helper's request");
    await b.ask(b.root, "write one");
    // The bench's model doesn't hear the stop, so its answer has to come for the stop to end.
    const stopping = b.ask(b.root, "stop one");
    await until(async () => (await b.rows() as any)[String((await b.conversation("one")).id)]?.stoppedByOwner === true, "the stop");
    await sleep(200);
    release();
    await stopping;
    await until(
      async () => mentioning(await b.transcript(b.root), "Input not delivered because the agent finished first").length === 1,
      "the stopped helper's report",
    );
    await b.ask(b.root, "wake one");
    await until(async () => mentioning(await b.transcript(b.root), "went on").length >= 1, "the woken helper's answer");
    expect(mentioning(await b.transcript(await b.conversation("one")), "hurry up")).toHaveLength(0);
    expect(await b.quiet()).toBe(true);
  }, 60000);

  it("addresses a helper by name and by an id prefix, and refuses what is not there", async () => {
    const b = await open(
      async (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "wait here", description: "one helper", subagent_type: "worker" });
        if (text.includes("by name")) return call("SendMessage", { to: "worker", message: "say hi" });
        if (text.includes("by prefix")) {
          const id = Object.keys(await b.rows())[0] ?? "1";
          return call("SendMessage", { to: id.slice(0, 4), message: "say hi again" });
        }
        if (text.includes("nowhere")) return call("SendMessage", { to: "nobody", message: "hello" });
        if (text.includes("say hi")) return "hi there";
        if (text.includes("wait here")) return "waiting";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await b.ask(b.root, "write by name");
    await b.ask(b.root, "write by prefix");
    await b.ask(b.root, "write nowhere");
    // A message to an agent that hasn't started waits for its task to go first.
    expect(await b.quiet()).toBe(true);
    const lines = await b.transcript(b.root);
    expect(mentioning(lines, "hi there").length).toBeGreaterThanOrEqual(1);
    expect(mentioning(lines, 'No agent "nobody" exists in this host')).toHaveLength(1);
  }, 30000);

  // The bench has no session, where main reaches its own agents alone; in Pi Roam it reaches those below them too.
  it("sends a broadcast past an agent it can't reach, and says who got it and who didn't", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await open(
      async (text) => {
        if (text.includes("start one")) return call("Agent", { prompt: "job one", name: "one", description: "first job", subagent_type: "worker" });
        if (text.includes("tell everybody")) return call("SendMessage", { to: "*", message: "hurry up" });
        if (text.includes("job one")) return call("Agent", { prompt: "job below", name: "below", description: "a job below", subagent_type: "worker" });
        if (text.includes("job below")) await gate;
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await until(() => b.requests.some(({ text }) => text.includes("job below")), "the request of the agent below");
    await b.ask(b.root, "tell everybody");
    const told = mentioning(await b.transcript(b.root), "- below (worker)").join("\n");
    release();
    expect(told).toContain("- below (worker): nothing was delivered: it can't be reached from here.");
    expect(await b.quiet()).toBe(true);
  }, 60000);

  it("lists the agents with the CLI's fields", async () => {
    const b = await open(
      (text) => {
        if (text.includes("start one"))
          return call("Agent", { prompt: "wait here", description: "one helper", subagent_type: "worker" });
        if (text.includes("who is there")) return call("ListAgents", {});
        if (text.includes("wait here")) return "waiting";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await b.ask(b.root, "who is there");
    const lines = await b.transcript(b.root);
    const roster = mentioning(lines, "Name: worker").join("\n");
    for (const field of ["Id: ", "Owner: ", "Type: worker", "Elapsed: ", "Tool: ", "Last: "]) expect(roster).toContain(field);
  }, 30000);

  it("lists what a finished agent said last, and its time stands still", async () => {
    const b = await open(
      (text) => {
        if (text.includes("start one")) return call("Agent", { prompt: "wait here", description: "one helper", subagent_type: "worker" });
        if (text.includes("who is there")) return call("ListAgents", {});
        if (text.includes("wait here")) return "I looked.\nThe docs agree.";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start one");
    await until(async () => mentioning(await b.transcript(b.root), "The docs agree.").length > 0, "the report");
    expect(await b.quiet()).toBe(true);
    const line = async () => {
      await b.ask(b.root, "who is there");
      return mentioning(await b.transcript(b.root), "Name: worker").at(-1)!;
    };
    const first = await line();
    expect(first).toContain("Status: completed");
    expect(first).toContain("Last: The docs agree.");
    await sleep(1200);
    expect(/Elapsed: [\d.]+s \|/.exec(await line())?.[0]).toBe(/Elapsed: [\d.]+s \|/.exec(first)?.[0]);
  }, 30000);

  it("stops a helper and the helpers it started, and says so once", async () => {
    const b = await open(
      async (text) => {
        if (text.includes("go deep"))
          return call("Agent", { prompt: "outer work", description: "outer helper", subagent_type: "worker", name: "outer" });
        if (text.includes("outer work"))
          return call("Agent", { prompt: "inner work", description: "inner helper", subagent_type: "worker", name: "inner" });
        if (text.includes("inner work")) return "inner done";
        if (text.includes("stop it")) return call("TaskStop", { task_id: "outer" });
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "go deep");
    await until(async () => Object.keys(await b.rows()).length === 2, "both helpers to be registered");
    await b.ask(b.root, "stop it");
    await until(
      async () => (await b.transcript(b.root)).some((line) => line.includes('Stopped "outer (worker)" (id ')),
      "the stop's answer",
    );
    expect(await b.quiet()).toBe(true);
  }, 30000);

  it("offers a helper that never opted into nesting no spawn tool, so the call it makes anyway is refused and it goes on", async () => {
    const b = await open(
      async (text) => {
        if (text.includes("use a leaf"))
          return call("Agent", { prompt: "leaf work", description: "a leaf helper", subagent_type: "leaf", name: "leaf" });
        if (text.includes("leaf work"))
          return call("Agent", { prompt: "and more", description: "a second helper", subagent_type: "worker" });
        if (text.includes("and more")) return "should never start";
        if (text.includes("report back")) return "the leaf's own answer";
        return "ok";
      },
      { agents: { leaf: LEAF, worker: WORKER } },
    );
    await b.ask(b.root, "use a leaf");
    // THE CLI GIVES SUCH A HELPER NO SPAWN TOOL AT ALL (src/nested-tools.ts: `if (allowedSubagents === undefined &&
    // context.carriesSpawnPair !== true) return [listAgentsTool, sendMessageTool]`), so this is not the nesting rule's
    // sentence — that one answers a helper allowed to ask. A model can call a tool it was never offered, and the host
    // answers the call itself: no tool runs, the result is an error, the run goes on. This engine keeps the pair from
    // the helper for the same reason (src/durable/parts.ts), so the scripted leaf's call meets the host's own words.
    await until(
      async () => mentioning(await b.transcript(await b.conversation("leaf")), "Tool Agent is not available").length > 0,
      "the leaf's refusal",
    );
    // Only the leaf exists: the type it named was never started, and the refusal did not end its run.
    expect(Object.keys(await b.rows())).toHaveLength(1);
    // Asked in its own chat, so that is where it answers: only a message an agent sent is reported to that agent.
    const leaf = await b.conversation("leaf");
    await b.ask(leaf, "report back");
    await until(
      async () => mentioning(await b.transcript(leaf), "the leaf's own answer").length > 0,
      "the leaf's answer after the refusal",
    );
    expect(await b.quiet()).toBe(true);
  }, 30000);

  it("refuses a type the helper's file does not list, and names what it may start", async () => {
    const narrow = agentFile([
      "---",
      'description: "Starts only workers."',
      "prompt_mode: append",
      "extensions: true",
      "skills: true",
      "allowed_subagents:",
      "  - worker",
      "model: faux/helper-model",
      "---",
      "Do the task and report.",
    ]);
    const b = await open(
      async (text) => {
        if (text.includes("go narrow"))
          return call("Agent", { prompt: "narrow work", description: "a narrow helper", subagent_type: "narrow", name: "narrow" });
        if (text.includes("narrow work"))
          return call("Agent", { prompt: "and one more", description: "a helper of its own", subagent_type: "leaf" });
        return "ok";
      },
      { agents: { narrow, leaf: LEAF, worker: WORKER } },
    );
    await b.ask(b.root, "go narrow");
    await until(
      async () =>
        mentioning(
          await b.transcript(await b.conversation("narrow")),
          'Nested agent type "leaf" is not allowed for this parent. Allowed: worker.',
        ).length > 0,
      "the narrow helper's refusal",
    );
    expect(Object.keys(await b.rows())).toHaveLength(1);
    expect(await b.quiet()).toBe(true);
  }, 30000);

  // WHAT THE RETIRED test/roam-engine.test.ts CARRIED, ported (2026-12-23): that file drove Roam's own six tools
  // (spawn/send/answer/update/stop/list) through act(), which is no longer the surface a model sees — the four tools
  // are. Its behaviours that still have a meaning are here; the rest tested the tools this change replaced (answer
  // routing between the six, per-call tools, a reply schema, a model update mid-run) and are gone with them.
  /** pi-fallback-provider's half: whether a helper whose run failed may still go on with another model. */
  const GOES_ON = Symbol.for("pi.goes-on");
  const world = globalThis as unknown as Record<symbol, unknown>;

  it("tells the chat nothing of a failed model while the helper goes on with the next, then its answer, once", async () => {
    let goesOn = true;
    let tries = 0;
    world[GOES_ON] = { asks: () => goesOn, stop: () => {} };
    try {
      const b = await open(
        (text) => {
          if (text.includes("start it")) return call("Agent", { prompt: "look at the first", description: "first job", subagent_type: "worker" });
          if (text.includes("look at the first")) {
            if (++tries === 1) throw new Error("400: the first model does not take this");
            return "answered by the second";
          }
          return "ok";
        },
        { agents: { worker: WORKER } },
      );
      await b.ask(b.root, "start it");
      await until(() => tries === 1, "the first model's failure");
      const helper = await b.conversation("worker");
      await helper.waitForIdle(b.context);
      await sleep(200);
      expect((await b.transcript(b.root)).filter((line) => line.includes("does not take this"))).toEqual([]);

      await helper.submit({ type: "continue", requestId: "go-on" }, b.context);
      await until(() => tries === 2, "the second model's turn");
      await helper.waitForIdle(b.context);
      goesOn = false;
      await until(async () => mentioning(await b.transcript(b.root), "answered by the second").length > 0, "the answer in the chat");
      expect(await b.quiet()).toBe(true);
      const lines = await b.transcript(b.root);
      expect(mentioning(lines, "answered by the second")).toHaveLength(1);
      expect(mentioning(lines, "completed: first job")).toHaveLength(1);
      expect(mentioning(lines, "does not take this")).toEqual([]);
    } finally {
      delete world[GOES_ON];
    }
  }, 30000);

  it("says a helper failed once its last model did, and stops one that waits for its next try", async () => {
    let goesOn = true;
    const stopped: string[] = [];
    world[GOES_ON] = {
      asks: () => goesOn,
      stop: (conversation: string) => {
        stopped.push(conversation);
        goesOn = false;
      },
    };
    try {
      const b = await open(
        (text) => {
          if (text.includes("start it")) return call("Agent", { prompt: "look at the first", description: "first job", subagent_type: "worker" });
          if (text.includes("start another")) return call("Agent", { prompt: "look at the second", description: "second job", subagent_type: "worker", name: "other" });
          if (text.includes("stop it")) return call("TaskStop", { task_id: "other" });
          if (text.includes("look at the first") || text.includes("look at the second")) throw new Error("400: no model takes this");
          return "ok";
        },
        { agents: { worker: WORKER } },
      );
      await b.ask(b.root, "start it");
      await until(() => b.requests.some(({ text }) => text.includes("look at the first")), "the first helper's turn");
      goesOn = false;
      await until(async () => mentioning(await b.transcript(b.root), "error: first job").length > 0, "the failure in the chat");
      expect(mentioning(await b.transcript(b.root), "no model takes this")).toHaveLength(1);

      goesOn = true;
      await b.ask(b.root, "start another");
      const other = await b.conversation("other");
      await other.waitForIdle(b.context);
      await b.ask(b.root, "stop it");
      await until(() => stopped.length > 0, "the stop");
      expect(stopped).toEqual([String(other.id)]);
      expect(await b.quiet()).toBe(true);
    } finally {
      delete world[GOES_ON];
    }
  }, 30000);

  it("writes to a finished helper, which resumes with its own conversation", async () => {
    const b = await open(
      (text) => {
        if (text.includes("start it"))
          return call("Agent", { prompt: "first job", description: "first job", subagent_type: "worker" });
        if (text.includes("first job")) return "first done";
        if (text.includes("write to it")) return call("SendMessage", { to: "worker", message: "second job" });
        if (text.includes("second job")) return "second done";
        return "ok";
      },
      { agents: { worker: WORKER } },
    );
    await b.ask(b.root, "start it");
    await until(
      async () => mentioning(await b.transcript(b.root), "first done").length >= 1,
      "the first answer in the chat",
    );
    await b.ask(b.root, "write to it");
    await until(
      async () => mentioning(await b.transcript(b.root), "second done").length >= 1,
      "the resumed answer in the chat",
    );
    // The helper kept ONE conversation: the second task came into it, after the first, with no new helper row.
    const helper = await b.transcript(await b.conversation("worker"));
    expect(helper.filter((line) => line.includes("first job")).length).toBeGreaterThanOrEqual(1);
    expect(helper.filter((line) => line.includes("second job")).length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(await b.rows())).toHaveLength(1);
    expect(await b.quiet()).toBe(true);
  }, 60000);

  // THE MOVE'S ONE COST, refused in words (2026-12-23): this chat's files are read on the machine it works at, and a
  // read that failed is the tool's sentence — never a helper started with the person's own types silently missing.
  it("refuses to start an agent when the person's files cannot be read, and says which file", async () => {
    const b = await open(
      (text) => {
        if (text.includes("review it"))
          return call("Agent", { prompt: "Look at the diff", description: "review the diff", subagent_type: "reviewer" });
        return "ok";
      },
      { agents: { reviewer: REVIEWER } },
      {
        rules: {
          person: async () => ({
          refusal:
            'This chat\'s own agent files could not be read: "/home/agent/.pi/agent/agents" said "Permission denied". ' +
            "No agent was started, because starting one without your agent types would run the wrong one.",
          }),
        },
      },
    );
    expect(await b.ask(b.root, "review it")).toBe("done");
    const lines = await b.transcript(b.root);
    expect(lines.some((line) => line.includes("Permission denied"))).toBe(true);
    expect(mentioning(lines, "Agent started in background.")).toHaveLength(0);
    // Nothing was registered, so nothing can be listed as a helper.
    expect(Object.keys(await b.rows())).toEqual([]);
  }, 30000);
});
