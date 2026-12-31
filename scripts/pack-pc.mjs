#!/usr/bin/env node
// Packs the Pi Roam / bb plugin half as ONE reproducible archive: pc-ext-subagents-<version>.tar.gz.
//
// The archive is a plugin folder at its root — plugin.json, plugin.ts, worker.ts, server.ts, engine.js, profile-rules.js, page-rules.js, Pi Roam's page half
// (web.tsx and what it imports) and the package.json a Pi Roam plugin folder needs (its peer on the host it runs in) — so both hosts reach it the same way: bb lays the
// folder, Pi Roam loads it as a plugin. Reproducible on purpose (sorted entries, mtime 0, uid/gid 0, gzip without a
// name or time): the digest in a slice's .pc-archive-sha256 is the archive's own, and two people packing the same
// commit get the same bytes.
//
//   node scripts/pack-pc.mjs [--version <archive version>] [--out <dir>]
//   node scripts/pack-pc.mjs --folder <dir>
//
// The archive's version defaults to the package's own version and a build stamp (0.23.0-20261230.13).
//
// --folder makes the plugin the npm package carries instead, for a Pi Roam a person installed themselves: the same
// files with those of roam/plain in place of their namesakes, the package's own version, and an engine built from the
// Pi Roam that package.json calls pi-roam-npm, whose patches are the only versions it runs on.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args[at + 1];
};
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const page = ["web.tsx", "settings.tsx", "profiles.tsx", "last-name.ts", "profile-editor.tsx", "profile-editor.module.css", "profile-fields-words.ts", "model-list.tsx", "ordered-rows.tsx", "ordered-rows.module.css", "settings-tabs.tsx", "ask-page.tsx", "folder-path.tsx", "explain-settings.ts", "settings-tabs-words.ts", "settings-tabs.module.css", "waits.tsx", "cost-figure.tsx", "message-row.tsx", "message-row.module.css", "old-sends.ts", "refusals.ts", "sent-words.ts", "web.module.css", "agent-settings-page.tsx", "agent-settings-words.ts", "agent-settings.ts", "default-settings-page.tsx", "default-settings-words.ts", "default-settings.ts", "instructions-part.tsx", "instructions-words.ts", "agents.ts", "words.ts", "contract.ts"];
const files = ["plugin.json", "plugin.ts", "worker.ts", "server.ts", "person.ts", "profile-answers.ts", "profile-files.ts", "instructions.ts", "instructions-text.ts", "host.ts", "own-files.ts", "project-file.ts", "cost.ts", "cost-worker.ts", "explain-settings.md", ...page];
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n");

const folder = arg("--folder", undefined);
if (folder !== undefined) {
  const to = join(root, folder);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const file of files) copyFileSync(join(root, "roam", file), join(to, file));
  const plain = join(root, "roam/plain");
  for (const file of readdirSync(plain)) if (file !== "engine.ts") copyFileSync(join(plain, file), join(to, file));

  // The real path: pnpm keeps what this version brings beside it.
  const roam = realpathSync(join(root, "node_modules/pi-roam-npm"));
  const [major, minor] = JSON.parse(readFileSync(join(roam, "package.json"), "utf8")).version.split(".");
  execFileSync(process.execPath, [join(root, "scripts/build-durable.mjs")], {
    stdio: "inherit",
    env: { ...process.env, PC_ROAM_DIR: roam, PC_HOST_PACKAGE: "@earendil-works/pi-roam", PC_ENGINE_ENTRY: "roam/plain/engine.ts", PC_ENGINE_OUT: join(folder, "engine.js") },
  });
  writeFileSync(join(to, "made-for.ts"), `// Written by scripts/pack-pc.mjs.\nexport const MADE_FOR = "${major}.${minor}";\n`);

  const range = `~${major}.${minor}.0`;
  if (pkg.peerDependencies["@earendil-works/pi-roam"] !== range)
    throw new Error(`package.json's peer range for @earendil-works/pi-roam must be ${range}, the version the engine was built from`);
  json(join(to, "plugin.json"), { ...JSON.parse(readFileSync(join(plain, "plugin.json"), "utf8")), version: pkg.version });
  json(join(to, "package.json"), { name: "pc-subagents", private: true, type: "module", peerDependencies: { "@earendil-works/pi-roam": range } });
  console.log(folder);
  process.exit(0);
}

const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const version = arg("--version", `${pkg.version}-${stamp}.1`);
const out = arg("--out", join(root, "dist"));
const name = `pc-ext-subagents-${version}`;
const stage = join(out, `.${name}`);

// The plugin's own manifest: the folder is a plugin, and its version is the archive's.
const pluginJson = JSON.parse(readFileSync(join(root, "roam/plugin.json"), "utf8"));
writeFileSync(join(root, "roam/plugin.json"), JSON.stringify({ ...pluginJson, version }, null, 2) + "\n");

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const file of files) copyFileSync(join(root, "roam", file), join(stage, file));
for (const file of ["engine.js", "profile-rules.js", "page-rules.js"]) copyFileSync(join(root, "dist/durable", file), join(stage, file));
// The host package the plugin imports its API from, as a peer (^ the version it was built against).
// The host the bundle was built for (scripts/build-durable.mjs) and the version it was built against, read from that
// host's own folder: the repository's dev dependency, or PC_ROAM_DIR when a pinned slice's copy was used.
const host = process.env.PC_HOST_PACKAGE ?? "@earendil-works/pi-roam";
const hostFolder = process.env.PC_ROAM_DIR ?? join(root, "node_modules", host);
const hostVersion = JSON.parse(readFileSync(join(hostFolder, "package.json"), "utf8")).version;
writeFileSync(
  join(stage, "package.json"),
  JSON.stringify(
    {
      // No version here (plugin.json has it): Pi Roam says "Needs install" of a plugin whose package.json changed.
      name: "pc-subagents",
      private: true,
      type: "module",
      peerDependencies: { [host]: "^${hostVersion}".replace("${hostVersion}", hostVersion) },
    },
    null,
    2,
  ) + "\n",
);

const archive = join(out, `${name}.tar.gz`);
rmSync(archive, { force: true });
// -n: gzip writes no name and no time into the header; the entries are sorted and stamped 0.
const tar = execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-cf", "-", "-C", stage, "."], {
  maxBuffer: 1 << 28,
});
writeFileSync(archive, execFileSync("gzip", ["-9", "-n"], { input: tar, maxBuffer: 1 << 28 }));
execFileSync("sha256sum", [archive], { stdio: "inherit" });
console.log(archive);
