/**
 * Test fixture for the `subagents:role` end-to-end test (#310). Records, for every session that starts, the
 * session's id and file and the `subagents:role` entries its OWN session manager holds — read inside a
 * `session_start` handler, which is the moment the entry must already be there for a child extension.
 *
 * Plain ESM (.mjs) so node imports it without any TS transform step.
 */
const ROLES = Symbol.for("pi-subagents.test:session-roles");

export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    if (!globalThis[ROLES]) globalThis[ROLES] = [];
    const sessionManager = ctx.sessionManager;
    globalThis[ROLES].push({
      sessionId: sessionManager.getSessionId(),
      file: sessionManager.getSessionFile(),
      roles: sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === "subagents:role")
        .map((entry) => entry.data),
    });
  });
}
