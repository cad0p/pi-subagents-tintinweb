/**
 * ts-node-hooks.mjs — let a plain node process run this repo's sources.
 *
 * The end-to-end peers are real node processes, so the code they run has to load
 * outside vite. Node strips TypeScript types by itself, but it resolves a
 * relative import by the specifier it was given, and this repo writes its
 * internal imports with the compiled extension ("./peer-protocol.js"). This hook
 * retries a failed relative ".js" specifier as ".ts", which is the same mapping
 * vite and tsc make for a TypeScript project.
 */
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        return nextResolve(specifier.slice(0, -3) + ".ts", context);
      }
      throw error;
    }
  },
});
