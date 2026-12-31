import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { whyOf } from "../roam/refusals.ts";

const ID = "8424702f-6e9e-5e60-bf56-7541131f1e46";

describe("why a message didn't arrive, for the card", () => {
  it("knows each sentence the engine keeps for a person", () => {
    const source = ["surface.ts", "engine.ts"].map((file) => readFileSync(new URL("../src/durable/" + file, import.meta.url), "utf8")).join("\n");
    const kept = [...source.matchAll(/\bwhy: "([A-Z][^"]+)"|\b(?:NOBODY|TO_ITSELF|NO_CHAT) = "([^"]+)"/g)].map((match) => (match[1] ?? match[2])!);
    expect(kept.length).toBeGreaterThan(8);
    expect(kept.filter((said) => whyOf(said).kind === "said")).toEqual([]);
  });

  it("knows Pi Roam's own refusals", () => {
    expect(whyOf("agent-to-agent: session " + ID + " takes only replies: it may be written to once it wrote to you")).toEqual({ kind: "reason", reason: "repliesOnly" });
    expect(whyOf("agent-to-agent: no live session " + ID + " (archived, removed or never made)")).toEqual({ kind: "reason", reason: "gone" });
    expect(whyOf("The outcome is unknown.")).toEqual({ kind: "maybe" });
  });

  it("names who can wake a finished agent, and leaves a chat's id out of what it has no words for", () => {
    expect(whyOf("It has finished, and only main, which started it, can wake it.")).toEqual({ kind: "onlyOwner", owner: "main" });
    expect(whyOf("agent-to-agent: session " + ID + " is asleep")).toEqual({ kind: "said", text: "That chat is asleep" });
  });
});
