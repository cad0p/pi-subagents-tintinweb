/** One way to write to another chat: what an agent with SendMessage and ListAgents sees of Pi Roam's own message tools. */
import { describe, expect, it } from "vitest";
import { answersWithOurs, HOST_ANSWER, HOST_LIST, HOST_READ, HOST_SEND, hintOnHostTool, scriptsWriteOurWay, sendersWithOurs, withOneWayToWrite } from "../src/durable/host-messages.js";

const tool = (name: string, description = "") => ({ name, description });
const HOST = [tool(HOST_SEND), tool(HOST_ANSWER, "Its id comes from " + HOST_LIST + "."), tool("pi__agent_to_agent__messages__stop"), tool(HOST_LIST)];
const agent = (...own: string[]) => ({
  callable: [...own.map((name) => tool(name)), ...HOST],
  extensions: [{ namespace: { name: "pi__agent_to_agent__messages", description: "message", instructions: "from " + HOST_LIST } }, {}],
});
const names = (view: { callable: readonly { name: string }[] }) => view.callable.map(({ name }) => name);

describe("Pi Roam's own message tools", () => {
  it("leaves out send, list and stop for an agent that has ours", () => {
    const view = withOneWayToWrite(agent("SendMessage", "ListAgents"));
    expect(names(view)).toEqual(["SendMessage", "ListAgents", HOST_ANSWER]);
    expect(JSON.stringify(view)).not.toContain(HOST_SEND);
    expect(JSON.stringify(view)).not.toContain(HOST_LIST);
  });

  it("leaves out answer where Pi Roam's read takes a chat, and only there", async () => {
    const view = (properties: object) => {
      const { callable, extensions } = agent("SendMessage", "ListAgents");
      return { callable: [...callable, { ...tool(HOST_READ), parameters: { type: "object", properties } }], extensions };
    };
    expect(names(withOneWayToWrite(view({ mode: {} })))).toContain(HOST_ANSWER);
    const reads = withOneWayToWrite(view({ mode: {}, chat: {} }));
    expect(names(reads)).toEqual(["SendMessage", "ListAgents", HOST_READ]);
    expect(reads.extensions[0].namespace?.instructions).toContain(HOST_READ);
    const refused = { diagnostics: [{ code: "tool_unavailable", message: "no" }] };
    expect(JSON.stringify(await hintOnHostTool({ name: HOST_ANSWER }, refused, { agent: async () => view({ chat: {} }) }, {}))).toContain("Use " + HOST_READ);
  });

  it("leaves out only stop for an agent that has not both of ours", () => {
    for (const own of [["SendMessage"], ["ListAgents"], []])
      expect(names(withOneWayToWrite(agent(...own)))).toEqual([...own, HOST_SEND, HOST_ANSWER, HOST_LIST]);
  });

  it("has the section on mail name SendMessage for the reply", async () => {
    const section = answersWithOurs.wrap({ render: async () => "reply with " + HOST_SEND + " to that session." });
    expect(await section.render({ agent: agent("SendMessage", "ListAgents") }, {})).toBe('reply with SendMessage to "session:<that session>".');
    expect(await section.render({ agent: agent() }, {})).toContain(HOST_SEND);
  });

  it("has the section on who wrote name SendMessage for an agent of the chat", async () => {
    const section = sendersWithOurs.wrap({ render: async () => "reply with pi__subagents__tools__send." });
    expect(await section.render({ agent: agent("SendMessage", "ListAgents") }, {})).toBe("reply with SendMessage.");
    expect(await section.render({ agent: agent() }, {})).toBe("reply with pi__subagents__tools__send.");
    const none = sendersWithOurs.wrap({ render: async () => undefined });
    expect(await none.render({ agent: agent("SendMessage") }, {})).toBeUndefined();
  });

  it("shows a script the agent without them, and tells one that names them what to use", async () => {
    let seen: string[] = [];
    const wrapped = scriptsWriteOurWay.wrap({
      execute: async (_args: unknown, api: any, context: unknown) => {
        seen = names(await api.agent(context));
        return { isError: true, output: [{ type: "text", text: "tools." + HOST_SEND + " does not exist." }] };
      },
    });
    const result = await wrapped.execute({}, { agent: async () => agent("SendMessage", "ListAgents") }, {});
    expect(seen).not.toContain(HOST_SEND);
    expect(result.output.at(-1).text).toContain("Use SendMessage(");
  });

  it("gives a direct call the same hint, and leaves any other result alone", async () => {
    const api = { agent: async () => agent("SendMessage", "ListAgents") };
    const refused = { diagnostics: [{ code: "tool_unavailable", message: "no" }] };
    expect(JSON.stringify(await hintOnHostTool({ name: HOST_SEND }, refused, api, {}))).toContain("Use SendMessage(");
    expect(await hintOnHostTool({ name: HOST_ANSWER }, refused, api, {})).toBeUndefined();
    expect(await hintOnHostTool({ name: HOST_SEND }, { diagnostics: [] }, api, {})).toBeUndefined();
    expect(await hintOnHostTool({ name: HOST_SEND, parent: "x" }, refused, api, {})).toBeUndefined();
  });
});
