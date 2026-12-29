/**
 * fleet-keys.ts — the `fleetKeys` value of `subagents.json`, checked. Only a host with FleetView acts on it
 * (`src/fleet-keys.ts`); the check lives with the loader so the file means the same thing to every host.
 */

import type { Host } from "./host.js";

/** The four directions the extra keys steer. */
export type FleetDirection = "up" | "down" | "left" | "right";

/** The sanitized on-disk shape: a direction keeps the string-or-list shape the author wrote. */
export type FleetKeyConfig = Partial<Record<FleetDirection, string | string[]>>;

/** The directions, in the order a config is read. */
export const FLEET_DIRECTIONS: readonly FleetDirection[] = ["up", "down", "left", "right"];

const FLEET_MODIFIERS = ["shift", "alt", "ctrl", "super"] as const;
const ARROW_BASES: ReadonlySet<string> = new Set(FLEET_DIRECTIONS);

/**
 * modifier+arrow, any order, any case — the parse `parseKeyId` (pi-tui keys.js) applies:
 * leading `modifier+` prefixes peeled (a duplicate modifier fails), the remainder a bare
 * arrow name. Requiring at least one modifier is what refuses the plain arrows.
 */
function isFleetKeyId(value: string): boolean {
  let key = value.toLowerCase();
  const modifiers = new Set<string>();
  while (true) {
    const modifier = FLEET_MODIFIERS.find(name => key.startsWith(`${name}+`));
    if (!modifier) break;
    if (modifiers.has(modifier)) return false;
    modifiers.add(modifier);
    key = key.slice(modifier.length + 1);
  }
  return modifiers.size > 0 && ARROW_BASES.has(key);
}

/**
 * Drop direction values that are not modifier+arrow strings, keeping the rest exactly
 * as written. Every drop warns once, naming the direction and the value (settings.ts's
 * sanitize docstring names this the one loud exception to "garbage becomes absent").
 * A direction left with no usable entry — `[]` included — is dropped too, and its
 * shipped default stays: the extra keys are replaceable, not switchable-off.
 * Returns undefined when no direction survives.
 */
export function sanitizeFleetKeys(host: Host, raw: unknown): FleetKeyConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  const out: FleetKeyConfig = {};
  for (const direction of FLEET_DIRECTIONS) {
    if (!(direction in source)) continue;
    const value = source[direction];
    const candidates = Array.isArray(value) ? value : [value];
    if (candidates.length === 0) {
      host.warn(`subagents.json fleetKeys.${direction} is an empty list — the extra keys cannot be switched off, so the shipped default stays`);
      continue;
    }
    const kept: string[] = [];
    for (const entry of candidates) {
      const trimmed = typeof entry === "string" ? entry.trim() : "";
      if (isFleetKeyId(trimmed)) kept.push(trimmed);
      else host.warn(`subagents.json fleetKeys.${direction}: dropping ${JSON.stringify(entry)} — expected a modifier+arrow key like "shift+up" or "ctrl+alt+down"`);
    }
    if (kept.length === 0) continue;
    out[direction] = Array.isArray(value) ? kept : kept[0];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
