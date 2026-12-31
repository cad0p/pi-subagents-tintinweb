// Bundles src/durable/engine.ts, with the parts of Pi Roam's subagent engine it uses, into dist/durable/engine.js, and
// src/durable/profile-rules.ts, which Pi Roam's server loads too, into profile-rules.js beside it, and
// src/durable/page-rules.ts, for its page, into page-rules.js.
//
// TWO HOSTS, ONE SOURCE. The bundle is a Pi Roam PLUGIN script (Pi Roam's own worker facet loads it) and, in bb, a
// Durable extension the server imports. A plugin script may import its own files, node builtins, its declared
// dependencies, and the app's own API — nothing else. Pi Roam's plugin loader refuses the rest by name:
//
//   "@earendil-works/chord": plugins import Chord through the app's API ("@earendil-works/p4/v1"), never directly
//   "@earendil-works/pi-durable": neither a host package nor in the dependencies of package.json
//
// So every package the engine's source names is rewritten to the app's API at build time: Chord's schema and helpers
// are on /v1, pi-durable (and pi-ai, and Chord's sync) on /v1/worker. The engine's own use of Chord's `Context` is a
// TYPE (erased here), and the one value it carries is carried by src/durable/engine.ts's own derivation.
//
// The host package's NAME and VERSION are the installed ones, not this repository's: a plugin built for a Pi running
// `@earendil-works/p4` 1.10.0 names that package and bundles that version's engine source. PC_ROAM_DIR and
// PC_HOST_PACKAGE default to this repository's dev dependency.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const roam = process.env.PC_ROAM_DIR ?? join(root, "node_modules/@earendil-works/pi-roam");
const require_ = createRequire(import.meta.url);
const { version, name: packageName } = require_(join(roam, "package.json"));
/** The app's own package: what a plugin imports its API from (`@earendil-works/p4`, `@earendil-works/pi-roam`). */
// WHICH HOST the bundle is built FOR. `PC_HOST_PACKAGE` names the package a Pi Roam plugin script imports its API
// from (`@earendil-works/p4` on a pinned slice, `@earendil-works/pi-roam` on npm); left out, the package this
// repository develops against. bb's half is lane bb-agents' to wire: it takes `createRoamEngine`, `durableHost` and
// `parseFrontmatter` from this package and gives the engine its own `withChordHost`, because the Chord call scope is
// its server's, not Pi Roam's.
const host = process.env.PC_HOST_PACKAGE ?? packageName;

// The engine's source, as the app publishes it: its exports map doesn't name these, so they are the entry, resolved
// from the host's own folder.
const entry = [
  'export { subagentTools } from "./plugins/subagents/tool.ts";',
  'export { Anchor, carrier, messageDraft, report } from "./plugins/subagents/tasks.ts";',
  'export { installedTool } from "./plugins/harness/installed-tool.ts";',
  'export { allowedTools } from "./plugins/harness/tool-allowlist.ts";',
  // A tool behind code mode is granted by its NAMESPACE, never by its own name (tool-allowlist.ts says so), so a host
  // that hands a conversation an allowlist has to be able to name namespaces too.
  `export { namespacesOf, withChordHost } from "${host}/v1/worker";`,
].join("\n");

// PI'S OWN grep, find AND ls, ITS LIST OF TRUSTED FOLDERS AND WHAT A LIST OF MODELS MEANS come from the CLI's files, which its package's exports
// don't all name. PC_CLI_DIR is the installed CLI to take them from; left out, this repository's dev dependency.
const cli = process.env.PC_CLI_DIR ?? join(root, "node_modules/@earendil-works/pi-coding-agent");
const cliTools = ["tools/grep", "tools/find", "tools/ls", "trust-manager", "model-resolver", "settings-manager"].map((name) => `export * from "./dist/core/${name}.js";`).join("\n");
/** What those files import of Node and of the CLI's program finder: the machine the chat works on. */
const MACHINE = /^((node:)?(fs(\/promises)?|child_process|os)|.*\/tools-manager\.js)$/;
/** What they import and never use here: how the terminal draws a result, Windows, and what writes the list of folders. */
const UNUSED = /(\/renderers\/\w+\.js|\/tool-definition-wrapper\.js|\/child-process\.js|^minimatch|^proper-lockfile|\/config\.js|\/http-dispatcher\.js|^@earendil-works\/pi-ai\/utils\/retry)$/;
const machine = [
  `export * from ${JSON.stringify(join(root, "src/durable/pi-tools-machine.ts"))};`,
  "export const constants = { F_OK: 0 };",
  "export const mkdirSync = () => undefined;",
  "const never = () => { throw new Error('pi-tools: not on this host'); };",
  "export { never as accessSync, never as lstatSync, never as statSync, never as writeFileSync };",
].join("\n");
const unused = [
  "export const grepRenderers = {}, findRenderers = {}, lsRenderers = {};",
  "export const wrapToolDefinition = undefined, spawnProcessSync = undefined, Minimatch = undefined;",
  // The list of folders is only read here: no lock is taken, and the folder it lies in isn't made.
  "export default { lockSync: () => () => {} };",
  "export const CONFIG_DIR_NAME = '.pi';",
  // Of pi's settings only the merge of two texts is used: no folder, no network, no retry.
  "export const getAgentDir = undefined, DEFAULT_HTTP_IDLE_TIMEOUT_MS = 0, parseHttpIdleTimeoutMs = undefined, DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 0;",
].join("\n");
/** The one thing pi's model resolver takes of the CLI's arguments. */
const levels = `export { isLevel as isValidThinkingLevel } from ${JSON.stringify(join(root, "src/shared/model-choice.ts"))};`;
/** And the one thing it takes of pi-ai, which a server script can't reach: every model a chat is offered is a chat model. */
const models = "export const modelsAreEqual = (a, b) => a !== undefined && b !== undefined && a.id === b.id && a.provider === b.provider;";
/** The schemas they write, as TypeBox makes them: of the package, half the bundle would be code nobody calls. */
const schema = [
  "const optional = Symbol();",
  "const of = (type) => (options) => ({ type, ...options });",
  "export const Type = {",
  "  String: of('string'), Number: of('number'), Boolean: of('boolean'),",
  "  Optional: (schema) => ({ ...schema, [optional]: true }),",
  "  Object: (properties) => {",
  "    const required = Object.keys(properties).filter((key) => !properties[key][optional]);",
  "    return { type: 'object', ...(required.length === 0 ? {} : { required }), properties };",
  "  },",
  "};",
].join("\n");

/**
 * Where a package the source names goes in a plugin script. `null`: bundle it (a leaf with no imports of its own, so
 * its functions keep working and no import is left to refuse).
 */
const HOST_OF = [
  // The app's own API, under the name this host publishes it.
  [/^@earendil-works\/(?:pi-roam|p4)(\/.*)?$/, (m) => host + (m[1] ?? "")],
  // Chord: its schema, dialects and helpers, all re-exported by /v1 (its sync by /v1/worker).
  [/^@earendil-works\/chord\/sync$/, () => host + "/v1/worker"],
  // The one Chord entry a plugin MAY import (the loader's own advice for a plugin's files).
  [/^@earendil-works\/chord\/plugins$/, () => "@earendil-works/chord/plugins"],
  [/^@earendil-works\/chord\/json$/, () => null],
  [/^@earendil-works\/chord(\/.*)?$/, () => host + "/v1"],
  // Durable and pi-ai: /v1/worker re-exports both whole (and each lazy provider API by name).
  [/^@earendil-works\/pi-durable(\/.*)?$/, () => host + "/v1/worker"],
  [/^@earendil-works\/pi-ai(\/.*)?$/, () => host + "/v1/worker"],
  [/^@earendil-works\/pi-schema\/formats$/, () => null],
  [/^@earendil-works\/pi-schema(\/.*)?$/, () => host + "/v1"],
];

/** The npm package's Pi Roam plugin has an entry and a file of its own (scripts/pack-pc.mjs --folder). */
const entryFile = process.env.PC_ENGINE_ENTRY ?? "src/durable/engine.ts";
const outfile = join(root, process.env.PC_ENGINE_OUT ?? "dist/durable/engine.js");
const rulesFile = join(dirname(outfile), "profile-rules.js");

/** The bundle's own names: the app's maker is `pi.subagents` — `pi.` is the app's own and a plugin may not take it. */
const maker = [
  `import { plugin } from "${host}/v1";`,
  `export const subagentsPlugin = plugin("pc.subagents");`,
].join("\n");

/** The stored definitions whose version the build kept (below): a source that moved must not pass without them. */
const kept = new Set();
const result = await build({
  absWorkingDir: root,
  entryPoints: [
    { in: entryFile, out: "engine" },
    { in: "src/durable/profile-rules.ts", out: "profile-rules" },
    { in: "src/durable/page-rules.ts", out: "page-rules" },
  ],
  outdir: dirname(outfile),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  legalComments: "inline",
  metafile: true,
  logLevel: "warning",
  banner: {
    js: `// Bundles parts of ${packageName} ${version}. Built by scripts/build-durable.mjs; don't edit.`,
  },
  plugins: [
    {
      name: "roam-engine",
      setup(b) {
        b.onResolve({ filter: /^roam-engine$/ }, () => ({ path: "roam-engine", namespace: "roam-engine" }));
        // THE APP'S MAKER, RENAMED. Every name the engine's source declares — the two tasks (`anchor`, `carrier`), the
        // quiet signal, the delivered message, the reporter, the tools' extension — is `subagentsPlugin.id(...)` of
        // Roam's built-in plugin. Bundled as they are, they would collide with the built-in plugin's own contributions
        // (measured: "the extension \"pi.subagents.tasks\" is contributed twice", and a stored carrier would resume
        // under whichever definition came first). Ours are `pc.subagents.*`.
        b.onResolve({ filter: /(^|\/)plugin\.ts$/ }, (args) =>
          args.importer.includes("/plugins/subagents/") ? { path: "maker", namespace: "roam-engine" } : undefined,
        );
        // THE STORED VERSIONS NEVER GO DOWN. Pi Roam's release restarted its own tasks and documents at version 1, and
        // its store move renumbers what it stored itself. Ours (`pc.subagents.*`) stay as they were written: version 3,
        // in the very shape the release calls 1. Durable refuses a record newer than its definition, so a plain rebuild
        // would leave a chat with an earlier helper unable to use it. A source this doesn't match stops the build.
        b.onLoad({ filter: /\/plugins\/subagents\/tasks\.ts$/ }, async (args) => {
          let contents = await readFile(args.path, "utf8");
          for (const name of ["delivered", "reporter"]) {
            const at = new RegExp(`(subagentsPlugin\\.id\\("${name}"\\),\\s*version: )(\\d+)(,)`);
            const found = at.exec(contents);
            if (found === null || !["1", "3"].includes(found[2]))
              throw new Error(`${args.path}: "${name}" isn't at version 1 or 3; compare its stored shape before you build`);
            contents = contents.replace(at, "$13$3");
            kept.add(name);
          }
          return { contents, loader: "ts" };
        });
        // WHERE THE AGENT TOOL'S FORK STARTS is ours (src/durable/fork-cut.ts): Pi Roam's own cut can stand right behind a
        // changed system prompt, and the fork's request then isn't the chat's. A source this doesn't match stops the build.
        b.onLoad({ filter: /\/plugins\/subagents\/tool\.ts$/ }, async (args) => {
          let contents = await readFile(args.path, "utf8");
          const forkPoint = [
            "async function forkPoint(tx: Tx, caller: ConversationId): Promise<EntryId | undefined> {",
            "\tconst first = (await tx.doc(LiveDoc, caller)).run?.first;",
            "\tif (first === undefined) return undefined;",
            "\treturn (await tx.scanEntries({ conversationId: caller, maxEntryId: (first - 1) as EntryId }, 1)).items[0]?.id;",
            "}\n",
          ].join("\n");
          for (const [own, ours] of [
            [forkPoint, ""],
            ["const at = fork ? await forkPoint(tx, api.conversationId) : undefined;", "const { at, open } = fork ? await forkPoint(tx, api.conversationId) : {};"],
            ["tx.forkConversation(api.conversationId, at, ownership)", "forkNow(tx, api.conversationId, at, ownership, open)"],
          ]) {
            if (contents.split(own).length !== 2) throw new Error(`${args.path}: a fork isn't made as before; look before you build`);
            contents = contents.replace(own, ours);
          }
          const from = JSON.stringify(join(root, "src/durable/fork-cut.ts"));
          return { contents: `import { forkNow, forkPoint } from ${from};\n${contents}`, loader: "ts" };
        });
        // THE HARNESS'S OWN FILES ARE NOT BUNDLED. `harness/tool-allowlist.ts` reads one constant from
        // `harness/reply.ts` (`REPLY_TOOL`), and that file is the built-in harness plugin's own extension: bundled, it
        // would contribute `pi.harness.replies` a second time. The constant is all that is used.
        b.onResolve({ filter: /(^|\/)reply\.ts$/ }, (args) =>
          args.importer.includes("/plugins/harness/tool-allowlist.ts") ? { path: "reply", namespace: "roam-engine" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "roam-engine" }, (args) => {
          const contents =
            args.path === "maker" ? maker : args.path === "reply" ? 'export const REPLY_TOOL = "reply";' : entry;
          return { contents, loader: "ts", resolveDir: roam };
        });
        // The home is the person's, on the chat's machine; this process's HOME is another account's.
        b.onLoad({ filter: /[/\\]pi-coding-agent[/\\]dist[/\\]core[/\\]trust-manager\.js$/ }, async (args) => {
          const contents = await readFile(args.path, "utf8");
          const own = "process.env.HOME || homedir()";
          if (!contents.includes(own)) throw new Error(`${args.path}: the home isn't read as before; look before you build`);
          return { contents: contents.replaceAll(own, "homedir()"), loader: "js" };
        });
        b.onResolve({ filter: /^pi-accounts$/ }, () => ({ path: join(root, "node_modules/@cad0p/pi-fallback-provider/shared/pi.ts") }));
        b.onResolve({ filter: /^pi-cli-tools$/ }, () => ({ path: "cli-tools", namespace: "pi-cli" }));
        b.onResolve({ filter: /.*/ }, (args) => {
          if (!/[/\\]pi-coding-agent[/\\]dist[/\\]/.test(args.importer)) return undefined;
          // Only the resolver matches names by itself; the tools' own matching is the machine's.
          if (args.path === "minimatch" && args.importer.endsWith("/model-resolver.js")) return undefined;
          if (args.path === "@earendil-works/pi-ai" && args.importer.endsWith("/model-resolver.js")) return { path: "models", namespace: "pi-cli", sideEffects: false };
          if (args.path === "../cli/args.js") return { path: "levels", namespace: "pi-cli", sideEffects: false };
          const path = MACHINE.test(args.path) ? "machine" : UNUSED.test(args.path) ? "unused" : args.path === "typebox" ? "schema" : undefined;
          return path === undefined ? undefined : { path, namespace: "pi-cli", sideEffects: false };
        });
        b.onLoad({ filter: /.*/, namespace: "pi-cli" }, ({ path }) => ({
          contents: { machine, unused, schema, levels, models, "cli-tools": cliTools }[path],
          resolveDir: cli,
        }));
        b.onResolve({ filter: /^@earendil-works\// }, (args) => {
          for (const [pattern, where] of HOST_OF) {
            const match = pattern.exec(args.path);
            if (match === null) continue;
            const to = where(match);
            // `null`: bundle it, from wherever the host's own folder finds it (the package it came from).
            return to === null ? { path: require_.resolve(args.path, { paths: [roam] }) } : { path: to, external: true };
          }
          return undefined;
        });
      },
    },
  ],
});
if (kept.size !== 2) throw new Error("the build did not meet the stored tasks (delivered, reporter); where did plugins/subagents/tasks.ts go?");
// The same bundle on every machine: a source is named by its package, not by where this machine keeps it. The
// second form is what a package reached through a pnpm store writes — its path runs through .pnpm/<pkg>@<version>/
// and would otherwise carry this machine's home directory into a public bundle.
for (const file of [outfile, rulesFile]) {
  const named = (await readFile(file, "utf8"))
    .replace(/^\/\/ .*node_modules\/(@[^/\s]+\/[^/\s]+\/\S+)$/gm, "// $1")
    .replace(/^\/\/ .*node_modules\/(.pnpm\/\S+)$/gm, "// node_modules/$1");
  // Pi Roam refuses a server script that names the worker's API, and with it the whole plugin.
  if (file === rulesFile && named.includes(host + "/v1/worker")) throw new Error("profile-rules.js imports the worker's API, which a server script may not");
  await writeFile(file, named);
  const { bytes } = result.metafile.outputs[relative(root, file)];
  console.log(`${relative(root, file)} ${Math.round(bytes / 1024)} KB, ${packageName} ${version} as ${host === "" ? "pi-durable" : host}`);
}
