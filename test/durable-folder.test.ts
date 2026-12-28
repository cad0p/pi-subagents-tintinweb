/**
 * Which folder a call needs the person's yes for, on the durable engine: only one that brings its own instructions or
 * skills, that the call could use otherwise, and that the person hasn't answered for. Tried on real folders, with the
 * list a host brings.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersonEnv } from "../src/shared/person-files.js";
import { durableHost } from "../src/shared/plain-host.js";
import { openBench } from "./helpers/roam-engine-bench.js";

type Look = (conversation: string, tool: string, args: object, context: unknown) => Promise<{ machine: string; folder: string } | undefined>;

describe("the folder a call needs a yes for", () => {
  let dir: string;
  let home: string;
  let look: Look;
  let list: Record<string, boolean>;
  let bench: Awaited<ReturnType<typeof openBench>>;

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "pc-durable-folder-")));
    home = join(dir, "home");
    for (const made of ["home/.pi/agent", "home/own", "home/plain", "skilled/.pi/skills", "skilled/inside/.pi/skills"]) mkdirSync(join(dir, made), { recursive: true });
    symlinkSync(join(dir, "skilled"), join(dir, "link"));
    list = {};
    const env = new NodeExecutionEnv({ cwd: join(home, "own") }) as unknown as PersonEnv;
    const host = durableHost({ agentDir: join(home, ".pi/agent"), builtinToolNames: ["read"] });
    const session = {
      harness: {
        get value() {
          return { durable: bench.harness, location: async () => undefined };
        },
      },
      settings: { value: undefined },
      given: { value: undefined },
      agent: {},
    };
    bench = await openBench(join(dir, "store"), () => "ok", {
      session,
      rules: {
        host,
        machine: async () => env,
        person: async () => ({ host, cwd: join(home, "own"), env: {}, trustFiles: async () => ({ list: JSON.stringify(list), settings: null }) }),
        folders: {
          offer: (one: Look) => {
            look = one;
          },
        },
      },
    } as never);
  });
  afterEach(async () => {
    await bench.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const asked = async (cwd: unknown, more: object = {}) =>
    (await look(String(bench.root.id), "Agent", { prompt: "Work.", description: "Works", cwd, ...more }, bench.context))?.folder;

  it("is the real path of one that brings its own, by a link and from inside too", async () => {
    expect(await asked(join(dir, "skilled"))).toBe(join(dir, "skilled"));
    expect(await asked(join(dir, "link"))).toBe(join(dir, "skilled"));
    expect(await asked("../../skilled/inside")).toBe(join(dir, "skilled/inside"));
  });

  it("is none when the person has answered, also for a folder above it", async () => {
    list = { [join(dir, "skilled")]: true };
    expect(await asked(join(dir, "skilled/inside"))).toBeUndefined();
    list = { [join(dir, "skilled")]: false };
    expect(await asked(join(dir, "skilled"))).toBeUndefined();
  });

  it("is none for a call that starts nothing there, or needs no yes", async () => {
    expect(await asked(undefined)).toBeUndefined();
    expect(await asked(join(home, "plain"))).toBeUndefined();
    expect(await asked(join(home, "own"))).toBeUndefined();
    expect(await asked(join(dir, "nowhere"))).toBeUndefined();
    expect(await asked(join(dir, "skilled"), { prompt: " " })).toBeUndefined();
    expect(await asked(join(dir, "skilled"), { isolation: "worktree" })).toBeUndefined();
    expect(await asked(join(dir, "skilled"), { subagent_type: "fork" })).toBeUndefined();
  });
});
