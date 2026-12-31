/**
 * extension-scope.ts — which extensions an agent file keeps and which of their tools it is offered: `extensions:`,
 * `exclude_extensions:`, the `ext:` entries of `tools:` and `disallowed_tools:`, read the same way on every host.
 */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { matchesStars } from "./star-match.js";
import type { AgentConfig } from "./types.js";

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
    if (!isPathEntry) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/**
 * Mirror of pi's `createToolNameMatcher` (mcp-servers.js): exact names plus `*`
 * globs. `disallowed_tools` is handed to pi verbatim, so pi removes a wildcard
 * match from the registry — this side has to agree, or the prompt advertises a
 * tool pi already dropped and the scope gate would let it through.
 */
export function toolNameMatcher(entries: readonly string[]): (name: string) => boolean {
  const exact = new Set(entries.filter((entry) => !entry.includes("*")));
  const patterns = entries.filter((entry) => entry.includes("*"));
  return (name) => exact.has(name) || patterns.some((pattern) => matchesStars(pattern, name));
}

/** An agent file's word on extensions. An extension is given by every name it answers to, lowercased. */
export interface ExtensionScope {
  /** `extensions: false`: none at all. */
  none: boolean;
  /** Everything but what is excluded. */
  all: boolean;
  /** Whether `exclude_extensions:` names any. */
  excludes: boolean;
  /** The files `extensions:` names, absolute. */
  paths: string[];
  /** Whether `extensions:` names this extension itself, not only by `*`, and it isn't left out again. */
  names(name: string): boolean;
  /** Whether an extension stays; exclude wins. */
  keeps(names: readonly string[]): boolean;
  /** Whether `tools:` names extensions (`ext:`): then only those offer tools. */
  selective: boolean;
  /** Whether the file asks for a tool of an extension that stays. */
  offers(names: readonly string[], tool: string): boolean;
  /**
   * What the file names in vain, for the agent type `type`: `surviving` are the names of the extensions that stay, `discovered`
   * those of all there are (left out: not looked at, so exclusions aren't judged).
   */
  warnings(type: string, surviving: ReadonlySet<string>, discovered?: ReadonlySet<string>): string[];
}

/** The word of `file`, whose relative paths start at `cwd`. */
export function extensionScope(
  file: { extensions: AgentConfig["extensions"]; excludeExtensions?: string[]; extSelectors?: string[] },
  cwd: string,
): ExtensionScope {
  const { extensions } = file;
  const none = extensions === false;
  const { extNames, narrowing } = parseExtSelectors(file.extSelectors ?? []);
  const spec = Array.isArray(extensions) ? parseExtensionsSpec(extensions, cwd) : undefined;
  const keepNames = spec?.names ?? new Set<string>();
  const excludeNames = new Set((file.excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const all = extensions === true || spec?.wildcard === true;
  return {
    none,
    all,
    excludes: excludeNames.size > 0,
    paths: spec?.paths ?? [],
    names: (name) => keepNames.has(name) && !excludeNames.has(name),
    keeps: (names) => !none && !names.some((n) => excludeNames.has(n)) && (all || names.some((n) => keepNames.has(n))),
    selective: extNames.size > 0,
    offers: (names, tool) => {
      if (extNames.size === 0) return true;
      if (!names.some((n) => extNames.has(n))) return false;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      return names.map((n) => narrowing.get(n)).find(Boolean)?.has(tool) ?? true;
    },
    warnings: (type, surviving, discovered) => [
      // An exclude_extensions: alongside extensions: false is contradictory — nothing
      // loads, so there is nothing to exclude.
      ...(excludeNames.size > 0 && none
        ? [`exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`]
        : []),
      // Compared against everything there is: an excluded name absent from the surviving set is the exclude
      // working as intended. Also flags path-like and "*" entries — excludes are plain names only.
      ...(discovered === undefined ? [] : [...excludeNames].filter((n) => !discovered.has(n))).map(
        (n) => `exclude_extensions: "${n}" for agent "${type}" did not match any discovered extension`,
      ),
      ...[...keepNames]
        .filter((n) => !surviving.has(n))
        .map((n) =>
          excludeNames.has(n)
            ? `extension "${n}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension "${n}" requested by agent "${type}" was not loaded`,
        ),
      ...[...extNames]
        .filter((n) => !surviving.has(n))
        .map(
          (n) =>
            `ext:${n} referenced by agent "${type}" but extension "${n}" is not loaded (check extensions:/exclude_extensions:)`,
        ),
    ],
  };
}
