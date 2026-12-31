/**
 * Writing to another chat of Pi Roam's: which one `session:<name or id>` names in the host's list, and how ListAgents
 * shows that list.
 */
import { describe, expect, it } from "vitest";
import { findChat, isChatId, otherChatsText } from "../src/durable/surface.js";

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
