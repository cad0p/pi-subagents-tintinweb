---
description: "prompt_mode append — body added after pi's own prompt."
prompt_mode: append
expect_tools_present: "read"
expect_prompt_contains: "<tools>, APPEND_BODY_MARKER, <subagent>"
---
APPEND_BODY_MARKER — in append mode pi renders the child's own prompt and this
body follows it in the `subagent` section, so the real session's system prompt
contains both pi's `<tools>` section and this body.
