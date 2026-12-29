/**
 * model-registry.ts — a `ModelRegistry` facade with a `ModelRuntime` behind it, for suites whose
 * code resolves a `model:` pin through pi.
 *
 * pi's `resolveCliModel` reads the runtime's `getModels()` and `hasConfiguredAuth()`; this
 * extension's `resolveSpawnModel` also awaits `checkAuth()` on a pin whose provider the snapshot
 * says is unauthed. The facade's own four members answer from the same catalog and the same
 * authed set, so a label, an apply and a spawn cannot disagree inside one test.
 */
import type { Model } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import type { ModelRegistry } from "../../src/model-resolver.js";

/**
 * A catalog entry. Only the fields pi's resolver reads are typed here; the objects are handed to
 * the registry unchanged, so a test's own `model()` fixture keeps its identity in assertions.
 */
export interface FakeModel {
  provider: string;
  id: string;
  name?: string;
}

/** The registry facade plus the runtime members pi's resolver and the extension's wrapper read. */
export interface FakeModelRegistry extends ModelRegistry {
  find(provider: string, modelId: string): Model<any> | undefined;
  getAll(): Model<any>[];
  getAvailable(): Model<any>[];
  hasConfiguredAuth(model: Model<any>): boolean;
  runtime: {
    getModels(providerId?: string): Model<any>[];
    getModel(providerId: string, modelId: string): Model<any> | undefined;
    hasConfiguredAuth(providerId: string): boolean;
    checkAuth(providerId: string): Promise<unknown>;
  };
}

/**
 * `models` is the whole catalog (authed or not), `authed` the providers with credentials.
 * `checkAuth` defaults to "no credential" — pi's first-prompt answer when nothing is stored —
 * and every member is a `vi.fn`, so a suite can assert a call (or that one never happened).
 */
export function fakeModelRegistry(
  models: readonly FakeModel[],
  options: { authed?: readonly string[]; checkAuth?: (providerId: string) => Promise<unknown> } = {},
): FakeModelRegistry {
  const authed = new Set(options.authed ?? []);
  const catalog = models as readonly Model<any>[];
  const find = (provider: string, modelId: string): Model<any> | undefined =>
    catalog.find((model) => model.provider === provider && model.id === modelId);
  return {
    find: vi.fn(find),
    getAll: vi.fn(() => catalog),
    getAvailable: vi.fn(() => catalog.filter((model) => authed.has(model.provider))),
    hasConfiguredAuth: vi.fn((model: Model<any>) => authed.has(model.provider)),
    runtime: {
      getModels: vi.fn((providerId?: string) => (providerId === undefined ? catalog : catalog.filter((model) => model.provider === providerId))),
      getModel: vi.fn(find),
      hasConfiguredAuth: vi.fn((providerId: string) => authed.has(providerId)),
      checkAuth: vi.fn(options.checkAuth ?? (async () => undefined)),
    },
  };
}
