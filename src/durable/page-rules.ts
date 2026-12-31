/**
 * page-rules.ts — the shared rules Pi Roam's page goes by itself, bundled as page-rules.js: nothing of Node in it, which
 * profile-rules.js has.
 */
export type { ModelList, ModelRow } from "../shared/model-list.js";
export { modelRows, rowPatterns } from "../shared/model-list.js";
export { safeTruncate, toSingleLine } from "../shared/text-safety.js";
