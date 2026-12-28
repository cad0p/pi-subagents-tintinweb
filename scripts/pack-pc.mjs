#!/usr/bin/env node
// Packs the Pi Roam / bb plugin half as ONE reproducible archive: pc-ext-subagents-<version>.tar.gz.
//
// The archive is a plugin folder at its root — plugin.json, plugin.ts, worker.ts, engine.js, Pi Roam's page half
// (web.tsx and what it imports) and the package.json a Pi Roam plugin folder needs (its peer on the host it runs in) — so both hosts reach it the same way: bb lays the
// folder, Pi Roam loads it as a plugin. Reproducible on purpose (sorted entries, mtime 0, uid/gid 0, gzip without a
// name or time): the digest in a slice's .pc-archive-sha256 is the archive's own, and two people packing the same
// commit get the same bytes.
//
//   node scripts/pack-pc.mjs [--version <archive version>] [--out <dir>]
//
// The archive's version defaults to the package's own version and a build stamp (0.22.0-20261223.1).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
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
const page = ["web.tsx", "profiles.tsx", "web.module.css", "agents.ts", "words.ts", "contract.ts"];
for (const file of ["plugin.json", "plugin.ts", "worker.ts", ...page]) copyFileSync(join(root, "roam", file), join(stage, file));
copyFileSync(join(root, "dist/durable/engine.js"), join(stage, "engine.js"));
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
