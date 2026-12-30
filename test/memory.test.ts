import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMemoryBlock, buildReadOnlyMemoryBlock, ensureMemoryDir, isSymlink, isUnsafeName, readMemoryIndex, resolveMemoryDir, safeReadFile } from "../src/memory.js";
import { ownFiles } from "../src/own-files.js";
import { agentMemory, readOn } from "../src/shared/index.js";
import type { PersonEnv } from "../src/shared/person-files.js";

describe("memory", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-mem-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("resolveMemoryDir", () => {
    it("resolves project scope to .pi/agent-memory/<name>", () => {
      const dir = resolveMemoryDir("auditor", "project", "/workspace");
      expect(dir).toBe("/workspace/.pi/agent-memory/auditor");
    });

    it("resolves local scope to .pi/agent-memory-local/<name>", () => {
      const dir = resolveMemoryDir("auditor", "local", "/workspace");
      expect(dir).toBe("/workspace/.pi/agent-memory-local/auditor");
    });

    it("resolves user scope to ~/.pi/agent-memory/<name>", () => {
      const dir = resolveMemoryDir("auditor", "user", "/workspace");
      expect(dir).toContain(".pi/agent-memory/auditor");
      expect(dir).not.toContain("/workspace");
    });

    it("throws on names with path traversal (..)", () => {
      expect(() => resolveMemoryDir("../../etc/evil", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on names with forward slash", () => {
      expect(() => resolveMemoryDir("foo/bar", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on names with backslash", () => {
      expect(() => resolveMemoryDir("foo\\bar", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on names with null byte", () => {
      expect(() => resolveMemoryDir("foo\0bar", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on empty name", () => {
      expect(() => resolveMemoryDir("", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on names starting with dot", () => {
      expect(() => resolveMemoryDir(".hidden", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("throws on names with spaces", () => {
      expect(() => resolveMemoryDir("foo bar", "project", "/workspace")).toThrow("Unsafe agent name");
    });

    it("allows hyphens, underscores, and dots in names", () => {
      expect(() => resolveMemoryDir("my-agent_v2.1", "project", "/workspace")).not.toThrow();
    });
  });

  describe("isUnsafeName (whitelist validation)", () => {
    it("rejects empty string", () => {
      expect(isUnsafeName("")).toBe(true);
    });

    it("rejects names longer than 128 chars", () => {
      expect(isUnsafeName("a".repeat(129))).toBe(true);
    });

    it("rejects path traversal", () => {
      expect(isUnsafeName("../../etc")).toBe(true);
    });

    it("rejects names starting with dot", () => {
      expect(isUnsafeName(".hidden")).toBe(true);
    });

    it("rejects names with spaces", () => {
      expect(isUnsafeName("foo bar")).toBe(true);
    });

    it("rejects names with special characters", () => {
      expect(isUnsafeName("foo;bar")).toBe(true);
      expect(isUnsafeName("foo|bar")).toBe(true);
      expect(isUnsafeName("foo`bar")).toBe(true);
    });

    it("allows valid names", () => {
      expect(isUnsafeName("my-agent")).toBe(false);
      expect(isUnsafeName("agent_v2")).toBe(false);
      expect(isUnsafeName("Agent123")).toBe(false);
      expect(isUnsafeName("my-agent.v2")).toBe(false);
    });
  });

  describe("ensureMemoryDir", () => {
    it("creates directory if it doesn't exist", () => {
      const dir = join(tmpDir, "agent-memory", "test");
      expect(existsSync(dir)).toBe(false);
      ensureMemoryDir(dir);
      expect(existsSync(dir)).toBe(true);
    });

    it("no-ops if directory already exists", () => {
      const dir = join(tmpDir, "agent-memory", "test");
      mkdirSync(dir, { recursive: true });
      ensureMemoryDir(dir); // should not throw
      expect(existsSync(dir)).toBe(true);
    });

    it("throws on symlinked directory", () => {
      const realDir = join(tmpDir, "real-dir");
      const linkDir = join(tmpDir, "symlink-dir");
      mkdirSync(realDir, { recursive: true });
      symlinkSync(realDir, linkDir);
      expect(() => ensureMemoryDir(linkDir)).toThrow("symlinked memory directory");
    });
  });

  describe("isSymlink", () => {
    it("returns false for regular file", () => {
      const file = join(tmpDir, "regular.txt");
      writeFileSync(file, "content");
      expect(isSymlink(file)).toBe(false);
    });

    it("returns true for symlink", () => {
      const file = join(tmpDir, "real.txt");
      const link = join(tmpDir, "link.txt");
      writeFileSync(file, "content");
      symlinkSync(file, link);
      expect(isSymlink(link)).toBe(true);
    });

    it("returns false for nonexistent path", () => {
      expect(isSymlink(join(tmpDir, "nope"))).toBe(false);
    });
  });

  describe("safeReadFile", () => {
    it("reads regular files", () => {
      const file = join(tmpDir, "regular.txt");
      writeFileSync(file, "hello");
      expect(safeReadFile(file)).toBe("hello");
    });

    it("rejects symlinked files", () => {
      const file = join(tmpDir, "real.txt");
      const link = join(tmpDir, "link.txt");
      writeFileSync(file, "secret");
      symlinkSync(file, link);
      expect(safeReadFile(link)).toBeUndefined();
    });

    it("returns undefined for nonexistent files", () => {
      expect(safeReadFile(join(tmpDir, "nope.txt"))).toBeUndefined();
    });
  });

  describe("readMemoryIndex", () => {
    it("returns undefined when MEMORY.md doesn't exist", () => {
      const result = readMemoryIndex(tmpDir);
      expect(result).toBeUndefined();
    });

    it("reads MEMORY.md content", () => {
      writeFileSync(join(tmpDir, "MEMORY.md"), "# Memories\n- Item 1\n- Item 2");
      const result = readMemoryIndex(tmpDir);
      expect(result).toBe("# Memories\n- Item 1\n- Item 2");
    });

    it("rejects symlinked memory directory", () => {
      const realDir = join(tmpDir, "real-mem");
      const linkDir = join(tmpDir, "link-mem");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, "MEMORY.md"), "# Secret");
      symlinkSync(realDir, linkDir);
      expect(readMemoryIndex(linkDir)).toBeUndefined();
    });

    it("rejects symlinked MEMORY.md file", () => {
      const realFile = join(tmpDir, "secret.md");
      writeFileSync(realFile, "# Secret");
      const memDir = join(tmpDir, "mem-dir");
      mkdirSync(memDir);
      symlinkSync(realFile, join(memDir, "MEMORY.md"));
      expect(readMemoryIndex(memDir)).toBeUndefined();
    });

    it("truncates content beyond 200 lines", () => {
      const lines = Array.from({ length: 250 }, (_, i) => `Line ${i + 1}`);
      writeFileSync(join(tmpDir, "MEMORY.md"), lines.join("\n"));
      const result = readMemoryIndex(tmpDir)!;
      expect(result).toContain("Line 200");
      expect(result).not.toContain("Line 201");
      expect(result).toContain("truncated at 200 lines");
    });
  });

  describe("buildMemoryBlock", () => {
    it("builds memory block with no existing MEMORY.md", () => {
      const block = buildMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("Agent Memory");
      expect(block).toContain("agent-memory/test-agent");
      expect(block).toContain("No MEMORY.md exists yet");
      expect(block).toContain("Memory Instructions");
    });

    it("builds memory block with existing MEMORY.md", () => {
      const memDir = join(tmpDir, ".pi", "agent-memory", "test-agent");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "MEMORY.md"), "# Existing\n- recall this");
      const block = buildMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("Existing");
      expect(block).toContain("recall this");
      expect(block).not.toContain("No MEMORY.md exists yet");
    });

    it("creates memory directory if it doesn't exist", () => {
      const memDir = join(tmpDir, ".pi", "agent-memory", "new-agent");
      expect(existsSync(memDir)).toBe(false);
      buildMemoryBlock("new-agent", "project", tmpDir);
      expect(existsSync(memDir)).toBe(true);
    });

    it("includes Read/Write/Edit instructions", () => {
      const block = buildMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("Read, Write, and Edit tools");
    });

    it("refuses a MEMORY.md that is a link: the agent would write where it leads", () => {
      const memDir = join(tmpDir, ".pi", "agent-memory", "test-agent");
      mkdirSync(memDir, { recursive: true });
      symlinkSync(join(tmpDir, "settings.json"), join(memDir, "MEMORY.md"));
      expect(() => buildMemoryBlock("test-agent", "project", tmpDir)).toThrow("symlink");
    });

    it("uses correct directory for local scope", () => {
      const block = buildMemoryBlock("test-agent", "local", tmpDir);
      expect(block).toContain("agent-memory-local/test-agent");
    });

    it("uses correct directory for user scope", () => {
      const block = buildMemoryBlock("test-agent", "user", tmpDir);
      expect(block).toContain(".pi/agent-memory/test-agent");
      expect(block).not.toContain(tmpDir);
    });

    it("includes scope label in header", () => {
      expect(buildMemoryBlock("a", "project", tmpDir)).toContain("Memory scope: project");
      expect(buildMemoryBlock("a", "local", tmpDir)).toContain("Memory scope: local");
      expect(buildMemoryBlock("a", "user", tmpDir)).toContain("Memory scope: user");
    });
  });

  describe("the user's notes folder, which agents of another user write in too", () => {
    const start = (names = ["read", "write"]) => agentMemory({ ...ownFiles, home: tmpDir }, { name: "auditor", memory: "user" }, names, tmpDir).memoryBlock ?? "";
    const dir = () => join(tmpDir, ".pi", "agent-memory", "auditor");
    beforeEach(() => mkdirSync(join(dir(), "more"), { recursive: true }));

    it("refuses a link among the notes, at any depth and for a reader too", () => {
      expect(start()).toContain("No MEMORY.md exists yet");
      symlinkSync("/etc/hostname", join(dir(), "more", "build.md"));
      expect(() => start()).toThrow("symlink");
      expect(() => start(["read"])).toThrow("symlink");
    });

    it.skipIf(process.platform === "win32")("refuses a MEMORY.md that is a pipe and doesn't wait for it", () => {
      execFileSync("mkfifo", [join(dir(), "MEMORY.md")]);
      expect(() => start()).toThrow("Cannot read");
    });
  });

  describe("userMemoryDir: a folder several machines keep the same", () => {
    const auditor = { name: "auditor", memory: "user" as const };
    const tools = ["read", "write"];
    const block = (userMemoryDir: string, config: Parameters<typeof agentMemory>[1] = auditor, names = tools) =>
      agentMemory({ ...ownFiles, home: tmpDir }, config, names, tmpDir, userMemoryDir).memoryBlock ?? "";
    const note = (file: string, head: string) => writeFileSync(join(tmpDir, "vault", "agent-memory", "auditor", file), "---\n" + head + "\n---\ntext\n");

    beforeEach(() => mkdirSync(join(tmpDir, "vault")));

    it("lists the notes newest first, without a replaced one or a link", () => {
      block("~/vault/agent-memory");
      const dir = join(tmpDir, "vault", "agent-memory", "auditor");
      note("20261228T100000Z-aaaa-node.md", "name: Node\ndescription: builds need node 20\ntype: project");
      note("20261228T110000Z-bbbb-node.md", "name: Node\ndescription: builds need node 22\ntype: project\nreplaces: 20261228T100000Z-aaaa-node.md");
      note("20261228T120000Z-cccc-words.md", "name: Words\ndescription: plain words");
      symlinkSync("/etc/hostname", join(dir, "20261228T130000Z-dddd-link.md"));
      const text = block("~/vault/agent-memory");
      expect(text).toContain("- 20261228T120000Z-cccc-words.md: Words — plain words\n- 20261228T110000Z-bbbb-node.md: Node — builds need node 22 (project)");
      expect(text).not.toContain("node 20");
      expect(text).not.toContain("dddd");
      expect(text).toContain("Never change, rename or delete a file");
      expect(block("~/vault/agent-memory", auditor, ["read"])).toContain("builds need node 22");
    });

    it("takes every note a newer one replaces off the list, however many", () => {
      block("~/vault/agent-memory");
      const old = Array.from({ length: 12 }, (_, at) => `202612${10 + at}T100000Z-aaaa-some-old-note.md`);
      for (const file of old) note(file, "name: Old\ndescription: gone");
      note("20261228T100000Z-bbbb-all.md", "name: All\ndescription: here\nreplaces: " + old.join(", "));
      expect(block("~/vault/agent-memory")).toContain("All — here");
      expect(block("~/vault/agent-memory")).not.toContain("gone");
    });

    it("gives two agents that start together different file names", () => {
      const name = (text: string) => /named (\S+?)-</.exec(text)?.[1];
      expect(name(block("~/vault/agent-memory"))).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{4}$/);
      expect(name(block("~/vault/agent-memory"))).not.toBe(name(block("~/vault/agent-memory")));
    });

    it("keeps project and local where they were", () => {
      expect(block("~/vault/agent-memory", { ...auditor, memory: "project" })).toContain(join(tmpDir, ".pi", "agent-memory", "auditor"));
      expect(block("~/vault/agent-memory", { ...auditor, memory: "local" })).toContain(join(tmpDir, ".pi", "agent-memory-local", "auditor"));
    });

    it("refuses a folder it can't keep notes in, and makes none", () => {
      expect(() => block("vault")).toThrow("userMemoryDir");
      expect(() => block("~/not-here/agent-memory")).toThrow("not-here");
      expect(readdirSync(tmpDir)).toEqual(["vault"]);
      symlinkSync(tmpDir, join(tmpDir, "vault", "agent-memory"));
      expect(() => block("~/vault/agent-memory")).toThrow("symlinked");
    });

    const machine = () => {
      const kindOf = (path: string) => (lstatSync(path).isSymbolicLink() ? "symlink" : lstatSync(path).isDirectory() ? "directory" : "file");
      const on = async <T>(get: () => T) => {
        try {
          return { ok: true as const, value: get() };
        } catch {
          return { ok: false as const, error: { code: "not_found" } };
        }
      };
      return {
        cwd: tmpDir,
        fileInfo: (path: string) => on(() => ({ kind: kindOf(path) })),
        listDir: (path: string) => on(() => readdirSync(path).map((name) => ({ name, kind: kindOf(join(path, name)) }))),
        readTextFile: (path: string) => on(() => readFileSync(path, "utf-8")),
        createDir: (path: string) => on(() => void mkdirSync(path, { recursive: true })),
        writeFile: (path: string, text: string) => on(() => writeFileSync(path, text)),
        renameFile: (from: string, to: string) => on(() => renameSync(from, to)),
      } as unknown as PersonEnv;
    };

    it("answers the same on a machine that is asked for each file", async () => {
      block("~/vault/agent-memory");
      note("20261228T100000Z-aaaa-node.md", "name: Node\ndescription: builds need node 22");
      const run = (name: string) => readOn(machine(), tmpDir, undefined, (files) => agentMemory(files, { ...auditor, name }, tools, tmpDir, "~/vault/agent-memory"));
      const plain = (text = "") => text.replace(/named \S+?-</, "named -<");
      expect(plain((await run("auditor")).memoryBlock)).toBe(plain(block("~/vault/agent-memory")));
      await run("other");
      expect(existsSync(join(tmpDir, "vault", "agent-memory", "other"))).toBe(true);
    });

    describe("vault:, a folder in the notes vault napkin's config names", () => {
      const put = (path: string, text: string) => {
        mkdirSync(join(tmpDir, path, ".."), { recursive: true });
        writeFileSync(join(tmpDir, path), text);
      };
      const inVault = (config = auditor, names = tools, setting = "vault:agent-memory") =>
        agentMemory({ ...ownFiles, home: tmpDir, configHome: undefined }, config, names, tmpDir, setting).memoryBlock ?? "";
      const notes = () => join(tmpDir, "vault", "agent-memory", "auditor");
      const old = (name: string, text: string) => put(".pi/agent-memory/auditor/" + name, text);
      beforeEach(() => {
        put(".config/napkin/config.json", '{ "vault": "~/vault" }');
        put("vault/.napkin/config.json", '{ "vault": { "root": ".." } }');
      });

      it("makes the folder, a deeper one too", () => {
        expect(inVault()).toContain(notes() + "/");
        expect(inVault(auditor, tools, "vault:notes/of/agents")).toContain("There are none yet.");
        expect(existsSync(join(tmpDir, "vault", "notes", "of", "agents", "auditor"))).toBe(true);
      });

      it.each(["the CLI's files", "a machine that is asked for each"])("takes the earlier notes along once and keeps them: %s", async (where) => {
        const start = async (names = tools) =>
          where === "the CLI's files"
            ? inVault(auditor, names)
            : ((await readOn(machine(), tmpDir, undefined, (files) => agentMemory(files, auditor, names, tmpDir, "vault:agent-memory"))).memoryBlock ?? "");
        old("MEMORY.md", "- [node](more/node.md): builds need node 22");
        old("more/node.md", "use nvm");
        symlinkSync("/etc/hostname", join(tmpDir, ".pi", "agent-memory", "auditor", "link.md"));
        expect(await start(["read"])).toContain("builds need node 22");
        const text = await start();
        const copies = readdirSync(notes());
        expect(copies).toEqual([expect.stringMatching(/^from-\d{4}-\d\d-\d\dT\d{4}-[0-9a-f]{12}$/)]);
        expect(text).toContain("Earlier notes, in " + join(notes(), copies[0]) + "/");
        expect(readFileSync(join(notes(), copies[0], "more", "node.md"), "utf-8")).toBe("use nvm");
        expect(readdirSync(join(notes(), copies[0]))).toEqual(["MEMORY.md", "more"]);
        expect(readdirSync(join(tmpDir, ".pi", "agent-memory", "auditor")).sort()).toEqual(["MEMORY.md", "link.md", "more"]);
        // A copy that was cut off is made whole.
        rmSync(join(notes(), copies[0], "MEMORY.md"));
        expect(await start()).toContain("builds need node 22");
        expect(readdirSync(notes())).toEqual(copies);
        // A folder in the copy that became a link is not written through; the rest of the notes is still there.
        mkdirSync(join(tmpDir, "out"));
        rmSync(join(notes(), copies[0], "more"), { recursive: true });
        symlinkSync(join(tmpDir, "out"), join(notes(), copies[0], "more"));
        rmSync(join(tmpDir, ".pi", "agent-memory", "auditor", "link.md"));
        const without = await start();
        expect(without).toContain("builds need node 22");
        expect(without).toContain("could not be copied and are still in " + join(tmpDir, ".pi", "agent-memory", "auditor") + "/: more/node.md");
        expect(readdirSync(join(tmpDir, "out"))).toEqual([]);
      });

      it.skipIf(process.platform === "win32")("copies a note no more open than it was, and names one that is no text", () => {
        old("MEMORY.md", "private");
        old("closed/open.md", "in a closed folder");
        chmodSync(join(tmpDir, ".pi", "agent-memory", "auditor", "closed"), 0o700);
        old("picture.png", "\0");
        chmodSync(join(tmpDir, ".pi", "agent-memory", "auditor", "MEMORY.md"), 0o600);
        expect(inVault()).toContain("could not be copied and are still in " + join(tmpDir, ".pi", "agent-memory", "auditor") + "/: picture.png");
        const mode = (name: string) => statSync(join(notes(), readdirSync(notes())[0], name)).mode & 0o777;
        expect(mode("MEMORY.md")).toBe(0o600);
        expect(mode("closed")).toBe(0o700);
        expect(mode("closed/open.md")).toBe(0o600);
        // The folder of the copy is another one now, open to all.
        const copy = join(notes(), readdirSync(notes())[0]);
        rmSync(join(copy, "closed"), { recursive: true });
        mkdirSync(join(copy, "closed"));
        chmodSync(join(copy, "closed"), 0o777);
        inVault();
        expect(mode("closed/open.md")).toBe(0o600);
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the default folder while the vault can't be written", async () => {
        chmodSync(join(tmpDir, "vault"), 0o500);
        const byDefault = join(tmpDir, ".pi", "agent-memory", "auditor");
        expect(inVault()).toContain(byDefault);
        const far = await readOn(machine(), tmpDir, undefined, (files) => agentMemory(files, auditor, tools, tmpDir, "vault:agent-memory"));
        expect(far.memoryBlock).toContain(byDefault);
        chmodSync(join(tmpDir, "vault"), 0o700);
        // Notes it has in the vault are still read when a new one can't be copied there.
        put("vault/agent-memory/auditor/20261228T100000Z-aaaa-node.md", "---\nname: Node\ndescription: builds need node 22\n---\n");
        old("later.md", "written while the vault was away");
        chmodSync(notes(), 0o500);
        expect(inVault()).toContain("builds need node 22");
        expect(inVault()).toContain("/: later.md");
        chmodSync(notes(), 0o700);
      });

      it("finds the vault as napkin does: through a linked config, by its root, never the home itself, and by the asking user's config", async () => {
        put("dotfiles/napkin.json", '{ "vault": "~/vault" }');
        rmSync(join(tmpDir, ".config", "napkin", "config.json"));
        symlinkSync(join(tmpDir, "dotfiles", "napkin.json"), join(tmpDir, ".config", "napkin", "config.json"));
        put("vault/.napkin/config.json", '{ "vault": { "root": "../content" } }');
        expect(inVault()).toContain(join(tmpDir, "vault", "content", "agent-memory", "auditor"));
        put("agents/.config/napkin/config.json", JSON.stringify({ vault: join(tmpDir, "other") }));
        put("other/.napkin/config.json", '{ "vault": { "root": ".." } }');
        const far = await readOn(machine(), tmpDir, undefined, (files) => agentMemory(files, auditor, tools, tmpDir, "vault:agent-memory"), {
          userHome: join(tmpDir, "agents"),
        });
        expect(far.memoryBlock).toContain(join(tmpDir, "other", "agent-memory", "auditor"));
        put(".napkin/config.json", '{ "vault": { "root": ".." } }');
        writeFileSync(join(tmpDir, "dotfiles", "napkin.json"), '{ "vault": "~" }');
        expect(inVault()).toContain(join(tmpDir, ".pi", "agent-memory", "auditor"));
      });

      it("keeps the default folder without a vault, and copies what was written there once the vault is back", () => {
        const byDefault = join(tmpDir, ".pi", "agent-memory", "auditor");
        rmSync(join(tmpDir, "vault"), { recursive: true });
        expect(inVault()).toContain(byDefault);
        expect(existsSync(join(tmpDir, "vault"))).toBe(false);
        for (const config of ["{}", "not json", "null"]) {
          put(".config/napkin/config.json", config);
          expect(inVault()).toContain(byDefault);
        }
        old("MEMORY.md", "written while the vault was away");
        put(".config/napkin/config.json", '{ "vault": "../../vault" }');
        put("vault/.napkin/config.json", '{ "vault": { "root": ".." } }');
        expect(inVault()).toContain("written while the vault was away");
        // Also a note its index doesn't name.
        old("20261229T100000Z-bbbb-disk.md", "---\nname: Disk\ndescription: it was full\n---\n");
        expect(inVault()).toContain("written while the vault was away\n\n- 20261229T100000Z-bbbb-disk.md: Disk — it was full");
        // One that a newer note replaces stays out.
        old("20261230T100000Z-cccc-disk.md", "---\nname: Disk\ndescription: it has room\nreplaces: 20261229T100000Z-bbbb-disk.md\n---\n");
        const [, newest] = inVault().split("## Earlier notes");
        expect(newest).toContain("it has room");
        expect(newest).not.toContain("bbbb-disk.md");
      });

      it("refuses a path out of the vault, and writes nothing there", () => {
        for (const folder of ["", "/etc", "../out", "notes/../../out", "notes/"])
          expect(() => inVault(auditor, tools, "vault:" + folder)).toThrow("must name a folder in the notes vault");
        old("MEMORY.md", "mine");
        mkdirSync(join(tmpDir, "out"));
        symlinkSync(join(tmpDir, "out"), join(tmpDir, "vault", "agent-memory"));
        expect(() => inVault()).toThrow("symlink");
        expect(() => inVault(auditor, ["read"])).toThrow("symlink");
        expect(readdirSync(join(tmpDir, "out"))).toEqual([]);
      });
    });
  });

  describe("buildReadOnlyMemoryBlock", () => {
    it("returns read-only instructions without write/edit mention", () => {
      const block = buildReadOnlyMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("read-only");
      expect(block).not.toContain("Write");
      expect(block).not.toContain("Edit");
      expect(block).not.toContain("Memory Instructions");
    });

    it("does NOT create the memory directory", () => {
      const memDir = join(tmpDir, ".pi", "agent-memory", "ro-agent");
      expect(existsSync(memDir)).toBe(false);
      buildReadOnlyMemoryBlock("ro-agent", "project", tmpDir);
      expect(existsSync(memDir)).toBe(false);
    });

    it("includes existing MEMORY.md content", () => {
      const memDir = join(tmpDir, ".pi", "agent-memory", "test-agent");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "MEMORY.md"), "# Existing\n- recall this");
      const block = buildReadOnlyMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("Existing");
      expect(block).toContain("recall this");
    });

    it("returns 'no memory available' when no MEMORY.md exists", () => {
      const block = buildReadOnlyMemoryBlock("test-agent", "project", tmpDir);
      expect(block).toContain("No memory is available yet");
      expect(block).not.toContain("Create one");
    });

    it("includes scope label in header", () => {
      expect(buildReadOnlyMemoryBlock("a", "project", tmpDir)).toContain("Memory scope: project");
      expect(buildReadOnlyMemoryBlock("a", "local", tmpDir)).toContain("Memory scope: local");
      expect(buildReadOnlyMemoryBlock("a", "user", tmpDir)).toContain("Memory scope: user");
    });

    it("does not mention memory directory path for write access", () => {
      const block = buildReadOnlyMemoryBlock("test-agent", "project", tmpDir);
      expect(block).not.toContain("persistent memory directory at:");
      expect(block).not.toContain("Create one at");
    });

    it("rejects symlinked memory directory in read-only mode", () => {
      const realDir = join(tmpDir, ".pi", "agent-memory", "test-agent");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, "MEMORY.md"), "# Secret");
      const linkDir = join(tmpDir, ".pi", "agent-memory", "linked-agent");
      mkdirSync(join(tmpDir, ".pi", "agent-memory"), { recursive: true });
      symlinkSync(realDir, linkDir);
      // Should not read through the symlink
      const block = buildReadOnlyMemoryBlock("linked-agent", "project", tmpDir);
      expect(block).toContain("No memory is available yet");
    });
  });
});
