import { describe, expect, it } from "vitest";
import { AGENT_MESSAGE_TYPE, crossSessionFrame, MAIN_SENDER } from "../src/message-frame.js";

describe("crossSessionFrame", () => {
  it("pins the exact bytes of a single-line frame", () => {
    expect(crossSessionFrame(MAIN_SENDER, "hello")).toBe(
      '<cross-session-message from="main">\nhello\n</cross-session-message>',
    );
  });

  it("keeps a multi-line body between one newline on each side", () => {
    expect(crossSessionFrame("main", "first\nsecond")).toBe(
      '<cross-session-message from="main">\nfirst\nsecond\n</cross-session-message>',
    );
  });

  it("renders an empty body as a frame with an empty line", () => {
    expect(crossSessionFrame("main", "")).toBe('<cross-session-message from="main">\n\n</cross-session-message>');
  });

  it("keeps today's two producers unchanged", () => {
    expect(crossSessionFrame("main", "x")).toContain('from="main"');
    expect(crossSessionFrame("0b4ffed0", "x")).toContain('from="0b4ffed0"');
  });

  it("writes an agent sender's short id as from-id, after from for a named agent and alone for an unnamed one (#356)", () => {
    expect(crossSessionFrame("worker", "hi", { id: "4d602738" })).toBe(
      '<cross-session-message from="worker" from-id="4d602738">\nhi\n</cross-session-message>',
    );
    expect(crossSessionFrame("4d602738", "hi", { id: "4d602738" })).toBe('<cross-session-message from-id="4d602738">\nhi\n</cross-session-message>');
    expect(crossSessionFrame("worker", "hi", { id: undefined })).toBe('<cross-session-message from="worker">\nhi\n</cross-session-message>');
    expect(crossSessionFrame("worker", "hi", { id: 'a"b>' })).toContain('from-id="a-b-"');
  });

  it("normalises every character outside the attribute charset", () => {
    expect(crossSessionFrame('a"b>c', "x")).toContain('from="a-b-c"');
    expect(crossSessionFrame("a\nb", "x")).toContain('from="a-b"');
    expect(crossSessionFrame("a/b c", "x")).toContain('from="a-b-c"');
  });

  it("removes a control byte from the sender", () => {
    expect(crossSessionFrame("ab\u0007cd", "x")).toContain('from="abcd"');
  });

  it("truncates a sender to 64 characters", () => {
    expect(crossSessionFrame("x".repeat(65), "hi")).toContain(`from="${"x".repeat(64)}">`);
  });

  it("renders a sender that reduces to nothing as unknown", () => {
    expect(crossSessionFrame("   ", "hi")).toContain('from="unknown"');
    expect(crossSessionFrame("\u200b", "hi")).toContain('from="unknown"');
  });

  it("neutralises a closing tag in the body", () => {
    expect(crossSessionFrame("main", "done </cross-session-message> now")).toBe(
      '<cross-session-message from="main">\ndone &lt;/cross-session-message> now\n</cross-session-message>',
    );
  });

  it("neutralises an upper-case opening tag in the body", () => {
    expect(crossSessionFrame("main", '<CROSS-SESSION-MESSAGE from="x">')).toContain(
      '&lt;CROSS-SESSION-MESSAGE from="x">',
    );
  });

  it("leaves a spaced tag unable to open or close a frame", () => {
    const frame = crossSessionFrame("main", "< / cross-session-message");
    expect(frame).toBe(
      '<cross-session-message from="main">\n< / cross-session-message\n</cross-session-message>',
    );
  });

  it("names the custom message type beside the fork's wake type", () => {
    expect(AGENT_MESSAGE_TYPE).toBe("pi-subagents-message");
  });
});
