/**
 * agent-profile-scope.e2e.test.ts — the guard for the main-session scope write (#265).
 *
 * `/agent` writes a profile's `scoped_models` to the running main session through pi's public
 * `AgentSession.setScopedModels`, on the session reached through the captured InteractiveMode
 * (src/profile.ts MainProfile, src/ui/native-view.ts captureInteractiveMode). Three facts carry
 * it, and none is visible to the compiler: the setter and getter stay on the class; a write through
 * the setter is what both read paths (the getter and the `ctx.scopedModels` extensions read) see;
 * and in production the extension's imported class IS the class the running pi uses, because pi's
 * bundle resolves extension imports through its virtual modules. Each row names what it catches.
 *
 * It cannot prove the capture probe fires in a live TUI (the visual proof does), or behaviour on a
 * bun/SEA binary with no dist on disk, where the scope write is refused with a visible message.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, createAgentSession, getPackageDir, InteractiveMode, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it } from "vitest";
import { createFauxModelRuntime } from "../helpers/faux-runtime.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agent profile scope surface (#265)", () => {
  it("setScopedModels stays a method of AgentSession and scopedModels a getter (catches a rename or a move to #private)", () => {
    expect(typeof AgentSession.prototype.setScopedModels).toBe("function");
    const descriptor = Object.getOwnPropertyDescriptor(AgentSession.prototype, "scopedModels");
    expect(typeof descriptor?.get).toBe("function");
  });

  it("a setScopedModels write reads back through the getter and the extension context (catches the read paths diverging)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-scope-"));
    tmpDirs.push(dir);
    const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }, { id: "faux-2", contextWindow: 200_000 }] });
    try {
      const modelRuntime = await createFauxModelRuntime(faux, join(dir, "auth.json"));
      const [first, second] = faux.models;
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir: join(dir, "agent"),
        modelRuntime,
        model: first,
        sessionManager: SessionManager.inMemory(dir),
        settingsManager: SettingsManager.inMemory(),
        noTools: "all",
      });
      try {
        expect(session.scopedModels).toEqual([]);
        session.setScopedModels([{ model: first }, { model: second, thinkingLevel: "low" }]);
        expect(session.scopedModels.map((entry) => entry.model.id)).toEqual(["faux-1", "faux-2"]);
        const ctx = session.extensionRunner.createContext();
        expect(ctx.scopedModels.map((entry) => [entry.model.id, entry.thinkingLevel])).toEqual([["faux-1", undefined], ["faux-2", "low"]]);
      } finally {
        session.dispose();
      }
    } finally {
      faux.unregister();
    }
  });

  it("the installed pi bundle maps the package import to its own module graph (catches the class identity breaking)", () => {
    const bundle = join(getPackageDir(), "dist", "bundle");
    expect(existsSync(join(bundle, "index.js")), "pi must keep shipping dist/bundle/index.js").toBe(true);
    expect(readFileSync(join(bundle, "index.js"), "utf8")).toMatch(/\bAgentSession\b/);
    const chunks = readdirSync(join(bundle, "chunks")).map((name) => readFileSync(join(bundle, "chunks", name), "utf8"));
    // Extension imports of the package resolve through this table, to an export of the bundle's own graph.
    expect(chunks.some((source) => /"@earendil-works\/pi-coding-agent":\s*dist_exports\d*/.test(source)), "the virtual-modules table must map the package to a bundle export").toBe(true);
    // Hardcoded true in the bundle build: the loader always takes the virtual-modules path.
    expect(chunks.some((source) => /isBundledNode\s*=\s*(?:!0|true)/.test(source)), "isBundledNode must stay hardcoded true in the bundle").toBe(true);
  });

  it("InteractiveMode keeps the capture target and the live session getter (catches the probe losing its reach)", () => {
    expect(typeof InteractiveMode.prototype.renderSessionEntries).toBe("function");
    expect(typeof Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "session")?.get).toBe("function");
  });
});
