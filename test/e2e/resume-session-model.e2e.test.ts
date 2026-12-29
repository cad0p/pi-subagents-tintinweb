/**
 * resume-session-model.e2e.test.ts — the pi contract #264 rides on, against a real
 * `createAgentSession` and a real session file.
 *
 * A resumed child stops passing `model` / `thinkingLevel` (`src/agent-runner.ts`,
 * `createChildSession`), so these rows pin what pi does with neither: it restores the branch's own
 * selection (`core/sdk.js:91-101`, `121-127`). They also pin the reason a settled re-point is
 * appended as pi's own entries: passing a model to an existing session writes no `model_change`
 * (`core/sdk.js:291-303`), so the file would keep naming the old one. And they pin the fallback a
 * resumed child now surfaces instead of dropping (D7).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createFauxModelRuntime } from "../helpers/faux-runtime.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";

const dirs: string[] = [];
const fauxes: Array<{ unregister(): void }> = [];

afterEach(() => {
  for (const faux of fauxes.splice(0)) faux.unregister();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real session file whose branch ends in `selection`: a user message, then pi's own entries. */
function sessionWith(selection: { provider?: string; modelId?: string; thinkingLevel?: string }): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "resume-session-model-"));
  dirs.push(dir);
  const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() });
  if (selection.provider && selection.modelId) sessionManager.appendModelChange(selection.provider, selection.modelId);
  if (selection.thinkingLevel) sessionManager.appendThinkingLevelChange(selection.thinkingLevel);
  return { dir, file: sessionManager.getSessionFile()! };
}

describe("a reopened session restores its own selection (#264)", () => {
  it("(a) comes up on the branch's model_change and thinking_level_change when neither is passed", async () => {
    // Reasoning models, so pi restores "low" instead of clamping it away (`clampThinkingLevel`).
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000, reasoning: true }, { id: "faux-2", contextWindow: 200_000, reasoning: true }] });
    fauxes.push(faux);
    const { dir, file } = sessionWith({ provider: "faux", modelId: "faux-2", thinkingLevel: "low" });
    const modelRuntime = await createFauxModelRuntime(faux, join(dir, "auth.json"));

    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      modelRuntime,
      sessionManager: SessionManager.open(file, undefined, dir),
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });
    try {
      expect(session.model?.provider).toBe("faux");
      expect(session.model?.id).toBe("faux-2");
      expect(session.thinkingLevel).toBe("low");
      expect(modelFallbackMessage).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  // Negative control for (a), and the reason `recordSettledSelection` exists: pi restores only when
  // no model is passed. Passing one wins the session but writes no model_change to the file, so the
  // file keeps naming the old model.
  it("(b) runs on a passed model, and the existing session gains no model_change", async () => {
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }, { id: "faux-2", contextWindow: 200_000 }] });
    fauxes.push(faux);
    const { dir, file } = sessionWith({ provider: "faux", modelId: "faux-2", thinkingLevel: "low" });
    const modelRuntime = await createFauxModelRuntime(faux, join(dir, "auth.json"));
    const [first] = faux.models;
    const before = SessionManager.open(file, undefined, dir).getEntries().filter((entry) => entry.type === "model_change").length;

    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      modelRuntime,
      model: first,
      sessionManager: SessionManager.open(file, undefined, dir),
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });
    try {
      expect(session.model?.id).toBe("faux-1");
    } finally {
      session.dispose();
    }
    const after = SessionManager.open(file, undefined, dir).getEntries().filter((entry) => entry.type === "model_change");
    expect(after).toHaveLength(before);
    expect(after.at(-1)).toMatchObject({ provider: "faux", modelId: "faux-2" });
  });

  // D7: the restored model is unusable, so pi falls back to the settings default and reports it —
  // the text `createChildSession` hands to `onModelFallback` and the child shows as a warning.
  it("(c) falls back to the settings default and reports 'Could not restore model'", async () => {
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    fauxes.push(faux);
    // "ghost" is on a configured provider but not in the catalog: getModel misses, auth is fine.
    const { dir, file } = sessionWith({ provider: "faux", modelId: "ghost", thinkingLevel: "medium" });
    const modelRuntime = await createFauxModelRuntime(faux, join(dir, "auth.json"));

    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      modelRuntime,
      sessionManager: SessionManager.open(file, undefined, dir),
      settingsManager: SettingsManager.inMemory({ defaultProvider: "faux", defaultModel: "faux-1" }),
      noTools: "all",
    });
    try {
      expect(session.model?.provider).toBe("faux");
      expect(session.model?.id).toBe("faux-1");
      expect(modelFallbackMessage).toMatch(/^Could not restore model faux\/ghost/);
      expect(modelFallbackMessage).toContain("Using faux/faux-1");
    } finally {
      session.dispose();
    }
  });
});
