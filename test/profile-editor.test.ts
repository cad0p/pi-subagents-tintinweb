import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { profileSummary } from "../src/profile.js";
import { labelTopBorder, ProfileEditor } from "../src/ui/profile-editor.js";

const B = (text: string) => `\x1b[90m${text}\x1b[39m`;
const L = (text: string) => `\x1b[2m${text}\x1b[22m`;
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("labelTopBorder", () => {
  it("draws the label right-aligned with a two-cell cap on a plain rule", () => {
    const out = labelTopBorder(B("─".repeat(40)), 40, "Explore", B, L);
    expect(out).toBe(`\x1b[90m\x1b[39m${B("─".repeat(29))}${L(" Explore ")}${B("──")}`);
    expect(strip(out)).toHaveLength(40);
  });

  it("sanitizes a type name carrying ESC/CSI and a newline into one plain line", () => {
    const hostile = "evil\x1b[31m\x1b]0;title\x07\nname";
    const out = labelTopBorder(B("─".repeat(60)), 60, hostile, B, L);
    // Only the border's and label's own SGR spans remain; the name adds no escape and no newline.
    const label = out.slice(out.indexOf("\x1b[2m") + 4, out.indexOf("\x1b[22m"));
    expect(label).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(out).not.toContain("\n");
    expect(visibleWidth(strip(out))).toBe(60);
    expect(profileSummary(hostile, { model: undefined, thinking: "off", scope: [] })).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it("keeps the spinner prefix byte-for-byte", () => {
    const status = "\x1b[36m⠋ Working…\x1b[39m";
    const border = `${B("── ")}${status}${B(` ${"─".repeat(20)}`)}`;
    const width = 3 + visibleWidth(status) + 1 + 20;
    const out = labelTopBorder(border, width, "plan", B, L);
    expect(out.startsWith(`${B("── ")}${status}\x1b[90m \x1b[39m`)).toBe(true);
    expect(out.endsWith(`${L(" plan ")}${B("──")}`)).toBe(true);
    expect(visibleWidth(strip(out))).toBe(width);
  });

  it("keeps a centered scroll indicator and labels the run after it", () => {
    const border = B(`───── ↑ 3 more ${"─".repeat(25)}`);
    const out = labelTopBorder(border, 40, "default", B, L);
    expect(strip(out)).toBe(`───── ↑ 3 more ${"─".repeat(14)} default ──`);
  });

  it("truncates a long label silently and drops it at tiny widths", () => {
    const out = labelTopBorder(B("─".repeat(12)), 12, "general-purpose", B, L);
    expect(strip(out)).toBe("─ general ──");
    expect(labelTopBorder(B("─".repeat(5)), 5, "default", B, L)).toBe(B("─".repeat(5)));
    expect(labelTopBorder(B("─".repeat(5)), 5, "", B, L)).toBe(B("─".repeat(5)));
  });

  it("returns the border unchanged when it has no trailing rule", () => {
    expect(labelTopBorder("⠋ Working", 9, "default", B, L)).toBe("⠋ Working");
  });
});

describe("ProfileEditor", () => {
  const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
  const tui = { requestRender: () => {}, terminal: { rows: 40, columns: 80 } } as unknown as TUI;
  const keybindings = { matches: () => false } as unknown as KeybindingsManager;

  it("is a CustomEditor whose first line carries the live profile name", () => {
    let name = "default";
    const editor = new ProfileEditor(tui, theme, keybindings, () => name, (text) => text);
    expect(editor).toBeInstanceOf(CustomEditor);
    expect(editor.render(40)[0]).toBe(`${"─".repeat(29)} default ──`);
    name = "(custom)";
    expect(editor.render(40)[0]).toBe(`${"─".repeat(28)} (custom) ──`);
  });
});
