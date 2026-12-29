/**
 * The parts of Pi Roam's subagent engine this package builds on, as `scripts/build-durable.mjs` bundles them: the
 * published package ships these files (`plugins/subagents`, `plugins/harness`) but its exports map doesn't name them.
 * Only what `engine.ts` uses is declared, loosely: the engine's own types would pull its whole source into this
 * package's typecheck.
 */
declare module "roam-engine" {
  import type { Context } from "@earendil-works/chord/context";
  import type { Extension, RegistrySnapshot, Task, ToolRegistration } from "@earendil-works/pi-durable";

  type EngineTask = Task<any, any, any, any>;

  /** Keeps the conversation of a helper alive past the turn that made it. */
  export const Anchor: EngineTask;
  /** The task that carries one message to a helper and its answer back. */
  export function carrier(sources: object): EngineTask;
  /** One message to a helper, as a submission; its settlement wakes task `notify` under the key `settled-1`. */
  export function messageDraft(text: string, author: object, requestId: string, notify?: unknown): object;
  /** What a helper's outcome is reported as, to whoever sent it the message. */
  export function report(to: unknown, name: string, outcome: { state: "answered" | "failed" | "stopped"; text: string }): object;
  /** `spawn`, `send`, `answer`, `update`, `stop` and `list`. */
  export function subagentTools(objects: object, sources: object, Carrier: EngineTask): ToolRegistration<any, any, any>[];
  /** A tool as Pi Roam installs it: behind code mode unless it says `direct`. */
  export function installedTool(tool: ToolRegistration<any, any, any>): ToolRegistration<any, any, any>;
  /** The tools an allowlist gives a helper (`null`: everything). */
  export function allowedTools(
    allowed: readonly string[] | null,
    installed: RegistrySnapshot,
    codemode: Pick<Extension, "name">,
  ): { readonly tools: ToolRegistration[] };
  /** Which namespace each installed tool belongs to: a tool behind code mode is granted by its namespace's name. */
  export function namespacesOf(installed: RegistrySnapshot["installed"] extends never ? never : ReturnType<RegistrySnapshot["installed"]>): Map<string, { name: string }>;
  /** `context` carrying the host the engine makes its calls through. */
  export function withChordHost(host: object, context: Context): Context;
}
