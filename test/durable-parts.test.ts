/** Which of Pi Roam's own tools for other chats an agent has: those that a tool of ours it has calls, and no more. */
import type { RegistrySnapshot } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { HOST_ANSWER, HOST_LIST, HOST_SEND } from "../src/durable/host-messages.js";
import { ownInstructions } from "../src/durable/own-instructions.js";
import { type HelperParts, partsOf } from "../src/durable/parts.js";
import type { AgentConfig, Host } from "../src/shared/index.js";

const tool = (name: string) => ({ name });
const installed = {
  installed: () => [
    { name: "pc.subagents", tools: [tool("SendMessage"), tool("ListAgents")] },
    { name: "pi.agent-to-agent", tools: [tool(HOST_SEND), tool(HOST_LIST), tool(HOST_ANSWER)] },
  ],
} as unknown as RegistrySnapshot;
// What Pi Roam gives an agent the chat started: its answer is the chat's alone.
const offered = new Set(["SendMessage", "ListAgents", HOST_SEND, HOST_LIST]);
const has = (file: Partial<HelperParts>) =>
  partsOf({ extensions: true, tools: null, spawns: false, ...file } as HelperParts, installed, offered).tools.map(({ name }) => name).sort();

describe("Pi Roam's tools for other chats", () => {
  it("are there for an agent that has SendMessage, also when its file names other tools or no extensions", () => {
    const all = ["ListAgents", "SendMessage", HOST_LIST, HOST_SEND].sort();
    expect(has({})).toEqual(all);
    expect(has({ tools: ["read"] })).toEqual(all);
    expect(has({ extensions: false })).toEqual(all);
  });

  it("leave an agent that may not send without the host's send", () => {
    expect(has({ disallowedTools: ["SendMessage"] })).toEqual(["ListAgents", HOST_LIST].sort());
    expect(has({ disallowedTools: ["SendMessage", "ListAgents"] })).toEqual([]);
  });

  it("are gone for one of them when the file takes that one away", () => {
    expect(has({ disallowedTools: [HOST_SEND] })).not.toContain(HOST_SEND);
  });
});

describe("the question about a project's agent file", () => {
  const file: AgentConfig = {
    name: "reviewer", description: "x", extensions: true, skills: true, systemPrompt: "", promptMode: "append",
    source: "project", sourcePath: "/p/.pi/agents/reviewer.md",
  };
  const host = { files: { read: () => "text" } } as unknown as Host;

  it("comes for one that only brings an agent where the host doesn't hold a folder's files back, and nowhere else", () => {
    expect(ownInstructions("reviewer", file, host)).toBeUndefined();
    expect(ownInstructions("reviewer", file, host, true)).toMatchObject({ file: file.sourcePath, why: [] });
    expect(ownInstructions("reviewer", { ...file, source: "global" }, host, true)).toBeUndefined();
    expect(ownInstructions("fork", { ...file, name: "fork" }, host, true)).toBeUndefined();
  });
});
