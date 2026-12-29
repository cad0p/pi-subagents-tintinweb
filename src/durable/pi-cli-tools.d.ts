/** Pi's own tools and its list of trusted folders, by the files `scripts/build-durable.mjs` bundles them from. */
declare module "pi-cli-tools" {
  export {
    createFindToolDefinition,
    createGrepToolDefinition,
    createLsToolDefinition,
    hasTrustRequiringProjectResources,
    ProjectTrustStore,
  } from "@earendil-works/pi-coding-agent";
}
