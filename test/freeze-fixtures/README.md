# Freeze fixtures for the subagent child-cost gate

Pinned, hermetic fixtures for `pi-memory-budget freeze`; never the live extension set.

- `fx-provider.js` registers one provider at factory time (state) and once per
  `session_start` (C5). A child bind that registers twice is a regression.
- `fx-spawn.js` starts one async child on `session_start` (C2); a child session
  runs it too, so the child phase must show its own one.
- `fx-ts.ts` proves the `.ts` loader path is counted (C7); a second evaluation
  of the same file in a same-cwd child is a `moduleReEvals`, which never passes.
- `project/.pi/agents/general-purpose.md` overrides the child agent's model with
  the scripted `pmb/script` provider, so the child's first request arrives
  in-process and offline.

`budget.json` records today's measured counts as maxima (a ratchet: beating one
prints "can be tightened", exceeding one fails). Two measurements are above
the plan's target and are declared honestly rather than waived:

- fresh startup / child phase: one 60 s timer armed at startup by
  `src/agent-manager.ts` (`longLivedTimers` 1 in fresh). The plan's target is
  0 for a child; this is the current parent shape.
- child phase: `providerRegistrations` 2 and `asyncSpawn` 3 (the fixture adds
  one of each; the rest is the current child bind). The plan's target is
  1 registration and no extra spawn per child.
