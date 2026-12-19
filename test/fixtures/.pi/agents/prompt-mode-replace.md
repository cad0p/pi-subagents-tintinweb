---
description: "prompt_mode replace — body is the full system prompt."
prompt_mode: replace
expect_tools_present: "read"
expect_prompt_contains: "REPLACE_BODY_MARKER"
expect_prompt_absent: "<tools>, <subagent>"
---
REPLACE_BODY_MARKER — in replace mode pi's own prompt is not rendered, so the
real session's system prompt contains this body but neither pi's tools section
nor the subagent section.
