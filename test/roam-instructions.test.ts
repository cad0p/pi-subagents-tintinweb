import { describe, expect, it } from "vitest";
import { asBefore, shownText } from "../roam/instructions-text.ts";

describe("the text of an AGENTS.md through a text field", () => {
  it("keeps each untouched line's own end, the mark in front, and a missing last end", () => {
    const was = "\uFEFFone\r\ntwo\nthree\r\nfour";
    expect(shownText(was)).toBe("one\ntwo\nthree\nfour");
    expect(asBefore(was, shownText(was))).toBe(was);
    expect(asBefore(was, "one\ntwo\nnew\nthree\nfour")).toBe("\uFEFFone\r\ntwo\nnew\r\nthree\r\nfour");
    expect(asBefore(was, "one\nthree\nfour")).toBe("\uFEFFone\r\nthree\r\nfour");
    expect(asBefore(was, "one\ntwo\nthree\nfour\n")).toBe("\uFEFFone\r\ntwo\nthree\r\nfour\r\n");
  });
  it("a first text has plain ends, and none is empty", () => {
    expect(asBefore("", "a\nb\n")).toBe("a\nb\n");
    expect(asBefore("\uFEFFa\r\n", "")).toBe("");
  });
});
