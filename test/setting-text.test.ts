import { describe, expect, it } from "vitest";
import type { Host } from "../src/shared/host.js";
import { type SubagentsSettings, settingText } from "../src/shared/settings.js";

const host = { warn: () => {} } as unknown as Host;

describe("settingText", () => {
  it("changes the named setting and leaves the rest as it is", () => {
    const text = '{\n  "maxConcurrent": 4,\n  "somebodys": "own",\n  "showCost": true\n}\n';
    expect(settingText(host, text, { maxConcurrent: 8 })).toBe(text.replace("4", "8"));
    expect(settingText(host, text, { showCost: undefined })).toBe('{\n  "maxConcurrent": 4,\n  "somebodys": "own"\n}\n');
  });

  it("makes the file, and keeps its indentation and its end", () => {
    expect(settingText(host, null, { showCost: false })).toBe('{\n  "showCost": false\n}\n');
    expect(settingText(host, '{\n\t"graceTurns": 5\n}', { graceTurns: 6 })).toBe('{\n\t"graceTurns": 6\n}');
  });

  it("writes a value as the loader takes it", () => {
    expect(JSON.parse(settingText(host, null, { fallbackSubagent: " Explore " }))).toEqual({ fallbackSubagent: "Explore" });
  });

  it.each([{ maxConcurrent: 0 }, { maxSubagentDepth: 17 }, { graceTurns: 1.5 }, { graceTurns: Number.NaN }, { showCost: "yes" }, { fallbackSubagent: " " }])("refuses %j, which the loader would drop", (patch) => {
    expect(() => settingText(host, null, patch as SubagentsSettings)).toThrow("can't be used");
  });

  it.each(["{", "[]", "null"])("never replaces a file that says %s", (text) => {
    expect(() => settingText(host, text, { showCost: true })).toThrow("isn't changed");
  });
});
