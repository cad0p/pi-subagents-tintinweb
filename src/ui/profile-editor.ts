/**
 * profile-editor.ts — pi's prompt editor with the active agent profile on its top rule (#265).
 *
 * `Editor.render` pushes `renderTopBorder(width, scrollOffset)` as line 0, and pi's `CustomEditor`
 * already composes the embedded working status and the scroll indicator there. The override
 * post-processes that one string: everything before its trailing `─` run is kept byte-for-byte,
 * and the run is replaced with a shorter run, the label, and a two-cell cap.
 */

import { CustomEditor, type CustomEditorOptions, getSettingsListTheme, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, SettingsList, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_PROFILE, DEFAULT_PROFILE_LABEL } from "../profile.js";
import { toSingleLine } from "../shared/text-safety.js";
import type { AgentConfig } from "../types.js";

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
  // A type name is a file name: it may carry ESC/CSI or a newline, which would break the rule.
  const safe = toSingleLine(label);
  if (!safe) return border;
  const suffix = border.match(TRAILING_SGR)?.[0] ?? "";
  const body = border.slice(0, border.length - suffix.length);
  const run = body.match(/─+$/)?.[0];
  if (!run) return border;
  const prefix = body.slice(0, body.length - run.length);
  const prefixWidth = visibleWidth(prefix);
  // One leading space, one trailing space, the cap, and at least one dash before the label.
  const maxLabelWidth = width - prefixWidth - 2 - CAP - 1;
  if (maxLabelWidth <= 0) return border;
  const shown = truncateToWidth(safe, maxLabelWidth, "");
  const gap = width - prefixWidth - visibleWidth(shown) - 2 - CAP;
  if (gap < 1) return border;
  return prefix + suffix + borderColor("─".repeat(gap)) + labelColor(` ${shown} `) + borderColor("─".repeat(CAP));
}

/**
 * The `/agent` picker: one row per profile, the model it pins on the right, its description under
 * the highlighted row. `defaultModel` adds the main session's `default (settings.json)` row first;
 * a child has none. Enter picks, Esc cancels; the current profile starts highlighted.
 */
export function profilePicker(
  types: readonly string[],
  config: (type: string) => AgentConfig | undefined,
  current: string,
  onPick: (type: string) => void,
  onCancel: () => void,
  defaultModel?: string,
): SettingsList {
  const items = types.map((type) => {
    const cfg = config(type);
    const model = toSingleLine(cfg?.model ?? "(unchanged)");
    return { id: type, label: toSingleLine(type), currentValue: model, values: [model], description: toSingleLine(cfg?.description ?? type) };
  });
  if (defaultModel !== undefined) {
    const model = toSingleLine(defaultModel);
    items.unshift({ id: DEFAULT_PROFILE, label: DEFAULT_PROFILE_LABEL, currentValue: model, values: [model], description: "pi's settings now: defaultProvider/defaultModel, its thinking level by pi's model-switch rule, enabledModels as the scope" });
  }
  // A single-value row: Enter "activates" it (onChange with the id) without offering anything to cycle.
  const list = new SettingsList(items, Math.min(items.length, 12), getSettingsListTheme(), (id) => onPick(id), onCancel);
  list.selectItem(current);
  return list;
}

/**
 * Marks an editor factory as this extension's. A property, never identity: `/reload` re-activates the
 * extension and builds a new factory, and the previous activation's must still count as ours.
 * `Symbol.for`, so a re-imported module after the reload reads the same key.
 */
const PROFILE_EDITOR_FACTORY = Symbol.for("pi-subagents:profile-editor-factory");

/** `factory`, marked as this extension's (see `isProfileEditorFactory`). */
export function markProfileEditorFactory<F extends object>(factory: F): F {
  Object.defineProperty(factory, PROFILE_EDITOR_FACTORY, { value: true });
  return factory;
}

/** Whether pi's current editor factory is one this extension installed, in this activation or an earlier one. */
export function isProfileEditorFactory(factory: unknown): boolean {
  return typeof factory === "function" && (factory as unknown as Record<symbol, unknown>)[PROFILE_EDITOR_FACTORY] === true;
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
