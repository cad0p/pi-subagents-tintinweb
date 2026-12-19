import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "@earendil-works/pi-coding-agent";

/** The extension and prompt flags pi's CLI received, as subagents must see them (#92, #364). */
export type ParentExtensionFlags = {
  /** `--no-extensions` / `-ne` on the parent. */
  noExtensions: boolean;
  /** `--no-mcp` on the parent. */
  noMcp: boolean;
  /** `-e` / `--extension` values: local paths made absolute, package sources unchanged. */
  extensionPaths: string[];
  /** `--no-skills` on the parent. */
  noSkills: boolean;
  /** `--skill` values, resolved like `-e` paths. */
  skillPaths: string[];
  /** `--no-context-files` on the parent. */
  noContextFiles: boolean;
  /** `--system-prompt` on the parent: text or a path, as pi's loader resolves it. */
  systemPrompt: string | undefined;
  /** `--append-system-prompt` values on the parent. */
  appendSystemPrompt: string[] | undefined;
  /** `--approve` (true) / `--no-approve` (false) on the parent; the last one wins, as in pi. */
  projectTrustOverride: boolean | undefined;
};

/**
 * Mirror of pi's `isLocalPath` (pi `utils/paths.js`). pi does not export it, so keep
 * the prefix list in step with pi.
 */
function isLocalPath(value: string): boolean {
  const trimmed = value.trim();
  return !["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"].some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Mirror of pi's `resolvePath(value, cwd)` as pi's CLI applies it to `-e` values
 * (pi `main.js` `resolveCliPaths`): `~` and `file://` are normalized, then a relative
 * path is resolved against `cwd`. The Windows shell-path rewrite is not mirrored.
 */
function resolveLocalPath(value: string, cwd: string): string {
  let normalized = value;
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  else if (normalized.startsWith("file://")) normalized = fileURLToPath(normalized);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

/**
 * Extension and prompt flags from a pi CLI argv (`process.argv.slice(2)`), with `-e`
 * and `--skill` values resolved as pi resolves them. `parseArgs` does no I/O and never throws.
 */
export function resolveParentFlags(argv: string[], cwd: string): ParentExtensionFlags {
  const parsed = parseArgs(argv);
  const resolveSource = (value: string) => (isLocalPath(value) ? resolveLocalPath(value, cwd) : value);
  return {
    noExtensions: parsed.noExtensions === true,
    noMcp: parsed.noMcp === true,
    extensionPaths: (parsed.extensions ?? []).map(resolveSource),
    noSkills: parsed.noSkills === true,
    skillPaths: (parsed.skills ?? []).map(resolveSource),
    noContextFiles: parsed.noContextFiles === true,
    systemPrompt: parsed.systemPrompt,
    appendSystemPrompt: parsed.appendSystemPrompt,
    projectTrustOverride: parsed.projectTrustOverride,
  };
}

/**
 * The parent process's extension flags, read once when this module loads. pi loads
 * this extension in its own process, so `process.argv` is pi's CLI. The rule: the host
 * process must be pi's CLI. An embedder that passes its own argv must not carry pi's
 * flags (`-e`, `-ne`, `--no-mcp`, the skill, context-file and system-prompt flags), or children inherit them.
 */
export const parentExtensionFlags: ParentExtensionFlags = resolveParentFlags(process.argv.slice(2), process.cwd());
