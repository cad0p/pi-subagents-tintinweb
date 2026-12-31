import { describe, expect, it } from "vitest";
import type { Host } from "../src/shared/host.js";
import { DEFAULT_SETTINGS, SETTING_KEYS, settingsFiles, settingText } from "../src/shared/settings.js";

const host = (files: Record<string, string> = {}): Host => ({ warn: () => {}, agentDir: () => "/home/.pi/agent", files: { read: (path: string) => files[path] ?? null } }) as unknown as Host;

describe("settingText", () => {
  it("changes one value and leaves the rest as it is", () => {
    const text = '{\n  "maxConcurrent": 4,\n  "somebodys": "own",\n  "showCost": true\n}\n';
    expect(settingText(host(), text, "maxConcurrent", "8")).toBe(text.replace("4", "8"));
    expect(settingText(host(), text, "showCost", undefined)).toBe('{\n  "maxConcurrent": 4,\n  "somebodys": "own"\n}\n');
  });

  it("makes the file, and keeps its indentation and its end", () => {
    expect(settingText(host(), null, "showCost", "false")).toBe('{\n  "showCost": false\n}\n');
    expect(settingText(host(), '{\n\t"graceTurns": 5\n}', "graceTurns", "6")).toBe('{\n\t"graceTurns": 6\n}');
  });

  it.each([
    ["maxConcurrent", "0"],
    ["maxSubagentDepth", "17"],
    ["graceTurns", "five"],
    ["graceTurns", ""],
    ["showCost", "yes"],
    ["fallbackSubagent", " "],
  ] as const)("refuses %s %j, which the loader would drop", (key, value) => {
    expect(() => settingText(host(), null, key, value)).toThrow("can't be used");
  });

  it.each(["{", "[]", "null"])("never replaces a file that says %s", (text) => {
    expect(() => settingText(host(), text, "showCost", "true")).toThrow("isn't changed");
  });
});

it("each file's own values, not merged", () => {
  const files = settingsFiles(host({ "/home/.pi/agent/subagents.json": '{"maxConcurrent": 8, "graceTurns": "x"}', "/shop/.pi/subagents.json": '{"maxConcurrent": 2}' }), "/shop");
  expect(files.global).toEqual({ path: "/home/.pi/agent/subagents.json", says: { maxConcurrent: 8 } });
  expect(files.project.says).toEqual({ maxConcurrent: 2 });
});

it("every row but the fallback has a default to show", () => {
  for (const key of SETTING_KEYS) if (key !== "fallbackSubagent") expect(DEFAULT_SETTINGS[key]).toBeDefined();
});
