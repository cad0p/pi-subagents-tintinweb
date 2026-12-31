# PR Verification Checklist

Automated checks are necessary but not sufficient. This checklist is what a PR
author runs before requesting review. Record the evidence in the PR body so a
reviewer can see what was verified, on which setup. Skip a section only when it
does not apply, and say so explicitly; for Visual proof the reviewer decides
that, not the author.

## Workspace

Keep the main checkout on `main`. Do the branch work in an isolated git worktree
in a sibling folder (`git worktree add ../<repo>-<slug> <branch>`), install its
dependencies there, and run every gate and live check from it.

## Baseline: pi's main session

A subagent is a pi session, so pi's own behaviour on a main session is the
reference. This applies before filing an issue, before accepting a review
finding, and before writing a proof sentence about what a session shows or how
it reacts to a key, a command or an abort:

- Reproduce the same action on a plain main session (no subagent) on the same
  pi version, and record what pi does: what is drawn, what is persisted, and
  what the footer and status show.
- If the subagent behaves the way the main session does, it is not a defect.
  The maintainer closes the issue, or dismisses the finding with the reason
  recorded in the PR body, quoting the main-session behaviour. For example,
  Esc on a session with nothing in flight draws nothing on a main session
  either (#216). This never clears a failing Visual proof step: a step that
  fails is handled as Visual proof says, and the baseline can only show that
  its sentence needs a design change.
- A difference from the main session is a defect only when the extension
  causes it. A deliberate difference must be stated in the README, with its
  reason.
- The baseline run is not the Visual proof's before capture, which is taken on
  `main` or a released version of this extension.
- Cite the pi source (`file:line` under
  `node_modules/@earendil-works/pi-coding-agent/dist/`, with the pi version) or a
  capture of the main-session run under Evidence.

## Configuration changed after spawn

A setting or an agent file that changes while an agent exists (a type
disabled, `worktreeIsolation` switched off, a frontmatter key edited) is a
temporary state: the next agent uses the new value, so it repairs itself
quickly. This applies to plans, review findings and proof sentences:

- For an existing agent that meets the changed configuration (a resume, a
  crash recovery, a run in flight), pick the behaviour that needs the least
  code, usually what the code already does or what the agent was spawned
  with.
- Add no guard, refusal, persisted flag or test only for this case. A finding
  that only asks for one is not a finding; the maintainer dismisses it with
  this rule as the reason, recorded in the PR body.
- It is still a defect when the stale configuration loses work (a branch, a
  session file, a result) or runs the agent outside the isolation it was
  spawned with.
- This never clears a failing Visual proof step: a step that fails is handled
  as Visual proof says, and this rule can only show that its sentence needs a
  design change.

## Automated gates

Run all four from the repository root; all must pass (mirrors `CONTRIBUTING.md`'s
"Before Submitting a PR"):

```bash
npm run lint        # biome
npm run typecheck   # tsc --noEmit
npm run test        # vitest, including the *-e2e.test.ts suites
npm run build       # tsc
```

`npm run lint:fix` auto-fixes most style issues. If the change touches the
end-to-end surface, also run the scripted suite directly:

```bash
npm run test:e2e
```

`PI_E2E_LIVE=1 npm run test:e2e` swaps the scripted faux suite for the live one
and exercises a real model through your local `pi` login (`PI_PROVIDER` /
`PI_MODEL` can pin the provider and model). Run it by hand before publishing.

## Manual TUI checks

Run these in a live pi session with the extension installed from the branch, and
note the pi version in the PR body. Renderer behavior differs across pi
versions; when the change targets a newer runtime, verify on that version too.

Maintainer reference setup: native `anthropic/claude-haiku-5-5` at thinking
`xhigh`. A check, Visual proof steps included, may also run on the fallback,
`deepseek-v4-1-flash-1017` at `max`, on `mistral` or any
`mistral-<digits>-<suffix>` account: `mistral-1-api` and its `mistral-2-api`,
`mistral-3-api`, ... siblings, plus the named `mistral-2-ucd`,
`mistral-3-polimi`, `mistral-4-unipr`, ... `mistral-8-dev`, `mistral-8-dev-api`,
`mistral-9-dev2`, `mistral-10-dev3` ones (a suffix may itself contain hyphens),
all registered by `@cad0p/pi-fallback-provider`. Take
it on the fallback when native Anthropic is unavailable or the account is at
its limit, so the check is not left unstarted. On a terminal error it rotates
through `enabledModels` in list order, skipping the failed model, so
`mistral-1-api` in the command below is only the starting account. The
`mistral*` entries are tried only because they are listed there; with none
listed, it warns "No fallback models available." For a fallback proof,
`enabledModels` must hold only `mistral*/deepseek-v4-1-flash-1017:max`; a slot
the glob matches that is not `mistral` or `mistral-<digits>-<suffix>` is not a
passing account, and a rotated run that settles on another model is an after
run, and it fails.
`--no-extensions`
drops discovered extensions, so pass each one the run needs with its own `-e`: the
global `system-prompt.ts` (required for native Anthropic) and, on the fallback, the
installed `~/.pi/agent/npm/node_modules/@cad0p/pi-fallback-provider/index.ts`. Add
the branch build with `-e <repo>/src/index.ts`, so the two don't collide; subagents
spawned from the session follow the same `-e` flags (#92).

```bash
pi --no-extensions $(for f in ~/.pi/agent/extensions/*.ts; do printf -- '-e %s ' "$f"; done) \
  -e <repo>/src/index.ts --provider anthropic --model claude-haiku-5-5 --thinking xhigh

# fallback, for every check (Visual proof included):
# -e <fallback-provider>/index.ts is what makes mistral-1-api resolve;
# a terminal error rotates through enabledModels, skipping the failed model
pi --no-extensions $(for f in ~/.pi/agent/extensions/*.ts; do printf -- '-e %s ' "$f"; done) \
  -e <fallback-provider>/index.ts -e <repo>/src/index.ts \
  --provider mistral-1-api --model deepseek-v4-1-flash-1017 --thinking max
```

- Exercise the changed surface end to end in a real session — spawn, steer,
  render, resume, or whatever the PR touches.
- Toggle collapsed/expanded states with ctrl+o and, on pi 0.87.1+, per-row
  click; confirm both paths reach the same state and the marker and hint update.
- Check theme and color rendering in at least one dark theme; confirm wrapped or
  clipped text stays within the intended box.
- Feed long and edge inputs (empty, whitespace-only, multi-line, large) and
  confirm the collapsed row stays bounded while the expanded view shows the full
  content.
- Confirm terminal control characters (ESC/OSC/CSI, newlines, tabs) in untrusted
  text cannot forge rows or leak into the terminal: display copies are
  sanitized, model-facing payloads are not.

## Cross-session messaging

A change to the peer transport (one Unix socket per session, discovery, the roster's peers block, `peerMessaging` / `peerInbound`) is checked with two live panes started from the reference command above. Both share the shell's `$XDG_RUNTIME_DIR` and leave `PI_AGENTS_DIR` unset, so the documented default directory is what runs; a pane started with a different `PI_AGENTS_DIR`, a separate login session or a container sees no peers, and that is expected.

- `ls -la $XDG_RUNTIME_DIR/pi-agents` after both sessions start: one `.sock` and one `.json` per session, the directory `drwx------`, each socket and each metadata file `-rw-------`. The suite binds with `PI_AGENTS_DIR` at a path nothing created yet, asserts the directory it creates is `0700`, and refuses an existing `0755` one with the error roster line and no listener (`test/peer-transport.test.ts`).
- `ctrl+o` on a `ListAgents` result: the peers block stays inside the tool row's box, under the agent lines, and the row renders in at least one dark theme like any other tool row.
- `SendMessage({ to: "session:<name>" })` from the other pane while the target is idle: the target starts a turn whose first block is the `<cross-session-message from="...">` frame, with `from-session` naming the sender's session id. Sending again while a long command runs steers into that same turn — one turn, one assistant close, no second turn.
- An agent sends `SendMessage({ to: "session:<name>" })`, and the other pane answers to `session:` and the frame's `from-session` while the agent runs: the answer is in the agent's transcript, not in its main session. Answer again after the agent finished: its main session gets the frame with `for-finished-agent`, drawn with a second line `[To <agent>]`, and the agent stays finished.
- `kill -9` the peer process, then `ListAgents`: the entry is gone at the next probe, while its two files stay on disk until the five-second sweep gate opens, and a `.<stem>.tmp` file a rename never finished is swept on that same gate. A send to it answers the local miss — `No agent "<address>" exists in this process: it was evicted, or the process that owned it exited. Nothing was delivered. Start a new Agent if that work is still needed.` — because no peer is live any more; `No agent or pi session matches "<address>". Live pi sessions: <name> (<prefix>). Nothing was delivered.` is the answer while another session is live.
- `/reload` in one pane: its endpoint is rebound to the reloaded session and the other pane still reaches it; `/new`, `/resume` and `/fork` move the endpoint to the new session id the same way.
- Cross-uid, root only, manual: `sudo -u nobody node -e '<connect client>'` against a running session's socket answers `EACCES`, because the directory's `0700` is what refuses the connect. Quote the directory and socket modes from `ls -la` in the same capture. The suite asserts the modes (directory `0700`, socket and metadata `0600`) on a non-root run and does not exercise the cross-uid connect; that arm is this manual check.
- Automated: `npm run lint`, `npm run typecheck`, `npm run test`. `test/peer-protocol.test.ts`, `test/peer-transport.test.ts` and `test/peer-session-e2e.test.ts` cover the address grammar and wire, real sockets with their modes and sweep, and two processes delivering one frame; none needs a provider or a key.

## Visual proof

Required for every PR that changes what a pi session shows or how it behaves
over time (rendering, FleetView, notifications, spawn/SendMessage/reload
flows). A test passing is not proof of what the user sees.

- Run the scenario in a real pi session inside tmux, with the branch build
  loaded as in the manual TUI checks above.
- Capture the TUI **before** and **after** the change, from the real renderer,
  with the scrollback included so the whole flow is visible, not only the last
  screen:

  ```bash
  tmux capture-pane -p -e -S - -t <session> > before.ansi   # -e keeps colors
  tmux capture-pane -p -S - -t <session> > before.txt       # plain text for the PR body
  ```

  "Before" is the same scenario on `main` (or the released build); "after" is
  the branch. For a flow over time (a reload, a completion arriving), capture
  at each step.
- Put the plain-text captures in the PR body under Evidence, in fenced blocks,
  each preceded by the exact commands that produced it (pi invocation, keys
  sent, prompts typed). Trim unrelated scrollback, never edit captured lines.
- Say what the reader should see in each capture (the row, the marker, the
  notification), so a reviewer can check it without re-running.
- The steps of the flow and their expected outcomes come from the linked
  issue or plan: one sentence per step for what happens, not only the
  mechanism that should cause it (a wake, a turn, a row). The last step's
  sentence states the end state the user sees (for example "the main agent
  resumes both"). There is at least one step. Every sentence, whoever wrote
  it (plan included), counts only once it is quoted in the issue and the
  maintainer has approved it there. They are fixed before the first run of
  any kind, captured or not; if they are missing or do not state the end
  state, the maintainer writes them in the issue first. A run of a step with
  no approved sentence fails. Copy each sentence verbatim under Evidence,
  with the issue edit and the approval that fixed it and the time of the
  first run, so the order can be checked.
- From then on, only the maintainer, not the author, may change them,
  recorded in the issue with any failing capture quoted. That is a design
  change: the changed step is a fresh proof on a new head, and the review
  brief quotes the old and new sentences.
- The before capture is taken on main or a released version, with its SHA
  or version under Evidence, and goes into the review brief; it shows the
  old behaviour and is not judged against the expected outcome. Every run of
  the branch is an after run: it is captured and quoted, and none is
  discarded. A run passes only when every clause of its expected outcome has
  a captured line showing it and no captured line contradicts it; any end
  state other than the stated one contradicts it.
- A showing line records an effect: a tool call, a row or status change, a
  notification, a session-file entry. Model prose, a plan or a question does
  not show a clause.
- A capture runs from the step's trigger until the session is idle: the
  editor prompt is back, no tool or spinner is running, and the screen has
  not changed for 30 seconds. A clause stating an absence ("does not ask the
  user") is shown by the capture of that whole window, quoted from trigger
  to idle, with no line in it showing the absent thing.
- Quote each line verbatim from the plain-text capture, next to its clause,
  under Evidence. A line that contradicts the outcome is never trimmed as
  unrelated.
- Any clause about what the model does or does not do (resumes, asks,
  retries) needs the change to tell the model what to do, in what the change
  puts in front of it (a notice, a tool result, a wake, a tool description,
  prompt text). The instruction must appear in the run's session file as
  the model received it, or, for a tool description or prompt text, in the
  source at the head together with the session-file entry showing the run
  used that tool or prompt; quote both under Evidence. Without it the
  step fails, whatever the model chose. A prompt typed during the run does
  not count. A model making another choice is a failed proof, not model
  variance.
- A run passes only on native `anthropic/claude-haiku-5-5` at `xhigh` from the
  reference setup above, or on `deepseek-v4-1-flash-1017` at `max` from the
  fallback command above, on `mistral` or any `mistral-<digits>-<suffix>`
  account. A run of the flow on any other model, logged anywhere (manual TUI
  checks included), is still an after run, and it fails. Take the run on the
  fallback when native Anthropic is unavailable or at its limit, so the step is
  not left unstarted.
- A run that does not pass is a failed proof: the author fixes the change,
  never the expected outcome (only the maintainer changes that, as above).
  Any failed run blocks the head. No one dismisses it. It clears only on a
  new head whose change to the failing step's code path is named under
  Evidence and accepted by the reviewer as addressing the failing clause,
  and which has at least one after run of the same sentence, all of them
  passing; re-running unchanged
  code, or a change that does not alter that behaviour, does not clear it.
- Whether Visual proof applies is stated by the reviewer, not the author:
  it applies to any change to what a pi session shows or how it behaves over
  time, and a reviewer finding that it does not apply names what in the diff
  shows the change is neither. For such a change the brief always carries
  the sentences and captures.

## Session-level checks

Run these when the change touches session data, rendering, or persistence:

- Load and replay an existing session containing the affected entry or tool
  call; the old data must render without throwing.
- Run `/export` and confirm the HTML renders without a crash and the affected
  content appears where expected.
- If the change touches cross-extension RPC or events, verify the RPC surface
  still answers.

## Independent agent review

Every PR, docs included, needs a fresh read-only review agent on each pushed
head before merge (plus any escalation). This section has no skip; the
author's own checks don't count as review. Record every round in the PR body,
under Evidence. A verdict counts only for the SHA it reviewed.

- Spawn a new `general-purpose` agent with `max_turns: 20`. Don't
  use a fork (`subagent_type: "fork"`), `isolation` (a worktree branches from the
  caller's committed `HEAD`, not the PR head), or `SendMessage`.
- Brief it with the linked issue (the guarantees), the head SHA and the
  worktree path holding it, the diff range `origin/main...<head-sha>`, and this
  checklist. Leave out your own conclusions, test results, the PR body's
  verification notes, and earlier verdicts. Frame it as a completeness
  question: which inputs, callers, settings, or runtime versions would break
  the guarantees while the gates stay green?
- Tell the reviewer to check each finding about what a session shows or how
  it behaves against pi's main session (see Baseline above). A finding that
  only reproduces pi's own main-session behaviour is not a finding.
- Tell the reviewer that a configuration changed after spawn gets the
  simplest behaviour (see Configuration changed after spawn above): a finding
  that only asks for a guard, refusal, persisted flag or test against such a
  change is not a finding, unless the stale configuration loses work or runs
  the agent outside the isolation it was spawned with.
- For any change to what a pi session shows or how it behaves over time,
  the brief also includes each step's expected outcome quoted verbatim from
  the issue, the before capture with its SHA, and the raw after-capture and
  session files of every after run, not the
  author's quotes, and asks the reviewer to check, clause by clause, whether
  a captured line shows it, whether any line contradicts it, and whether each
  model-action clause has its instruction where Visual proof requires it. A
  failing step is a must-fix and follows the failed-proof rule in Visual
  proof. The reviewer states whether Visual proof applies. A failing step
  found by a reviewer is not overturned by another reading of the same
  captures.
- The brief forbids edits, commits, pushes, branch switches, and auto-fixers
  (`npm run lint:fix`). It states the turn budget and the way out: reply
  `NO VERDICT` with what was tested if the budget runs out, `HEAD` differs from
  the head SHA, or the diff is empty.
- The first line of the final message is `CLEAN`, `FINDINGS(n)`, or
  `NO VERDICT`; then what it checked, and each finding tagged must-fix,
  should-fix, or nit. A run that hit its turn limit, was aborted, or ends
  without a first-line verdict counts as `NO VERDICT`.
- After a `NO VERDICT`, retry `general-purpose` once with a narrower brief,
  or a higher `max_turns` if the task needs it. A narrower brief keeps the
  capture check.
- Escalate to the user-defined `smart` agent only when the review makes claims
  that are easily shown wrong by facts (a misread API, code that doesn't exist,
  behaviour the source contradicts). Don't escalate over opinionated findings
  you disagree with. Confirm the result reports the escalated type: an unknown
  `subagent_type` silently runs `general-purpose`, which is not an escalation.
- A must-fix finding blocks its head until it is folded into a new head
  (reviewed by a new `general-purpose` agent) or dismissed with the
  maintainer's reason recorded in the PR body, citing the facts for a wrong
  finding. A later verdict on the same head does not clear it by itself.
  A failing visual-proof step is the exception: no one dismisses it, and it
  clears only as Visual proof says.
  Should-fix and nit findings may stay open if recorded.
- Merge only when the current head has a `CLEAN` or `FINDINGS(n)` verdict with
  no undismissed must-fix findings, from a brief that included the capture
  check whenever the reviewer found Visual proof applies, and, when it
  applies, at least one after run of every step on that head, every after run
  of every step on that head passing.

## After merge

This part is the maintainer's, and it comes before the next task: a main
checkout that is behind reads pre-merge code, and a clean `git status` does not
prove otherwise.

```bash
git -C <repo> fetch origin
git -C <repo> merge --ff-only origin/main
git -C <repo> rev-parse --abbrev-ref HEAD  # main
git -C <repo> rev-parse HEAD origin/main   # both lines print the same commit
```

The fetch is not optional: without it `origin/main` is the last-fetched ref, so
the merge reports "Already up to date" and the revision check compares two stale
values. `rev-parse --abbrev-ref HEAD` catches the checkout that fast-forwarded
while sitting on some other branch.

A refusal means one of four things, with different remedies:

- `error: Your local changes to the following files would be overwritten by merge`
  — edits the fast-forward would clobber. Stash or discard them; they belong in
  the worktree. Committing them is not a remedy, it turns this into the third
  case below.
- `error: The following untracked working tree files would be overwritten by merge`
  — move or delete those files first.
- `fatal: Not possible to fast-forward, aborting.` — the local branch has commits
  `origin/main` does not. That is a checkout that drifted, and it needs a human
  decision, not a reset.
- `error: Merging is not possible because you have unmerged files.` — the checkout
  is mid-merge. Finish or abort that merge first.

Remove the merged branch's worktree here too (`git worktree remove <path>`). It
refuses while the worktree holds modified or untracked, non-ignored files —
capture files kept as evidence, for instance. Deleting untracked ones is enough;
for a modified tracked file, discard or commit it, or pass `--force` once you
have checked that nothing there is worth keeping. `git worktree prune` only
matters for a directory deleted by hand.

## Fork release rules

- Do not edit `CHANGELOG.md` on non-release branches; the fork's
  `validate-package-version` CI gate rejects it.
- Release notes go in the PR body under `## Release notes`, with attribution
  where one applies.

## Evidence

In the PR body, record:

- the pi version and platform used for the live checks;
- each command you ran and its result;
- the manual observations (what you saw, not just "works");
- for visual proof, each step's expected outcome with the issue edit that
  fixed it and the time of the first run, the before capture's SHA or version,
  the head SHA of every after run with its provider, model and thinking level,
  the `mistral` or `mistral-<digits>-<suffix>` account each run settled on
  when the fallback rotated, the quoted line per clause, the quoted
  instruction for each model-action clause, and any changed code path a
  cleared failure names;
- for each baseline comparison, the pi version and the cited source or the
  main-session capture;
- for each finding dismissed under Configuration changed after spawn, the
  finding, the setting or file that changed and the agent that met it, and
  the maintainer's reason;
- every review round: the head it reviewed, the agent type, the verdict, and
  whether the reviewer found that Visual proof applies;
- any check that does not apply, and why.
