/**
 * profile.ts — run a session as an agent config ("profile", #265).
 *
 * A profile is the `model`, `thinking` and `scoped_models` an agent file pins. Applying one writes
 * exactly those fields; the rest of the agent file (prompt, tools, child-only fields) is ignored.
 * The main session's profile is chosen with `/agent` or ctrl+space and persisted as a
 * `subagents:agent` session entry; a child's lives on its invocation record (native-view.ts).
 *
 * The label is a state comparison, never an "applying" flag: a session shows its profile while its
 * model and thinking are inside what the profile allows, and `(custom)` once they leave it.
 */

import { clampThinkingLevel, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";
import { resolveScopedModels } from "./agent-runner.js";
import { type ModelRegistry, noApiKeyMessage, resolveModelPin } from "./model-resolver.js";
import { toSingleLine } from "./text-safety.js";
import type { AgentConfig, EffectiveThinkingLevel, ThinkingLevel } from "./types.js";

/** The session entry the main session's pick is persisted as. `{ type: null }` is an explicit return to default. */
export const PROFILE_ENTRY_TYPE = "subagents:agent";
/** The profile pi's settings describe: defaultProvider/defaultModel and enabledModels, read when it applies. */
export const DEFAULT_PROFILE = "default";
/** The label once the session's model or thinking left what its profile allows. */
export const CUSTOM_PROFILE = "(custom)";
/** The picker's row for the settings profile. */
export const DEFAULT_PROFILE_LABEL = "default (settings.json)";

/** A model registry that can also answer the auth question pi's `setModel` asks. */
export type ProfileRegistry = ModelRegistry & { hasConfiguredAuth?(model: Model<any>): boolean };

/** The pins a profile applies. `undefined` means the profile leaves that field alone. */
export interface ProfileSpec {
  model?: Model<any>;
  /**
   * The `model:` text the pin was resolved from, set whenever `model` is: a refusal names
   * the pin the user wrote, not the model pi resolved it to.
   */
  pin?: string;
  thinking?: EffectiveThinkingLevel;
  /** Written as-is: `[]` clears the scope. */
  scope?: ScopedModel[];
}

/** The state a comparison reads: the session's current model, level and scope. */
export interface ProfileState {
  model: Model<any> | undefined;
  thinking: EffectiveThinkingLevel;
  scope: readonly ScopedModel[];
}

/**
 * The latest `subagents:agent` entry: a type name, `null` for an explicit return to default, or
 * `undefined` when the session never picked one. Malformed entries are skipped, not fatal.
 */
export function latestProfileEntry(entries: readonly unknown[]): string | null | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
    if (entry?.type !== "custom" || entry.customType !== PROFILE_ENTRY_TYPE) continue;
    const data = entry.data as { type?: unknown } | undefined;
    if (data?.type === null) return null;
    if (typeof data?.type === "string" && data.type.trim()) return data.type;
  }
  return undefined;
}

/** The profile after `current` in `order`, wrapping; a name no longer in the order restarts at the first. */
export function nextProfile(order: readonly string[], current: string): string | undefined {
  if (order.length === 0) return undefined;
  const index = order.indexOf(current);
  return order[(index + 1) % order.length];
}

/**
 * A refusal's tail. pi's error texts and `noApiKeyMessage` are full sentences and take
 * ` Nothing applied.`; the shorter fragments this module writes keep `; nothing applied`.
 */
export function nothingApplied(reason: string): string {
  return reason.endsWith(".") ? `${reason} Nothing applied.` : `${reason}; nothing applied`;
}

/**
 * The pins of an agent config. `scoped_models: true` (or omitted) is no write: inheritance is a
 * construction-time fact, and a running session has nothing left to inherit from. Diagnostics from
 * pi's scope resolver go to `warn`; they never refuse the apply, as on spawn.
 */
export async function resolveProfileSpec(
  config: AgentConfig,
  registry: ModelRegistry,
  warn: (message: string) => void,
): Promise<{ spec: ProfileSpec } | { refusal: string }> {
  const spec: ProfileSpec = {};
  if (config.model) {
    // pi's resolver, exactly as a spawn reads it: a pin `/agent` refuses here is one a spawn
    // would refuse too, and the label, the apply and the spawn name the same model.
    const resolved = resolveModelPin(registry, config.model, config.thinking);
    if ("error" in resolved) return { refusal: resolved.error };
    if (resolved.warning) warn(resolved.warning);
    spec.model = resolved.model;
    spec.pin = config.model;
    if (resolved.thinkingLevel) spec.thinking = resolved.thinkingLevel;
  } else if (config.thinking) {
    spec.thinking = config.thinking;
  }
  if (config.scopedModels === false) spec.scope = [];
  else if (Array.isArray(config.scopedModels)) spec.scope = await resolveScopedModels(config.scopedModels, undefined, registry, warn);
  return { spec };
}

/** What a label compares against. `model: null` is a pinned model that no longer resolves: nothing equals it. */
export interface ProfilePins {
  model?: Model<any> | null;
  thinking?: EffectiveThinkingLevel;
  /**
   * The profile owns the session's scope (`scoped_models: false` or a list, and always `default`),
   * so a model reached through it is inside the profile. False when the profile leaves the scope
   * alone: the live scope is then someone else's, and cycling onto it leaves the profile.
   */
  scope?: boolean;
}

/**
 * Whether `state` is inside what the pins allow: the pinned model at the pinned level (each clamped
 * as pi clamps), or — only when the profile owns the scope — any entry of the session's scope, at
 * its `:thinking` suffix when it has one, at any level when it does not. A field the profile does
 * not pin does not constrain.
 */
export function withinProfile(pins: ProfilePins, state: ProfileState): boolean {
  const { model, thinking, scope } = state;
  const modelOk = pins.model === undefined || (pins.model !== null && modelsAreEqual(pins.model, model));
  const thinkingOk = !pins.thinking || !model || clampThinkingLevel(model, pins.thinking) === thinking;
  if (modelOk && thinkingOk) return true;
  if (!model || !pins.scope) return false;
  return scope.some((entry) => modelsAreEqual(entry.model, model)
    && (!entry.thinkingLevel || clampThinkingLevel(model, entry.thinkingLevel) === thinking));
}

/** The pins of an agent config for the label comparison: no scope resolution, no auth, no await. */
export function configPins(config: AgentConfig | undefined, registry: ModelRegistry): ProfilePins {
  if (!config) return {};
  const resolved = config.model ? resolveModelPin(registry, config.model, config.thinking) : undefined;
  return {
    model: resolved === undefined ? undefined : "error" in resolved ? null : resolved.model,
    thinking: resolved && !("error" in resolved) ? resolved.thinkingLevel : config.thinking,
    scope: config.scopedModels === false || Array.isArray(config.scopedModels),
  };
}

/** Entry-wise equality: the same models, in order, with the same `:thinking` suffixes. */
export function sameScope(a: readonly ScopedModel[], b: readonly ScopedModel[]): boolean {
  return a.length === b.length && a.every((entry, i) => modelsAreEqual(entry.model, b[i].model) && entry.thinkingLevel === b[i].thinkingLevel);
}

/** `Profile: reviewer (anthropic/claude-haiku-5-5, high)` — what an apply notification names. */
export function profileSummary(name: string, state: ProfileState): string {
  const model = state.model ? `${state.model.provider}/${state.model.id}` : "no model";
  return `Profile: ${toSingleLine(name)} (${toSingleLine(model)}, ${state.thinking})`;
}

/** What the main-session profile reads and writes. Every getter is read live, per call. */
export interface MainProfileHost {
  mode(): string;
  registry(): ProfileRegistry;
  model(): Model<any> | undefined;
  thinking(): EffectiveThinkingLevel;
  scope(): readonly ScopedModel[];
  /** The live main session object (the captured InteractiveMode's `session`), or undefined. */
  session(): { setScopedModels?: unknown } | undefined;
  /** Look up an enabled agent config by its canonical type. */
  config(type: string): AgentConfig | undefined;
  setModel(model: Model<any>): Promise<boolean>;
  setThinkingLevel(level: ThinkingLevel): void;
  appendEntry(customType: string, data: unknown): void;
  /** pi's effective settings (`pi.getSettings()`): global merged with project, as pi itself reads them. */
  settings(): DefaultSettings;
}

/** The three settings the `default` profile reads. */
export interface DefaultSettings {
  defaultProvider?: string;
  defaultModel?: string;
  enabledModels?: string[];
}

/** `provider/id` of the settings default, for the picker row; undefined when settings name none. */
export function settingsDefaultModel(settings: DefaultSettings): string | undefined {
  return settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : undefined;
}

/**
 * The `default` profile, from pi's settings as they are now — not a snapshot of how the session
 * started, so an in-session default change and an external edit after `/reload` are both picked up.
 * The model is defaultProvider/defaultModel; no level is pinned, so pi's model switch picks it
 * (modelThinkingLevels, then defaultThinkingLevel); the scope is enabledModels, absent or empty
 * clearing it. Settings that name no default model refuse: there is nothing to apply.
 */
export async function resolveDefaultSpec(
  settings: DefaultSettings,
  registry: ModelRegistry,
  warn: (message: string) => void,
): Promise<{ spec: ProfileSpec } | { refusal: string }> {
  const { defaultProvider, defaultModel } = settings;
  if (!defaultProvider || !defaultModel) return { refusal: "settings name no defaultProvider/defaultModel" };
  // Exact, not through pi's CLI resolver: this is the saved default, which pi itself looks up
  // with `getModel(defaultProvider, defaultModel)` (`findInitialModel`).
  const model = registry.find(defaultProvider, defaultModel) as Model<any> | undefined;
  if (!model) {
    const configured = `${defaultProvider}/${defaultModel}`;
    return { refusal: `default model ${toSingleLine(configured)} is not in the model registry` };
  }
  const patterns = settings.enabledModels ?? [];
  const scope = patterns.length ? await resolveScopedModels(patterns, undefined, registry, warn) : [];
  return { spec: { model, pin: `${defaultProvider}/${defaultModel}`, scope } };
}

/**
 * One in-flight apply per target. A step starts only after the previous one settles, so a cycle
 * computes its next profile from the name the last apply left — two fast ctrl+space presses land on
 * two successive profiles instead of both reading the one in place before either finished.
 */
export class ApplyQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(step: () => Promise<T>): Promise<T> {
    const result = this.tail.then(step);
    this.tail = result.catch(() => {});
    return result;
  }
}

export type ApplyOutcome = { ok: true; warnings: string[] } | { ok: false; reason: string; warnings: string[] };

/**
 * The main session's profile: which one is active, and the apply pipeline. Preconditions (model resolves and has auth, scope writable) are all checked
 * before the first write, so a refusal leaves the session untouched; the entry and the name come
 * last, so neither ever claims a profile whose writes were refused.
 */
export class MainProfile {
  name: string = DEFAULT_PROFILE;
  /** A restore's scope write waiting for the InteractiveMode capture (the first session_start precedes the first render). */
  private pendingScope: ScopedModel[] | undefined;

  constructor(private host: MainProfileHost) {}

  /** A new session file starts on `default`, until its persisted pick (if any) is restored. */
  reset(): void {
    this.name = DEFAULT_PROFILE;
    this.pendingScope = undefined;
  }

  /** The label: the profile while the session is inside what it allows, `(custom)` once outside. */
  label(): string {
    const state = { model: this.host.model(), thinking: this.host.thinking(), scope: this.host.scope() };
    const registry = this.host.registry();
    // `default` pins the settings model (pi's switch rule picks its level, so the level is free).
    // Read only on that branch: `pi.getSettings()` is a structuredClone, and this runs per render.
    let pins: ProfilePins;
    if (this.name === DEFAULT_PROFILE) {
      const settings = this.host.settings();
      pins = {
        model: settings.defaultProvider && settings.defaultModel
          ? ((registry.find(settings.defaultProvider, settings.defaultModel) as Model<any> | undefined) ?? null)
          : undefined,
        scope: true,
      };
    } else {
      pins = configPins(this.host.config(this.name), registry);
    }
    return withinProfile(pins, state) ? this.name : CUSTOM_PROFILE;
  }

  /** `["default", ...enabled agents]`: the cycle must be able to return to the settings profile. */
  cycleOrder(types: readonly string[]): string[] {
    return [DEFAULT_PROFILE, ...types];
  }

  /** The current state, for notifications. */
  state(): ProfileState {
    return { model: this.host.model(), thinking: this.host.thinking(), scope: this.host.scope() };
  }

  /**
   * Apply `type` (a canonical enabled type, or `default`). `restore` is the session_start replay of
   * the persisted entry: it writes no new entry and never writes the model or level — pi restores
   * those from the session file itself — and a scope it cannot write yet waits for the capture.
   */
  async apply(type: string, options: { restore?: boolean } = {}): Promise<ApplyOutcome> {
    const warnings: string[] = [];
    const refuse = (reason: string): ApplyOutcome => ({ ok: false, reason, warnings });
    const session = this.host.session();
    const warn = (message: string) => warnings.push(message);
    let resolved: { spec: ProfileSpec } | { refusal: string };
    if (type === DEFAULT_PROFILE) {
      resolved = await resolveDefaultSpec(this.host.settings(), this.host.registry(), warn);
    } else {
      const config = this.host.config(type);
      if (!config) return refuse(`unknown agent type ${toSingleLine(type)}`);
      resolved = await resolveProfileSpec(config, this.host.registry(), warn);
    }
    if ("refusal" in resolved) return refuse(nothingApplied(resolved.refusal));
    const spec = resolved.spec;
    if (options.restore) {
      // pi restores the model and thinking level from the session file itself on resume and fork —
      // including every switch the user made after the apply, and a CLI --model ahead of them all —
      // so a difference from the pins is the user's own later state or pi's fallback, never a gap
      // for the restore to fill. Neither is ever written here; the scope, which pi does not
      // persist, is the restore's only write.
      spec.model = undefined;
      spec.thinking = undefined;
    }
    // A scope already equal to the one asked for needs no write, so it never depends on reaching
    // the session object (outside the TUI, or before the capture fires).
    if (spec.scope && sameScope(this.host.scope(), spec.scope)) spec.scope = undefined;
    if (this.host.session() !== session) return refuse("the session changed; nothing applied");
    let deferScope = false;
    if (spec.scope) {
      if (this.host.mode() !== "tui") return refuse("scoped_models needs the TUI; nothing applied");
      if (typeof session?.setScopedModels !== "function") {
        if (!options.restore || session) return refuse("scoped_models cannot be written in this pi version; nothing applied");
        deferScope = true;
      }
    }
    if (spec.model && this.host.registry().hasConfiguredAuth?.(spec.model) === false) {
      return refuse(nothingApplied(noApiKeyMessage(spec.model.provider, spec.pin ?? `${spec.model.provider}/${spec.model.id}`)));
    }
    if (spec.model) {
      if (!(await this.host.setModel(spec.model))) {
        return refuse(nothingApplied(noApiKeyMessage(spec.model.provider, spec.pin ?? `${spec.model.provider}/${spec.model.id}`)));
      }
      if (this.host.session() !== session) return refuse("the session changed while the model was switching; the rest was not applied");
    }
    if (spec.thinking) this.host.setThinkingLevel(spec.thinking as ThinkingLevel);
    if (spec.scope) {
      if (deferScope) this.pendingScope = spec.scope;
      else (session as { setScopedModels(scope: ScopedModel[]): void }).setScopedModels(spec.scope);
    }
    if (!options.restore) this.host.appendEntry(PROFILE_ENTRY_TYPE, { type: type === DEFAULT_PROFILE ? null : type });
    this.name = type;
    return { ok: true, warnings };
  }

  /** The capture fired: write a restore's pending scope. False when the session cannot take it. */
  flushPendingScope(): boolean {
    const scope = this.pendingScope;
    if (!scope) return true;
    this.pendingScope = undefined;
    const session = this.host.session();
    if (typeof session?.setScopedModels !== "function") return false;
    (session as { setScopedModels(scope: ScopedModel[]): void }).setScopedModels(scope);
    return true;
  }
}
