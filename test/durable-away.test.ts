/**
 * An agent whose work is over for `evictAfterMinutes` leaves the list and gives its name back, as in the CLI; here it is
 * archived, never deleted. On the built bundle a slice loads, with a clock that can be put forward.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { durableHost } from "../src/shared/plain-host.js";
import { call, openBench, type Respond, sleep } from "./helpers/roam-engine-bench.js";

let dir: string;
let bench: Awaited<ReturnType<typeof openBench>> | undefined;
/** How far the engine's clock is ahead. */
let ahead = 0;

const respond: Respond = async (text) => {
  if (text === "start") return call("Agent", { prompt: "say hello", description: "Says hello", subagent_type: "general-purpose", name: "audit" });
  if (text === "who") return call("ListAgents", {});
  if (text === "again") return call("SendMessage", { to: "audit", message: "say more" });
  return "noted";
};
const answer = async (question: string) => {
  await bench!.ask(bench!.root, question);
  return (await bench!.transcript(bench!.root)).findLast((line) => line.startsWith("toolResult"))!;
};
const audits = async () => Object.values<any>(await bench!.rows()).filter(({ name }) => name === "audit");

beforeEach(async () => {
  ahead = 0;
  dir = mkdtempSync(join(tmpdir(), "durable-away-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(dir, "project"), { recursive: true });
  writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ evictAfterMinutes: 5 }));
  bench = await openBench(dir, respond, {
    durable: () => bench?.harness,
    rules: { host: durableHost({ agentDir, builtinToolNames: ["read", "bash", "codemode"] }), cwd: join(dir, "project"), now: () => Date.now() + ahead },
  } as never);
  await answer("start");
  for (let i = 0; i < 200 && !(await bench.quiet()); i++) await sleep(20);
});
afterEach(async () => {
  await bench?.close();
  bench = undefined;
  rmSync(dir, { recursive: true, force: true });
});

it("keeps it in the list until then, and wakes it by a message", async () => {
  ahead = 4 * 60_000;
  expect(await answer("who")).toContain("Name: audit");
  expect(await answer("again")).not.toContain("exists in this host");
});

it("takes it out of the list after that, archived, and a message doesn't reach it", async () => {
  ahead = 6 * 60_000;
  expect(await answer("who")).not.toContain("Name: audit");
  expect(await audits()).toMatchObject([{ archived: true }]);
  expect(await answer("again")).toContain("exists in this host");
});

it("gives its name to the next one", async () => {
  expect(await answer("start")).toContain("already used");
  ahead = 6 * 60_000;
  expect(await answer("start")).not.toContain("already used");
  expect((await audits()).map(({ archived }) => archived === true).sort()).toEqual([false, true]);
});
