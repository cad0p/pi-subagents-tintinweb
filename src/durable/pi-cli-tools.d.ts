/** Pi's own tools and its list of trusted folders, by the files `scripts/build-durable.mjs` bundles them from. */
declare module "pi-cli-tools" {
  export {
    createFindToolDefinition,
    createGrepToolDefinition,
    createLsToolDefinition,
    hasTrustRequiringProjectResources,
    ProjectTrustStore,
    SettingsManager,
  } from "@earendil-works/pi-coding-agent";
  /** Model names of the CLI's built-in providers, in its order. */
  export const defaultModelPerProvider: Readonly<Record<string, string>>;
  /** What `enabledModels` and `scoped_models` mean: patterns turned into models, in the order they are written. */
  export function resolveModelScopeFromModels<M extends { provider: string; id: string; name: string }>(
    patterns: string[],
    models: M[],
  ): { scopedModels: { model: M; thinkingLevel?: string }[]; diagnostics: { message: string }[] };
}

/** Which accounts a Pi has, as pi-fallback-provider reads them (its shared/pi.ts, which its exports don't name). */
declare module "pi-accounts" {
  export function accountsFilePath(): string;
  export function parseAccountsJson(text: string): { readonly base: string; readonly order: readonly string[]; readonly accounts: readonly { readonly id: string }[] }[];
}
