/**
 * agent-message-rendering.test.ts — an agent message is drawn like a completion notification (#354): pi's
 * custom-message box with the body through markdown, under a label naming the sender, and no frame tags. pi's
 * default renderer drew the frame's opening tag and the body's first paragraph as raw text, because the tag starts
 * a CommonMark HTML block. The content itself, which the model reads and the session file keeps, is not touched.
 */
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.js";
import { AGENT_MESSAGE_TYPE, crossSessionFrame, readCrossSessionFrame } from "../src/message-frame.js";
import { renderAgentMessage } from "../src/ui/agent-message.js";
import { makePi } from "./helpers/subagents-harness.js";

/** The interactive instance the extension captured, if any: its settings-aware markdown theme is the one pi's box uses. */
const captured = vi.hoisted(() => ({ mode: undefined as undefined | { getMarkdownThemeWithSettings(): unknown } }));
vi.mock("../src/ui/native-view.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/native-view.js")>()),
  capturedInteractiveMode: () => captured.mode,
}));

/** A theme that keeps the text and drops the styling, so lines compare as plain text. */
const theme = { fg: (_color: string, s: string) => s, bg: (_color: string, s: string) => s, bold: (s: string) => s } as never;

const BODY = "**Status**: 2 of 4 done\n- LEFT: two sleeps\n- NEXT: sleep 3\n\n```bash\nsleep 40\n```\n\nend";

function draw(content: unknown): string[] | undefined {
  const message = { role: "custom", customType: AGENT_MESSAGE_TYPE, content, display: true, timestamp: 0 } as never;
  const component = renderAgentMessage(message, { expanded: false, outputPad: 1 } as never, theme);
  return component?.render(60).map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trimEnd());
}

beforeAll(() => {
  initTheme();
});

afterEach(() => {
  captured.mode = undefined;
});

describe("readCrossSessionFrame", () => {
  it("reads back the sender and the body of an in-process frame", () => {
    expect(readCrossSessionFrame(crossSessionFrame("worker", BODY))).toEqual({ sender: "worker", body: BODY });
  });

  it("names a named agent by name and short id, and an unnamed one by its from-id", () => {
    expect(readCrossSessionFrame(crossSessionFrame("worker", BODY, { id: "4d602738" }))).toEqual({ sender: "worker · 4d602738", body: BODY });
    expect(readCrossSessionFrame(crossSessionFrame("4d602738", BODY, { id: "4d602738" }))).toEqual({ sender: "4d602738", body: BODY });
  });

  it("reads back a cross-process frame, whose extra attributes are not the sender", () => {
    const frame = crossSessionFrame("planner", "hi", { session: "01a25d65-aaf9-72b6", agent: "child" });
    expect(readCrossSessionFrame(frame)).toEqual({ sender: "planner", body: "hi" });
  });

  it("keeps an empty body and a body whose frame tag was escaped", () => {
    expect(readCrossSessionFrame(crossSessionFrame("main", ""))).toEqual({ sender: "main", body: "" });
    const escaped = crossSessionFrame("main", "a </cross-session-message> b");
    expect(readCrossSessionFrame(escaped)?.body).toBe("a &lt;/cross-session-message> b");
  });

  it("reads anything else as no frame", () => {
    expect(readCrossSessionFrame("plain text")).toBeUndefined();
    expect(readCrossSessionFrame('<cross-session-message from="a b">\nx\n</cross-session-message>')).toBeUndefined();
    expect(readCrossSessionFrame('<cross-session-message>\nx\n</cross-session-message>')).toBeUndefined();
    expect(readCrossSessionFrame('<cross-session-message from-session="s1">\nx\n</cross-session-message>')).toBeUndefined();
    expect(readCrossSessionFrame(`${crossSessionFrame("main", "x")}\ntrailing`)).toBeUndefined();
  });
});

describe("renderAgentMessage", () => {
  it("draws the body as markdown under a label naming the sender, without the frame tags", () => {
    const lines = draw(crossSessionFrame("worker", BODY))!;
    const text = lines.join("\n");
    expect(lines).toContain(" [Message from worker]");
    expect(lines).toContain(" Status: 2 of 4 done");
    expect(lines).toContain(" - LEFT: two sleeps");
    expect(lines).toContain("   sleep 40");
    expect(text).not.toContain("**");
    expect(text).not.toContain("cross-session-message");
  });

  it("names a named sender's short id next to its name in the label", () => {
    expect(draw(crossSessionFrame("worker", "hi", { id: "4d602738" }))).toContain(" [Message from worker · 4d602738]");
    expect(draw(crossSessionFrame("4d602738", "hi", { id: "4d602738" }))).toContain(" [Message from 4d602738]");
  });

  it("indents a code block by pi's markdown.codeBlockIndent setting when the interactive instance is captured", () => {
    captured.mode = { getMarkdownThemeWithSettings: () => ({ ...getMarkdownTheme(), codeBlockIndent: "      " }) };
    expect(draw(crossSessionFrame("worker", BODY))).toContain("       sleep 40");
  });

  it("reads the text parts of an array content", () => {
    const lines = draw([{ type: "text", text: crossSessionFrame("worker", "**done**") }])!;
    expect(lines).toContain(" done");
  });

  it("strips terminal control sequences from the drawn body", () => {
    const text = draw(crossSessionFrame("worker", "a\u001b]8;;http://x\u0007b"))!.join("\n");
    expect(text).toContain("ab");
    expect(text).not.toContain("\u001b]");
  });

  it("leaves content that is not a frame to pi's default rendering", () => {
    expect(draw("not a frame")).toBeUndefined();
  });

  it("is registered for the agent message type when the extension loads", () => {
    const { pi } = makePi();
    subagentsExtension(pi as never);
    const call = pi.registerMessageRenderer.mock.calls.find((c: unknown[]) => c[0] === AGENT_MESSAGE_TYPE);
    expect(call?.[1]).toBe(renderAgentMessage);
  });
});
