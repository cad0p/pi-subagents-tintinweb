/**
 * pi-tools.ts — Pi's own `grep`, `find` and `ls`, for a host that has only `read`, `write`, `edit` and `bash`. An
 * agent file may name them, and Pi offers them in every chat.
 *
 * The tools are the CLI's own files (`pi-cli-tools`: `scripts/build-durable.mjs` bundles them), so what they answer is
 * the CLI's. They read this process's files and start this process's programs; `pi-tools-machine.ts` stands in for
 * both and works on the machine of the chat that called.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition } from "pi-cli-tools";
import { homeOf } from "../shared/index.js";
import { type Machine, onMachine } from "./pi-tools-machine.js";

/** The names of the tools this adds. */
export const PI_TOOL_NAMES = ["grep", "find", "ls"];

type CliTool = {
  name: string;
  description: string;
  parameters: object;
  execute(id: string, args: object, signal: AbortSignal | undefined, onUpdate: undefined, ctx: { cwd: string }): Promise<{ content: { type: string; text?: string }[]; details?: unknown }>;
};

/** The extension with Pi's grep, find and ls. */
export function piTools(): Extension {
  // The folder is each call's own.
  const made = [createGrepToolDefinition("/"), createFindToolDefinition("/"), createLsToolDefinition("/")] as unknown as CliTool[];
  return defineExtension({
    name: "pc.subagents.pi-tools",
    tools: made.map(({ name, description, parameters, execute }) => ({
      name,
      description,
      parameters: JSON.parse(JSON.stringify(parameters)),
      replay: "safe",
      direct: true,
      execute: async (args: { path?: string }, api: { env?: Machine }, context: Context) => {
        const failed = (text: string) => ({ isError: true, output: [{ type: "text", text }] });
        const { env } = api;
        if (env === undefined) return failed("This chat's machine can't be reached now.");
        let home = "";
        if (/^@?~/.test(args.path ?? "")) {
          const answer = await homeOf(env as never, context);
          if (typeof answer !== "string") return failed("This chat's machine did not say where your home is.");
          home = answer;
        }
        try {
          const { content, details } = await onMachine({ env, home, context }, () =>
            execute("", args, context.abortSignal, undefined, { cwd: env.cwd }),
          );
          return { output: content, ...(details === undefined ? {} : { details }) };
        } catch (error) {
          return failed(error instanceof Error ? error.message : String(error));
        }
      },
    })) as unknown as ToolRegistration<any, any, any>[],
  });
}
