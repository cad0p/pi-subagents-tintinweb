/**
 * context.test.ts — text extraction for the conversation viewer and the result formatter.
 *
 * An `inherit_context` child now reaches its parent's conversation as a real fork of its session
 * (#267), so `buildParentContext` is gone; `extractText` still flattens a message's content blocks
 * for the viewer and the result formatter, and those callers must keep their exact extraction.
 */
import { describe, expect, it } from "vitest";
import { extractText } from "../src/context.js";

describe("extractText", () => {
  it("joins multiple text blocks with newlines", () => {
    expect(extractText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
  });

  it("filters out non-text blocks (tool_use, etc.)", () => {
    expect(
      extractText([
        { type: "text", text: "keep" },
        { type: "tool_use", name: "x", input: {} },
        { type: "text", text: "also keep" },
      ]),
    ).toBe("keep\nalso keep");
  });

  it("treats a text block with missing text field as empty", () => {
    expect(extractText([{ type: "text" }, { type: "text", text: "x" }])).toBe("\nx");
  });

  it("returns empty string for an empty content array", () => {
    expect(extractText([])).toBe("");
  });
});
