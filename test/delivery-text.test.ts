/**
 * delivery-text.test.ts — the tool answer for each `deliver` outcome. These strings are read by a model, so the
 * wording is pinned: a refusal states that nothing was delivered, rather than reading as a transient state a
 * retry will fix.
 */
import { describe, expect, it } from "vitest";
import { deliveryText, matchesPattern, noMatchText } from "../src/shared/delivery-text.js";

describe("a pattern as an address", () => {
  it("'*' means every agent, any other pattern whole names only", () => {
    expect(matchesPattern(" * ", undefined)).toBe(true);
    expect(matchesPattern("*", "voice-a")).toBe(true);
    expect(matchesPattern("voice-*", undefined)).toBe(false);
    expect(matchesPattern("voice-*", "")).toBe(false);
    expect(matchesPattern("VOICE-*", "voice-a")).toBe(true);
    expect(matchesPattern("voice-*", "revoice-a")).toBe(false);
    expect(matchesPattern("*-a", "voice-a")).toBe(true);
    expect(matchesPattern("v*c*a", "voice-a")).toBe(true);
    expect(matchesPattern("a*a", "a")).toBe(false);
    expect(matchesPattern("voice?", "voicea")).toBe(false);
  });

  it("names who could have been meant when nobody was", () => {
    expect(noMatchText(" v* ", ["recon", "abcd1234"])).toBe(
      'No running or queued agent matches "v*". Nothing was delivered. Running and queued agents: recon, abcd1234.',
    );
    expect(noMatchText("v*", [])).toBe('No running or queued agent matches "v*". Nothing was delivered. None are running or queued.');
  });
});

describe("deliveryText", () => {
  const refusal =
    "Nothing was delivered to agent abc: it is still settling, was stopped with its parent, or has no session left to reopen.";

  it("leads a refusal with the fact that nothing was delivered and names every cause as an alternative", () => {
    expect(deliveryText("abc", false)).toBe(refusal);
    // No retry hint: only the settling cause is transient, so the text cannot promise a retry for all five.
    expect(refusal).not.toContain("Send again in a moment");
    // Settling follows any stop, not a reload.
    expect(refusal).not.toContain("after a reload");
  });

  it("T18: a known reason replaces the cause list; none keeps today's text", () => {
    expect(deliveryText("abc", false, "refs/heads/pi-agent-abc is gone")).toBe(
      "Nothing was delivered to agent abc: refs/heads/pi-agent-abc is gone",
    );
    expect(deliveryText("abc", false, undefined)).toBe(refusal);
    // The reason belongs to a refusal; an outcome that took the text ignores it.
    expect(deliveryText("abc", "resumed", "stale")).not.toContain("stale");
  });

  it("says a message was sent only for an outcome that took it", () => {
    expect(deliveryText("abc", "delivered")).toBe("Message sent to agent abc.");
    expect(deliveryText("abc", "delivered")).not.toContain("Nothing was delivered");
  });
});
