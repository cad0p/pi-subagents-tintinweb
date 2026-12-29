/**
 * The startup restore of a main-session profile (#265): `pi -c`, `pi --session <file>` and the
 * startup resume picker fire session_start before InteractiveMode's first render, so a restored
 * pick's scope write waits for the capture. Its own file because the capture is module state: a
 * suite that already captured in the same module graph would never exercise the deferral.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROFILE_ENTRY_TYPE } from "../src/profile.js";
import { capturedInteractiveMode } from "../src/ui/native-view.js";
import { BASE, setupProfile, writeProfileAgents } from "./helpers/profile-harness.js";

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;

beforeEach(() => {
  originalCwd = process.cwd();
  cwd = mkdtempSync(join(tmpdir(), "agent-profile-startup-"));
  process.chdir(cwd);
  originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  originalHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
  process.env.HOME = cwd;
  writeProfileAgents(cwd);
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
  process.chdir(originalCwd);
  if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalHome == null) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(cwd, { recursive: true, force: true });
});

describe("agent profile startup restore (#265)", () => {
  it("parks the scope until the capture fires, then writes it exactly once", async () => {
    const t = setupProfile(cwd, { entries: [{ type: "custom", customType: PROFILE_ENTRY_TYPE, data: { type: "scoped" } }] });
    // The scope pi resolved from enabledModels before any pick applies.
    t.state.scope = [{ model: BASE }];
    const session = t.newSession();
    await t.start("startup");
    // No InteractiveMode has rendered yet, so there is no live session object to write through:
    // the pick is restored by name only and the scope stays pi's own.
    expect(capturedInteractiveMode()).toBeUndefined();
    expect(session.setScopedModels).not.toHaveBeenCalled();
    expect(t.state.scope.map((entry) => entry.model.id)).toEqual(["base"]);
    expect(t.pi.appendEntry).not.toHaveBeenCalledWith(PROFILE_ENTRY_TYPE, expect.anything());
    // pi renders the session: the probe captures it and flushes the parked scope.
    t.capture(session);
    expect(session.setScopedModels).toHaveBeenCalledTimes(1);
    expect(t.state.scope.map((entry) => entry.model.id)).toEqual(["fast", "base"]);
    expect(t.label()).toBe("scoped");
  });
});
