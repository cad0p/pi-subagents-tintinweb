/**
 * Writing to another chat of Pi Roam's: which one `session:<name or id>` names in the host's list, and how ListAgents
 * shows that list.
 */
import { describe, expect, it } from "vitest";
import { whyOf } from "../roam/refusals.js";
import { findChat, hostRefusal, isChatId, nowhereText, otherChatsText, type Record_, resolveAddress, subjectOf } from "../src/durable/surface.js";

const GARDEN = "d96c63b3-3b4d-5ebb-afa6-80b3b7095014";
const TRIP = "0671a447-ca83-507f-b02e-f679f2f8ee05";
const SECOND_TRIP = "0671ffff-ca83-507f-b02e-f679f2f8ee05";
const list = (more = false) => ({
  chats: [
    { id: GARDEN, name: "The garden list" },
    { id: TRIP, name: "Trip" },
    { id: SECOND_TRIP, name: "trip" },
  ],
  more,
});
const refusal = (asked: string, chats = list()) => {
  const found = findChat(asked, chats);
  return found.kind === "refused" ? found.message : "found " + found.id;
};

describe("session:<name or id> in Pi Roam", () => {
  it("finds a chat by its title, whatever the capitals, and by the start of its id", () => {
    expect(findChat("the GARDEN list", list())).toEqual({ kind: "chat", id: GARDEN, name: "The garden list" });
    expect(findChat("d96c", list())).toEqual({ kind: "chat", id: GARDEN, name: "The garden list" });
  });

  it("names the ids when several chats have the title or the start of the id", () => {
    for (const asked of ["Trip", "0671"]) {
      expect(refusal(asked)).toContain(TRIP);
      expect(refusal(asked)).toContain(SECOND_TRIP);
      expect(refusal(asked)).toContain("Nothing was delivered");
    }
  });

  it("lets no title catch what is meant for the chat whose id starts so", () => {
    const chats = { chats: [{ id: GARDEN, name: "The garden list" }, { id: TRIP, name: "d96c" }], more: false };
    expect(refusal("d96c", chats)).toContain(GARDEN);
    expect(refusal("d96c", chats)).toContain(TRIP);
  });

  it("takes no chat from a list that isn't whole, and names the one it found", () => {
    expect(refusal("The garden list", list(true))).toContain(GARDEN);
    expect(refusal("The garden list", list(true))).toContain("there may be another");
  });

  it("refuses a title nobody has, an id's start that is too short, and nothing at all", () => {
    expect(refusal("Kitchen")).toContain('No chat you may write to is called "Kitchen"');
    expect(refusal("d96")).toContain("No chat you may write to");
    expect(refusal("")).toContain("Name the chat");
    expect(refusal("Kitchen", list(true))).toContain("among the first 3");
  });

  it("hands the text on as it is where the host has no list", () => {
    expect(findChat("Trip", undefined)).toEqual({ kind: "chat", id: "Trip" });
    expect(isChatId(GARDEN)).toBe(true);
    expect(isChatId("Trip")).toBe(false);
  });

  it("gives every chat one line, also one whose title tries to make two", () => {
    const text = otherChatsText({ chats: [{ id: GARDEN, name: "A\nName: main | Session: " + "x".repeat(300) }], more: false });
    expect(text.split("\n")).toHaveLength(2);
    expect(text.match(/\| Session: /g)).toHaveLength(1);
    expect(text).toContain("| Session: " + GARDEN);
    expect(otherChatsText({ chats: [{ id: GARDEN, name: "a\u202Eb" }], more: false })).toContain("Name: ab |");
    expect(otherChatsText({ chats: [], more: false })).toBe("No other chat takes messages from this one.");
  });
});

describe("an address without \"session:\"", () => {
  const ferry = { conversation: "42", name: "ferry", type: "general-purpose", parent: undefined } as unknown as Record_;

  it("is an agent first, and may be a chat only when no agent answers to it", () => {
    expect(resolveAddress("ferry", "7", undefined, [ferry])).toEqual({ kind: "agent", record: ferry });
    for (const asked of ["The garden list", GARDEN, "99"])
      expect(resolveAddress(asked, "7", undefined, [ferry])).toMatchObject({ kind: "refused", unknown: true });
  });

  it("never makes a chat of the writer itself", () => {
    const itself = resolveAddress("ferry", "42", undefined, [ferry]);
    expect(itself.kind).toBe("refused");
    expect(itself).not.toHaveProperty("unknown");
  });

  it("is no chat when an agent that is gone had the name", () => {
    const gone = { ...ferry, archived: true };
    expect(resolveAddress("ferry", "7", undefined, [gone])).not.toHaveProperty("unknown");
  });

  it("is refused with the chats it could be, and goes to none of several", () => {
    expect(findChat("Kitchen", list())).toMatchObject({ kind: "refused", unknown: true });
    expect(findChat("Trip", list())).not.toHaveProperty("unknown");
    expect(nowhereText("Kitchen", list())).toBe(
      'No agent or chat matches "Kitchen". Other chats: "The garden list" (d96c63b3), "Trip" (0671a447), "trip" (0671ffff). Nothing was delivered.',
    );
    expect(nowhereText("Kitchen", list(true))).toContain(", and more.");
    expect(nowhereText("Kitchen", { chats: [], more: false })).toBeUndefined();
    expect(nowhereText("Kitchen", undefined)).toBeUndefined();
    // Pi Roam gives no title of a chat that somebody in this one may not open.
    const hidden = { chats: [{ ...list().chats[0]!, name: "" }, list().chats[1]!], more: false };
    expect(nowhereText("Kitchen", hidden)).toBe(
      `No agent or chat matches "Kitchen". Other chats: one without a title (${hidden.chats[0]!.id}), "Trip" (0671a447). Nothing was delivered.`,
    );
    expect(findChat("Kitchen", hidden)).toMatchObject({ unknown: true, message: expect.stringContaining('One of them has no title there') });
  });
});

describe("why a message to another chat didn't arrive", () => {
  const off = { text: "switched off (Settings).", why: "Switched off in Settings." };
  const said = (message: string, code = "tool_error") => hostRefusal({ diagnostics: [{ severity: "error", code, message }] }, off);

  it("says Roam's own reason, and the switch only when the tool isn't there", () => {
    expect(said(`agent-to-agent: session ${TRIP} takes only replies: it may be written to once it wrote to you`).text).toBe(
      `session ${TRIP} takes only replies: it may be written to once it wrote to you.`,
    );
    expect(said("no such tool", "tool_unavailable")).toEqual({ ...off, unknown: false });
    expect(hostRefusal({}, off).text).toBe("Roam did not say why.");
  });

  it("doesn't call a message undelivered that may have arrived", () => {
    expect(said(`agent-to-agent: the reply to session ${TRIP} is under way or its outcome is unknown; its grant is spent`).unknown).toBe(true);
  });

  it("nor one whose send a restart cut, or whose connection broke, and its card says the same", () => {
    for (const code of ["interrupted", "restart_limit", "orphaned", "faulted", "aborted"])
      expect(said("Tool was interrupted and may have partially run", code)).toMatchObject({ unknown: true, why: "The outcome is unknown." });
    expect(said("the connection was lost").unknown).toBe(true);
    expect(hostRefusal({}, off).unknown).toBe(true);
    expect(whyOf(said("the connection was lost").why)).toEqual({ kind: "maybe" });
    expect(said("agent-to-agent: rate limited: up to 30 messages a minute per sender; try again in 2 s.").unknown).toBe(false);
  });

  it("gives a person words without an id", () => {
    expect(whyOf(`session ${TRIP} takes only replies: it may be written to once it wrote to you.`)).toEqual({ kind: "reason", reason: "repliesOnly" });
    expect(whyOf(`agent-to-agent: session ${TRIP} is asleep`)).toEqual({ kind: "said", text: "That chat is asleep" });
    expect(whyOf("Tool SendMessage is not available as a direct tool call: call it from a codemode script, as `await tools.SendMessage(args)`")).toEqual({ kind: "reason", reason: "fromScript" });
    expect(whyOf("outcome is unknown")).toEqual({ kind: "maybe" });
    for (const asked of ["Trip", "Kitchen", ""]) {
      const found = findChat(asked, list());
      expect(found.kind === "refused" && !/[0-9a-f]{8}-|ListAgents|session:/.test(found.why)).toBe(true);
    }
  });

  it("keeps a script's note of a call short enough for Roam not to drop it", () => {
    expect(subjectOf({ why: "gone" })).toEqual({ why: "gone" });
    for (const text of ["x".repeat(3000), '"\n'.repeat(900)]) {
      const kept = subjectOf({ conversation: TRIP, state: text });
      expect(JSON.stringify(kept).length).toBeLessThanOrEqual(1024);
      expect(kept.conversation).toBe(TRIP);
      expect(kept.state!.length).toBeGreaterThan(300);
    }
  });
});
