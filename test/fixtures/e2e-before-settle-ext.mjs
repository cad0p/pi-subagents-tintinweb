/**
 * Test fixture for held-steer-e2e.test.ts (#308). Only a child loads it (agent frontmatter `extensions:`).
 *
 * The run's `agent_before_settle` boundary, held open once per session: the knob a fallback provider turns to switch
 * model and continue, which is how one `_startRun` came to contain several attempts. On release the handler returns
 * the custom-message draft that makes the boundary continuable plus `continue: true`, so the run goes on in place.
 * The continued turn's `bash` call is published on `toolStarted`, so the test can send while that turn streams, and
 * `events` records what the child's session started, in order: a settle-time flush lands after the run's last turn.
 *
 * Plain ESM (.mjs) so pi's extension loader imports it without a transform step.
 */
const HOOK = Symbol.for("pi-subagents.test:beforesettle");

export default function (pi) {
  let held = false;
  const hook = {
    holding: false,
    release: undefined,
    toolStarted: false,
    events: [],
  };
  const record = (kind, extra) => hook.events.push({ kind, ...extra });
  globalThis[HOOK] = hook;

  pi.on("agent_before_settle", async () => {
    if (held) return;
    held = true;
    hook.holding = true;
    await new Promise((resolve) => {
      hook.release = resolve;
    });
    hook.holding = false;
    return {
      entries: [{ type: "custom_message", customType: "proof-continue", content: "continue", display: false }],
      continue: true,
    };
  });

  pi.on("tool_execution_start", (event) => {
    if (event.toolName === "bash") hook.toolStarted = true;
    record("tool_start", { toolName: event.toolName });
  });

  pi.on("tool_execution_end", (event) => record("tool_end", { toolName: event.toolName }));

  pi.on("agent_settled", () => record("settled"));

  pi.on("message_start", (event) => {
    if (event.message.role === "custom") {
      record("custom", { customType: event.message.customType, content: event.message.content });
      return;
    }
    record(event.message.role);
  });
}
