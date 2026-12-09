/**
 * notification-rendering.test.ts — smoke tests through pi's REAL default
 * custom-message component. With no registered message renderer,
 * `subagent-notification` content is drawn in pi's standard box (the violet
 * `customMessageBg` frame + `[subagent-notification]` label + markdown), so
 * these tests pin that the report survives that path: metadata lines stay
 * intact, markdown constructs render, legacy XML replay does not crash, and
 * a ~100 KB body renders.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { formatTaskNotification } from "../src/index.js";
import type { SubagentsSettings } from "../src/settings.js";
import type { AgentRecord } from "../src/types.js";

const settings: SubagentsSettings = { failurePreviewMaxChars: 65536 };

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A file pi wrote: the `Session:` line names only a path that exists. */
function writtenSession(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-render-"));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, "");
  return file;
}

function createRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "56493b20-4d5d-4de",
    type: "general-purpose",
    description: "Find auth files",
    status: "completed",
    toolUses: 3,
    startedAt: 1_000_000,
    completedAt: 1_004_100,
    lifetimeUsage: { input: 12_000, output: 400, cacheWrite: 0 },
    compactionCount: 0,
    result: "Found 5 files related to authentication:\n- src/auth.ts",
    ...overrides,
  };
}

/** Render content through pi's default custom-message component (no custom renderer). */
function renderCustomMessage(content: string, width = 100): string {
  initTheme("dark");
  const component = new CustomMessageComponent(
    { customType: "subagent-notification", content } as any,
    undefined,
    getMarkdownTheme(),
  );
  return component.render(width).join("\n");
}

/** Strip ANSI SGR sequences so assertions match the visible text. */
function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

describe("default custom-message rendering", () => {
  it("renders the report in pi's standard box with the customType label", () => {
    const rendered = renderCustomMessage(formatTaskNotification(createRecord(), settings));
    expect(rendered).toContain("[subagent-notification]");
    expect(rendered).toContain("Agent completed: Find auth files");
    expect(rendered).toContain("Agent: 56493b20-4d5d-4de");
    expect(rendered).toContain("Found 5 files related to authentication:");

    // Markdown transform: the bold markers are consumed by the renderer, and
    // the report carries no collapse affordance.
    const stripped = stripAnsi(rendered);
    // The `---` separator renders as a horizontal rule between metadata and body.
    const ruleIndex = stripped.search(/^\s*─{20,}\s*$/m);
    expect(ruleIndex).toBeGreaterThan(stripped.indexOf("Agent: 56493b20-4d5d-4de"));
    expect(ruleIndex).toBeLessThan(stripped.indexOf("Found 5 files related to authentication:"));
    expect(stripped).toContain("✓ Agent completed: Find auth files");
    expect(stripped).not.toContain("**✓");
    expect(stripped).not.toContain("ctrl+O");
    expect(stripped).not.toContain("more lines");
  });

  it("keeps Agent/Session/Result lines intact with a ---/#/unbalanced-fence body", () => {
    const sessionFile = writtenSession("56493b20-4d5d-4de.jsonl");
    const report = formatTaskNotification(
      createRecord({
        sessionFile,
        result: "---\n# Heading\n```\nunclosed fence",
      }),
      settings,
    );
    // Wider than the default box so the temp path stays on one line: the point is the metadata line, not wrapping.
    const rendered = renderCustomMessage(report, 200);
    expect(rendered).toContain("Agent: 56493b20-4d5d-4de");
    expect(rendered).toContain(`Session: ${sessionFile}`);
    expect(rendered).toContain("Heading");
    const stripped = stripAnsi(rendered);
    expect(stripped).toContain("✓ Agent completed: Find auth files");
    // Two rules: the separator, then the body's own `---` line.
    expect(stripped.match(/^\s*─{20,}\s*$/gm)?.length).toBe(2);
    expect(stripped).not.toContain("Result:");
  });

  it("renders a markdown table and list body", () => {
    const report = formatTaskNotification(
      createRecord({ result: "| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two" }),
      settings,
    );
    const rendered = renderCustomMessage(report);
    const stripped = stripAnsi(rendered);
    expect(stripped).toContain("one");
    expect(stripped).toContain("two");
    // Markdown table transform: at least one border glyph survives rendering.
    expect(stripped).toMatch(/[│┌]/);
  });

  it("replays a legacy XML notification entry without crashing", () => {
    const legacy = [
      "<task-notification>",
      "<task-id>old-1</task-id>",
      "<status>Done</status>",
      '<summary>Agent "old agent" completed</summary>',
      "<result>legacy output</result>",
      "</task-notification>",
    ].join("\n");
    const rendered = renderCustomMessage(legacy);
    expect(rendered).toContain("[subagent-notification]");
    expect(rendered).toContain("legacy output");
  });

  it("renders a ~100 KB body", () => {
    const body = `HEAD-${"x".repeat(100 * 1024)}-TAIL`;
    const report = formatTaskNotification(createRecord({ result: body }), settings);
    const stripped = stripAnsi(renderCustomMessage(report, 200));
    expect(stripped.length).toBeGreaterThan(100 * 1024);
    // The head and tail of the body survive wrapping, not just its length.
    expect(stripped).toContain("HEAD-");
    expect(stripped).toContain("-TAIL");
  });
});
