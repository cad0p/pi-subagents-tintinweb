// Bundles src/durable/engine.ts with the parts of Pi Roam's subagent engine it uses into dist/durable/engine.js.
// pi-durable, chord and pi-schema stay imports: the engine must share the host's copies (its documents, contexts and
// schemas are recognized by theirs alone).
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const roam = join(root, "node_modules/@earendil-works/pi-roam");
const entry = [
  'export { subagentTools } from "./plugins/subagents/tool.ts";',
  'export { Anchor, carrier } from "./plugins/subagents/tasks.ts";',
  'export { installedTool } from "./plugins/harness/installed-tool.ts";',
  'export { allowedTools } from "./plugins/harness/tool-allowlist.ts";',
  'export { withChordHost } from "@earendil-works/pi-roam/v1/worker";',
].join("\n");
const { version } = createRequire(import.meta.url)(join(roam, "package.json"));

const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/durable/engine.ts"],
  outfile: "dist/durable/engine.js",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  legalComments: "inline",
  metafile: true,
  logLevel: "warning",
  external: ["@earendil-works/pi-durable", "@earendil-works/chord", "@earendil-works/pi-schema"],
  banner: { js: `// Bundles parts of @earendil-works/pi-roam ${version}. Built by scripts/build-durable.mjs; don't edit.` },
  plugins: [
    {
      name: "roam-engine",
      setup(b) {
        b.onResolve({ filter: /^roam-engine$/ }, () => ({ path: "roam-engine", namespace: "roam-engine" }));
        b.onLoad({ filter: /.*/, namespace: "roam-engine" }, () => ({ contents: entry, loader: "ts", resolveDir: roam }));
        // Loaded only by a call to a provider or a sign-in, which the host makes, never this bundle: left out.
        b.onResolve({ filter: /./ }, ({ kind, path }) => (kind === "dynamic-import" ? { path, external: true } : undefined));
      },
    },
  ],
});
const { bytes } = Object.values(result.metafile.outputs)[0];
console.log(`dist/durable/engine.js ${Math.round(bytes / 1024)} KB, pi-roam ${version}`);
