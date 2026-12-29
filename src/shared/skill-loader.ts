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

import { dirname, join } from "node:path";
import type { AgentFiles } from "./agent-files.js";
import { isUnsafeName, safeReadFile } from "./memory.js";
import { parseFrontmatter } from "./plain-host.js";

export interface PreloadedSkill {
  name: string;
  content: string;
}

/** `withheld`: the person hasn't said yes to `cwd`, so the folder's own two places are left out. */
export function preloadSkills(files: AgentFiles, agentDir: string, skillNames: string[], cwd: string, withheld = false): PreloadedSkill[] {
  return skillNames.map((name) => ({ name, content: loadSkillContent(files, agentDir, name, cwd, withheld) }));
}

/**
 * A task that starts with "/skill:<name>", with the skill's text in it, as the CLI sends it to an agent
 * (pi's AgentSession `_expandSkillCommand`, which a host without its sessions doesn't have). A name that is no skill's
 * leaves the task as it is.
 */
export function expandSkillTask(files: AgentFiles, agentDir: string, task: string, cwd: string, withheld = false): string {
  if (!task.startsWith("/skill:")) return task;
  const space = task.indexOf(" ");
  const name = space === -1 ? task.slice(7) : task.slice(7, space);
  const args = space === -1 ? "" : task.slice(space + 1).trim();
  const skill = isUnsafeName(name) ? undefined : findSkill(files, agentDir, name, cwd, withheld);
  if (skill === undefined) return task;
  const body = bodyOf(skill.content);
  const block = `<skill name="${name}" location="${skill.path}">\nReferences are relative to ${dirname(skill.path)}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

function loadSkillContent(files: AgentFiles, agentDir: string, name: string, cwd: string, withheld: boolean): string {
  if (isUnsafeName(name)) {
    return `(Skill "${name}" skipped: name contains path traversal characters)`;
  }
  return findSkill(files, agentDir, name, cwd, withheld)?.content ?? (withheld ? WITHHELD(name) : NOT_FOUND(name));
}

/**
 * A skill file's body. Read leniently on purpose: a skill's frontmatter may hold YAML this reader does not take
 * (`description: >`, a `metadata:` block), which is no reason to refuse an agent its task — the CLI expands such a
 * skill, so this hands its whole text on, frontmatter and all, rather than failing the start.
 */
function bodyOf(content: string): string {
  try {
    return parseFrontmatter(content).body.trim();
  } catch {
    return content.trim();
  }
}

/**
 * What a name that is no skill's says. It names the places looked in and the one reason this reader can miss a skill
 * the CLI would find (a folder that is a link is not followed here; the CLI follows pi, which does).
 */
const NOT_FOUND = (name: string) =>
  `(Skill "${name}" not found: no ${name}.md or ${name}/SKILL.md under .pi/skills or .agents/skills in this folder, ` +
  "the agent folder's skills, or the home's .agents/skills and .pi/skills — a skills folder that is a symbol link is not followed here, " +
  "which the CLI does)";

const WITHHELD = (name: string) =>
  `(Skill "${name}" not found in the agent folder's skills, or the home's .agents/skills and .pi/skills. ${SKILLS_WITHHELD})`;

/** Why a folder's own skills weren't looked at. */
export const SKILLS_WITHHELD =
  "This folder's own .pi/skills and .agents/skills were left out: the person hasn't said yes to the folder, or their answers can't be read now.";

type FoundSkill = { path: string; content: string };

function findSkill(files: AgentFiles, agentDir: string, name: string, cwd: string, withheld: boolean): FoundSkill | undefined {
  const own = [
    join(cwd, ".pi", "skills"), // project — Pi standard
    join(cwd, ".agents", "skills"), // project — Agent Skills spec
  ];
  const roots = [
    ...(withheld ? [] : own),
    join(agentDir, "skills"), // user — Pi standard
    join(files.home, ".agents", "skills"), // user — Agent Skills spec
    join(files.home, ".pi", "skills"), // legacy global, pre-Pi
  ];
  for (const root of roots) {
    const found = findInRoot(files, root, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findInRoot(files: AgentFiles, root: string, name: string): FoundSkill | undefined {
  if (files.isSymlink(root)) return undefined; // reject symlinked roots entirely
  const path = join(root, `${name}.md`);
  const flat = safeReadFile(files, path)?.trim();
  if (flat !== undefined) return { path, content: flat };
  return findSkillDirectory(files, root, name);
}

/** BFS under `root` for a directory named `name` containing `SKILL.md`. Pi-conforming filters. */
function findSkillDirectory(files: AgentFiles, root: string, name: string): FoundSkill | undefined {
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
          if (content !== undefined) return { path: skillMd, content };
        }
        continue; // Pi rule: skills don't nest — don't descend into a skill dir
      }

      queue.push(path);
    }
  }
  return undefined;
}
