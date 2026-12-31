import { beforeEach, describe, expect, it, vi } from "vitest";
import { keepName, lastName } from "../roam/last-name.ts";

describe("the name last seen at a message box", () => {
  let kept: Map<string, string>;
  beforeEach(() => {
    kept = new Map();
    vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
    return () => vi.unstubAllGlobals();
  });

  it("keeps a chat's name, and that a person had none", () => {
    keepName("a", "reviewer");
    keepName("b", null);
    expect([lastName("a"), lastName("b"), lastName("c")]).toEqual(["reviewer", null, undefined]);
  });

  it("forgets it once the chat is back on default", () => {
    keepName("a", "reviewer");
    keepName("a", "default");
    expect(lastName("a")).toBeUndefined();
    expect([...kept.values()]).toEqual(["[]"]);
  });

  it("keeps the last two hundred", () => {
    for (let at = 0; at < 205; at++) keepName(String(at), "reviewer");
    expect([lastName("4"), lastName("5"), lastName("204")]).toEqual([undefined, "reviewer", "reviewer"]);
  });

  it("goes on where the browser keeps nothing, or something else stands there", () => {
    kept.set("pc.subagents.last-names", '{"a":1}');
    expect(lastName("a")).toBeUndefined();
    kept.set("pc.subagents.last-names", "no list");
    expect(lastName("a")).toBeUndefined();
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("off"); } });
    keepName("a", "reviewer");
    expect(lastName("a")).toBeUndefined();
  });
});
