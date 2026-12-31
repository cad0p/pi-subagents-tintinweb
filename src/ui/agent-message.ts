/**
 * agent-message.ts — how an agent message is drawn in a transcript.
 *
 * pi's default renderer hands a custom message's whole content to markdown. An agent message's content is its
 * `<cross-session-message>` frame, and a line that opens with a tag starts a CommonMark HTML block that runs to
 * the first blank line, which pi-tui draws as plain text: the opening tag and the body's first paragraph showed
 * raw, and the closing tag trailed the last paragraph (#354). This renderer draws the same box as pi's default,
 * under a label naming the sender, by name and short id for a named agent (#356), with only the body through
 * markdown. Display only: the model and the session file keep the frame as written.
 */

import { getMarkdownTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { readCrossSessionFrame } from "../message-frame.js";
import { stripControlChars } from "../shared/text-safety.js";
import { capturedInteractiveMode } from "./native-view.js";

/** Draws a framed agent message; content that is not a frame gets pi's default rendering. */
export const renderAgentMessage: MessageRenderer = (message, options, theme) => {
  const content = typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).filter(Boolean).join("\n");
  const frame = readCrossSessionFrame(content);
  if (!frame) return undefined;
  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(new Text(theme.fg("customMessageLabel", theme.bold(`[Message from ${frame.sender}]`)), 0, 0));
  // An agent that had finished isn't woken: its main session has the message, and this says for whom it was.
  if (frame.forAgent !== undefined) box.addChild(new Text(theme.fg("customMessageLabel", `[To ${frame.forAgent}]`), 0, 0));
  box.addChild(new Spacer(1));
  // pi's settings-aware theme (`markdown.codeBlockIndent`), as its default box uses; the plain theme without the capture.
  const markdownTheme = capturedInteractiveMode()?.getMarkdownThemeWithSettings() ?? getMarkdownTheme();
  box.addChild(new Markdown(stripControlChars(frame.body), 0, 0, markdownTheme, {
    color: (text) => theme.fg("customMessageText", text),
  }));
  return box;
};
