/**
 * Test fixture for the resume-session-model end-to-end test (#264): the stand-in for a child extension
 * that switches its own session's model — an account rotation's `pi.setModel`, without the provider.
 *
 * On its first turn, while the session still runs on faux-1, it switches the session to faux-2. The gate is
 * the current model, not an instance flag: a reopened session starts on whatever its file recorded, so an
 * already-switched child's fresh extension instance does nothing on the resumed turn.
 *
 * Loaded through an agent's `extensions:` frontmatter, so only the child gets it.
 */
const TARGET_PROVIDER = "faux";
const TARGET_MODEL = "faux-2";

export default function (pi) {
  pi.on("turn_end", async (_event, ctx) => {
    if (ctx.model?.provider !== TARGET_PROVIDER || ctx.model.id !== "faux-1") return;
    const target = ctx.modelRegistry.find(TARGET_PROVIDER, TARGET_MODEL);
    if (!target) return;
    await pi.setModel(target);
  });
}
