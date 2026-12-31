/** Patterns with a "*", as a list of models and `disallowed_tools` have them, and what of a project's settings counts. */
import { describe, expect, it } from "vitest";
import { projectModels } from "../src/shared/model-choice.js";
import { matchesStars } from "../src/shared/star-match.js";

describe("matchesStars", () => {
  it.each([
    ["claude", "claude", true],
    ["claude", "claude-5", false],
    ["claude*", "claude-5", true],
    ["*opus*", "claude-opus-5", true],
    ["a*b*b", "ab", false],
    ["a*b*b", "abb", true],
    ["*a*ab", "aab", true],
    ["*a*ab", "ab", false],
    ["a.c", "abc", false],
    ["*", "", true],
    ["**", "x", true],
  ])("%s on %s", (pattern, name, fits) => expect(matchesStars(pattern, name)).toBe(fits));

  it("takes no longer with more stars", () => {
    const from = performance.now();
    expect(matchesStars("*a".repeat(99) + "*b", "a".repeat(200))).toBe(false);
    expect(matchesStars("*a".repeat(99) + "*b*", "a".repeat(200))).toBe(false);
    expect(performance.now() - from).toBeLessThan(200);
  });
});

describe("projectModels", () => {
  const plain = { defaultProvider: "anthropic", defaultModel: "claude-opus-5-6", enabledModels: ["anthropic/*"], defaultThinkingLevel: "high" };

  it("takes ordinary settings as they are", () => expect(projectModels(plain)).toEqual({ settings: plain }));

  it("leaves out a list or a default beyond any real one, and says so", () => {
    const long = projectModels({ ...plain, enabledModels: ["*a".repeat(101)] });
    expect(long.settings).toEqual({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-6", defaultThinkingLevel: "high" });
    expect(long.note).toContain("list of models isn't used");
    expect(projectModels({ ...plain, enabledModels: Array(201).fill("a/b") }).note).toContain("more than 200 entries");
    for (const slow of [`*${"{a,b}".repeat(12)}`, "*/!(!(a*)*)", "[[[[[*"]) expect(projectModels({ ...plain, enabledModels: ["a/b", slow] }).note).toContain("take minutes");
    expect(projectModels({ ...plain, enabledModels: ["a/b".concat(":".repeat(9))] }).note).toContain('more than 8 ":"');
    for (const fine of ["a/b:free:high", "GPT-5.6 (high)", "a/b[1m]", "*/*[45]-[0-9]*", "**/a?"]) expect(projectModels({ ...plain, enabledModels: [fine] }).note).toBeUndefined();
    const named = projectModels({ ...plain, defaultModel: "a".repeat(201) });
    expect(named.settings).toEqual({ enabledModels: ["anthropic/*"], defaultThinkingLevel: "high" });
    expect(named.note).toContain("default model isn't used");
  });
});
