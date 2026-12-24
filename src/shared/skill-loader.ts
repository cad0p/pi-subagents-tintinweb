/**
 * skill-loader.ts — Preload named skills.
 *
 * Roots, in precedence order:
 *   - <cwd>/.pi/skills           (project, Pi's standard)
 *   - <cwd>/.agents/skills       (project, cross-tool Agent Skills spec — https://agentskills.io)
 *   - <agentDir>/skills          (user, default ~/.pi/agent/skills — Pi's standard)
 *   - ~/.agents/skills           (user, cross-tool Agent Skills spec)
 *   - ~/.pi/skills               (legacy global, pre-Pi)
 *
 * Layout per root:
 *   - <root>/<name>.md            (flat file at the top level)
 *   - <root>/.../<name>/SKILL.md  (directory skill, may be nested — Pi's standard)
 *
 * Recursion skips dotfile entries and node_modules. A directory that itself contains
 * SKILL.md is a skill — we don't descend into it (Pi: skills don't nest).
 *
 * Symlinks are rejected for security (deviation from Pi, which follows them).
 */

import { join } from "node:path";
import type { AgentFiles } from "./agent-files.js";
import { isUnsafeName, safeReadFile } from "./memory.js";

export interface PreloadedSkill {
  name: string;
  content: string;
}

export function preloadSkills(files: AgentFiles, agentDir: string, skillNames: string[], cwd: string): PreloadedSkill[] {
  return skillNames.map((name) => ({ name, content: loadSkillContent(files, agentDir, name, cwd) }));
}

function loadSkillContent(files: AgentFiles, agentDir: string, name: string, cwd: string): string {
  if (isUnsafeName(name)) {
    return `(Skill "${name}" skipped: name contains path traversal characters)`;
  }
  const roots = [
    join(cwd, ".pi", "skills"), // project — Pi standard
    join(cwd, ".agents", "skills"), // project — Agent Skills spec
    join(agentDir, "skills"), // user — Pi standard
    join(files.home, ".agents", "skills"), // user — Agent Skills spec
    join(files.home, ".pi", "skills"), // legacy global, pre-Pi
  ];
  for (const root of roots) {
    const content = findInRoot(files, root, name);
    if (content !== undefined) return content;
  }
  return `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`;
}

function findInRoot(files: AgentFiles, root: string, name: string): string | undefined {
  if (files.isSymlink(root)) return undefined; // reject symlinked roots entirely
  const flat = safeReadFile(files, join(root, `${name}.md`))?.trim();
  if (flat !== undefined) return flat;
  return findSkillDirectory(files, root, name);
}

/** BFS under `root` for a directory named `name` containing `SKILL.md`. Pi-conforming filters. */
function findSkillDirectory(files: AgentFiles, root: string, name: string): string | undefined {
  if (!files.exists(root)) return undefined;
  const queue: string[] = [root];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;

    // Deterministic byte-order traversal — locale-independent.
    const entries = files.folders(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules") continue;

      const path = join(current, entry);
      const skillMd = join(path, "SKILL.md");
      const isSkillDir = files.exists(skillMd);

      if (isSkillDir) {
        if (entry === name) {
          const content = safeReadFile(files, skillMd)?.trim();
          if (content !== undefined) return content;
        }
        continue; // Pi rule: skills don't nest — don't descend into a skill dir
      }

      queue.push(path);
    }
  }
  return undefined;
}
