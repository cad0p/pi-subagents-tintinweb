/**
 * types.ts — the types the shared rules are written in. No host type appears here: what a run looks
 * like in one host (a pi session, a pi-durable conversation) is that host's own.
 */

/**
 * The thinking levels an agent file can ask for: pi-ai's `ThinkingLevel`, spelled out so this folder
 * needs no pi package. `src/pi-host.ts` fails the typecheck when the two differ.
 */
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

/** Names of the three embedded default agents. */
export const DEFAULT_AGENT_NAMES = ["general-purpose", "Explore", "Plan"] as const;

/** Memory scope for persistent agent memory. */
export type MemoryScope = "user" | "project" | "local";

/**
 * Isolation mode for agent execution.
 *
 * `"off"` exists for the caller's benefit, not the runtime's: models that fill
 * every optional parameter had no legal way to decline a single-value
 * `isolation` field and kept spawning worktrees they had just reasoned their
 * way out of. It is an input spelling only — `resolveAgentInvocationConfig`
 * collapses it to `undefined`, so nothing downstream sees a value other than
 * `"worktree"`. In an agent file it is a genuine veto, since agent config
 * outranks tool-call params.
 */
export type IsolationMode = "worktree" | "off";

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
  name: string;
  displayName?: string;
  description: string;
  builtinToolNames?: string[];
  /** Raw `ext:` selector entries from the `tools:` CSV, e.g. ["ext:foo", "ext:bar/x"].
   * Presence of any entry flips extension tools to an explicit allowlist. */
  extSelectors?: string[];
  /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
  disallowedTools?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  extensions: true | string[] | false;
  /** Extension-name denylist applied after the `extensions:` include set. Exclude wins.
   * Plain canonical names only (case-insensitive); no paths, no wildcard. */
  excludeExtensions?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  skills: true | string[] | false;
  /** Child-session model scope (`ctx.scopedModels`). true/undefined = pi's
   *  merged `enabledModels` settings scope, read per spawn (the `inherit`
   *  frontmatter alias), string[] = only the listed model patterns (pi's
   *  `--models` grammar: globs and `:thinking` suffixes included), false = no
   *  scope. Controls which models the child session offers for cycling and to
   *  in-session extensions that read the scope (e.g. pi-fallback-provider's
   *  settle-boundary fallback). */
  scopedModels?: true | string[] | false;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  /** Keep this subagent's pi session file after the run settles. Every run
   *  writes a session file while it runs (crash recovery); without this the file
   *  is deleted when the agent record is removed — the eviction (`evictAfterMinutes`) or a
   *  session switch. */
  persistSession?: boolean;
  /** Optional directory for the run's pi session file. Omitted = pi's normal session location. */
  sessionDir?: string;
  /**
   * Nested delegation, off by default: undefined = no nested tools;
   * "all" = any enabled agent; string[] = only those agent types.
   */
  allowedSubagents?: "all" | string[];
  /** Per-agent nesting cap. Can only tighten the inherited
   *  `maxSubagentDepth`, never raise it. Omitted = inherit. */
  maxSubagentDepth?: number;
  systemPrompt: string;
  promptMode: "replace" | "append";
  /** Persistent memory scope — agents with memory get a persistent directory and MEMORY.md */
  memory?: MemoryScope;
  /**
   * Isolation mode — "worktree" runs the agent in a temporary git worktree,
   * "off" refuses one even when the caller asks (frontmatter outranks params).
   */
  isolation?: IsolationMode;
  /** true = this is an embedded default agent (informational) */
  isDefault?: boolean;
  /** false = agent is hidden from the registry */
  enabled?: boolean;
  /** Where this agent was loaded from */
  source?: "default" | "project" | "global";
  /** Path of the .md it was loaded from. Unset for embedded defaults. */
  sourcePath?: string;
}

/** What a prompt says about the machine and folder the agent runs in. */
export interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}
