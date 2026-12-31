/**
 * pi-settings.ts — the person's settings.json with a project's own over it, merged by pi's own SettingsManager, so that
 * a project's file means the same here as in the CLI.
 */
import { SettingsManager } from "pi-cli-tools";
import { type ModelSettings, modelSettingsOf, projectModels } from "../shared/index.js";

/** `settings` where `project` counts too: key by key, the project's list of models in place of the person's. */
export function withProjectSettings(settings: ModelSettings, project: ModelSettings | undefined): ModelSettings {
  if (project === undefined) return settings;
  const texts = { global: JSON.stringify(settings), project: JSON.stringify(projectModels(project).settings) };
  const merged = SettingsManager.fromStorage({ withLock: (scope, use) => void use(texts[scope]) }, { projectTrusted: true });
  return modelSettingsOf(merged.getSettings() as Readonly<Record<string, unknown>>);
}
