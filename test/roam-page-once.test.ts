/**
 * roam-page-once.test.ts — the plugin's page half adds to each of Pi Roam's lists once. Pi Roam refuses a page half
 * that adds to one twice, and then nothing of the plugin is on the page. The npm package has roam/plain/ in place of
 * the files with the same name, so those count too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "roam");

it("adds to each of Pi Roam's lists once, the npm package's own files too", () => {
  const pages = readdirSync(root, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(".tsx"));
  const lists = pages.flatMap((file) => [...readFileSync(join(root, file), "utf-8").matchAll(/self\.contribute\((\w+)/g)].map((match) => match[1]));
  expect(lists).toContain("PiSettings");
  expect(lists).toEqual([...new Set(lists)]);
});
