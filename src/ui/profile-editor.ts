/**
 * profile-editor.ts — pi's prompt editor with the active agent profile on its top rule (#265).
 *
 * `Editor.render` pushes `renderTopBorder(width, scrollOffset)` as line 0, and pi's `CustomEditor`
 * already composes the embedded working status and the scroll indicator there. The override
 * post-processes that one string: everything before its trailing `─` run is kept byte-for-byte,
 * and the run is replaced with a shorter run, the label, and a two-cell cap.
 */

import { CustomEditor, type CustomEditorOptions, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** The trailing SGR sequences after the last visible cell: the close of the last color span. */
const TRAILING_SGR = /(?:\x1b\[[0-9;]*m)*$/;
/** The two border cells kept after the label, so it never touches the right edge. */
const CAP = 2;

/**
 * `border` with `label` drawn right-aligned in its trailing `─` run. Returned unchanged when the
 * border has no trailing run (a tiny-width spinner border) or the label would not fit with at
 * least one dash before it: at tiny widths the label drops out rather than corrupt the rule.
 */
export function labelTopBorder(
  border: string,
  width: number,
  label: string,
  borderColor: (text: string) => string,
  labelColor: (text: string) => string,
): string {
  if (!label) return border;
  const suffix = border.match(TRAILING_SGR)?.[0] ?? "";
  const body = border.slice(0, border.length - suffix.length);
  const run = body.match(/─+$/)?.[0];
  if (!run) return border;
  const prefix = body.slice(0, body.length - run.length);
  const prefixWidth = visibleWidth(prefix);
  // One leading space, one trailing space, the cap, and at least one dash before the label.
  const maxLabelWidth = width - prefixWidth - 2 - CAP - 1;
  if (maxLabelWidth <= 0) return border;
  const shown = truncateToWidth(label, maxLabelWidth, "");
  const gap = width - prefixWidth - visibleWidth(shown) - 2 - CAP;
  if (gap < 1) return border;
  return prefix + suffix + borderColor("─".repeat(gap)) + labelColor(` ${shown} `) + borderColor("─".repeat(CAP));
}

/** pi's `CustomEditor` with the profile label on its top rule. `profile` is read on every render. */
export class ProfileEditor extends CustomEditor {
  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    private readonly profile: () => string,
    private readonly labelColor: (text: string) => string,
    options?: CustomEditorOptions,
  ) {
    super(tui, theme, keybindings, options);
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    return labelTopBorder(super.renderTopBorder(width, hiddenLineCount), width, this.profile(), this.borderColor, this.labelColor);
  }
}
