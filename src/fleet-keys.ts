/**
 * fleet-keys.ts — the configurable "extra" FleetView navigation keys.
 *
 * FleetView's plain arrows navigate only on an empty prompt. The keys configured here
 * (default: shift+arrows) do the same job whether or not the prompt holds a draft, in the
 * main prompt and in a child view — they are the way to reach another agent without
 * losing the draft under the cursor. Values live in `subagents.json` as
 * `fleetKeys: { up, down, left, right }`, each a key string or a list.
 *
 * The accepted grammar is one or more modifiers (shift, ctrl, alt, super — any order,
 * any case) followed by an arrow base, the same grammar pi's `matchesKey` parses.
 * Values are kept exactly as written: matching is case- and order-insensitive, and a
 * menu save must never rewrite a string into a list. Plain arrows are refused by
 * construction (no modifier): the listener consumes a configured key before the
 * focused editor sees it, so a printable key would make the prompt untypeable.
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";
import { piHost } from "./pi-host.js";
import { FLEET_DIRECTIONS, type FleetDirection, type FleetKeyConfig, sanitizeFleetKeys as sanitizeSharedFleetKeys } from "./shared/fleet-keys.js";

export type { FleetDirection, FleetKeyConfig } from "./shared/fleet-keys.js";

/** `sanitizeFleetKeys` with pi's warning channel. */
export function sanitizeFleetKeys(raw: unknown): FleetKeyConfig | undefined {
  return sanitizeSharedFleetKeys(piHost, raw);
}

/** Every direction's active keys; a match on any entry counts. */
export type FleetKeys = Record<FleetDirection, string[]>;

const DIRECTION_GLYPHS: Record<FleetDirection, string> = { up: "↑", down: "↓", left: "←", right: "→" };

/** The shipped bindings: shift+arrows, like Claude Code's FleetView. */
export const DEFAULT_FLEET_KEYS: FleetKeys = {
  up: ["shift+up"],
  down: ["shift+down"],
  left: ["shift+left"],
  right: ["shift+right"],
};
Object.freeze(DEFAULT_FLEET_KEYS);
for (const keys of Object.values(DEFAULT_FLEET_KEYS)) Object.freeze(keys);

/** The effective map: a direction the config omits keeps its shipped default. */
export function resolveFleetKeys(config: FleetKeyConfig | undefined): FleetKeys {
  const resolved = {} as Record<FleetDirection, string[]>;
  for (const direction of FLEET_DIRECTIONS) {
    const value = config?.[direction];
    resolved[direction] = value === undefined ? [...DEFAULT_FLEET_KEYS[direction]] : Array.isArray(value) ? [...value] : [value];
  }
  return resolved;
}

/**
 * Which configured direction `data` is a press of, or undefined. Checked down, up, right,
 * left — the order the key handler's arrow cases run, so a key listed under two
 * directions resolves deterministically. Key-release filtering is the caller's
 * (one `isKeyRelease` guard in FleetList.handleKey covers these and the plain arrows).
 */
export function fleetDirectionOf(data: string, keys: FleetKeys): FleetDirection | undefined {
  // The KeyId cast is safe at the boundary: sanitizeFleetKeys admits only the modifier+arrow
  // grammar KeyId expresses, and an unparseable value makes matchesKey answer false anyway.
  if (keys.down.some(key => matchesKey(data, key as KeyId))) return "down";
  if (keys.up.some(key => matchesKey(data, key as KeyId))) return "up";
  if (keys.right.some(key => matchesKey(data, key as KeyId))) return "right";
  if (keys.left.some(key => matchesKey(data, key as KeyId))) return "left";
  return undefined;
}

/** The label one direction's hint shows: its first key, lowercased, the arrow base as a glyph. */
export function fleetDirectionLabel(keys: FleetKeys, direction: FleetDirection): string {
  const first = keys[direction][0];
  if (first === undefined) return DIRECTION_GLYPHS[direction];
  const lowered = first.toLowerCase();
  const at = lowered.lastIndexOf("+");
  const base = at < 0 ? lowered : lowered.slice(at + 1);
  const glyph = DIRECTION_GLYPHS[base as FleetDirection] ?? base;
  return `${at < 0 ? "" : lowered.slice(0, at + 1)}${glyph}`;
}

/**
 * The hint fragment for a pair of directions (up/down): two single keys sharing a
 * modifier prefix collapse to `shift+↑↓`; anything else names both, `ctrl+↑/alt+↓`.
 */
export function fleetPairLabel(keys: FleetKeys, first: FleetDirection, second: FleetDirection): string {
  const a = keys[first][0];
  const b = keys[second][0];
  if (keys[first].length === 1 && keys[second].length === 1 && a !== undefined && b !== undefined) {
    const prefixA = a.toLowerCase().slice(0, a.toLowerCase().lastIndexOf("+") + 1);
    const prefixB = b.toLowerCase().slice(0, b.toLowerCase().lastIndexOf("+") + 1);
    if (prefixA === prefixB) return `${prefixA}${DIRECTION_GLYPHS[first]}${DIRECTION_GLYPHS[second]}`;
  }
  return `${fleetDirectionLabel(keys, first)}/${fleetDirectionLabel(keys, second)}`;
}
