# @cad0p/pi-subagents-tintinweb

A [pi](https://pi.dev) extension that brings **Claude Code-style autonomous sub-agents** to pi. Spawn specialized agents that run in isolated sessions — each with its own tools, system prompt, model, and thinking level. Spawn them as background runs, steer them mid-run, resume completed sessions, and define your own custom agent types.

> **This is a fork of [`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents).** It tracks upstream but is not a mirror: some upstream features are deliberately not ported (workflows, `@handle` mentions, package-shipped agents, foreground mode, join modes), and some behaviour here has no upstream counterpart (background-only spawning, the session-retention model, parent-mirrored built-in activation). Before filing a difference as a bug, check [`docs/fork-differences.md`](docs/fork-differences.md) — it lists both directions with the reason for each.

<img width="600" alt="pi-subagents screenshot" src="https://github.com/tintinweb/pi-subagents/raw/master/media/screenshot.png" />


https://github.com/user-attachments/assets/8685261b-9338-4fea-8dfe-1c590d5df543


## Features

- **Claude Code look & feel** — same tool names, calling conventions, and UI patterns (`Agent`, `ListAgents`, `SendMessage`, `TaskStop`) — feels native
- **Parallel background agents** — spawn multiple agents that run concurrently with automatic queuing (configurable concurrency limit, default 4)
- **FleetView** — always-on, Claude Code-style navigable list of `main` + every running, waiting, queued, and recently finished subagent, rendered below the editor (earliest-launched first, nested subagents under their parent). Each running row shows live tool activity, turns, tool uses, tokens, cost, and elapsed time; there is no separate widget, and the extension itself sets no footer status (with `@cad0p/pi-background-work` [installed next to this one](#install) in a matching version pair, its footer counts the session's pending background work). Press `↓` (or `←`) at an empty prompt to jump in, `↑`/`↓` to move the selection, `→` to open a parent's nested agents and `←` to go back one level (from a top-level row, to `main`). The `shift+arrows` do the same whether or not the prompt holds a draft — a draft in a child view no longer locks you in — and each child keeps its own draft, never carried to another session's prompt (configurable as `fleetKeys`). The list owns navigation, so the selection is the view: moving onto an agent row shows that agent's session in place on pi's own transcript (pi's editor below, pi's footer at the bottom), and moving back onto `main` gives the main session back. `Esc` in a child view interrupts the run it shows and does nothing else, as in the main session: the view stays open, and on a finished agent `Esc` is a no-op. Leaving is navigation only: at an empty prompt, repeated `←` reaches `main` from any depth. Finished agents linger briefly before dropping out, and the view stays open through completion so you can read the final output. The transcript refreshes on `Ctrl+R` (the `app.session.rename` binding), when a run completes, and as messages and tool results land; live token-by-token output is not in this release. Notices, status lines and the footer update in place, so a `ctrl+o` expansion or a text selection survives them, and a model switch inside the child is picked up as it happens. If pi's live interactive instance cannot be captured, the conversation overlay opens instead.
- **Conversation viewer** — select any agent in `/agents` to open a live-scrolling overlay of its full conversation (auto-follows new content, scroll up to pause). Steer a running agent inline by pressing `Enter` to open a composer, typing, then `Enter` to send (`Esc` or an empty submit returns) — the message appears as a user message and redirects the agent after its current tool. Stop a still-running agent by pressing `x` (then `x` again to confirm) — both work for any running agent; they stay the human's path to the same stop a model reaches with `TaskStop`
- **Custom agent types** — define agents in `.pi/agents/<name>.md` or `.agents/agents/<name>.md` (project) or globally, with YAML frontmatter: custom system prompts, model selection, thinking levels, tool restrictions
- **Mid-run steering** — inject messages into running agents to redirect their work without restarting
- **Session resume** — message a finished agent with `SendMessage` to pick up where it left off, preserving full conversation context
- **Graceful turn limits** — agents get a "wrap up" warning before hard abort, producing clean partial results instead of cut-off output
- **Case-insensitive agent types** — `"explore"`, `"Explore"`, `"EXPLORE"` all work. Unknown types fall back to general-purpose with a note
- **Model pins resolve like `pi --model`** — partial ids and names, a `:thinking` suffix, gateway ids; a pin that cannot run is refused with pi's message instead of falling back
- **Forks** — `subagent_type: "fork"` forks the conversation into a sub-agent that knows what's been discussed and shares the parent's prompt cache (unless its rebuilt system prompt differs; see the fork paragraph under the `Agent` tool table)
- **Persistent agent memory** — three scopes (project, local, user) with automatic read-only fallback for agents without write tools
- **Git worktree isolation** — run agents in isolated repo copies; changes auto-committed to branches on completion
- **Skill preloading** — inject named skills into agent system prompts, discovered from `.pi/skills/`, `.agents/skills/`, and global locations (Pi-standard `<name>/SKILL.md` directory layout supported)
- **Tool denylist** — block specific tools via `disallowed_tools` frontmatter
- **Markdown completion notifications** — each background completion arrives as a markdown report; completions that settle within the same 200 ms window share one message (status line, agent ID, session file path, result body) in pi's standard extension-message box, rendered by pi's default custom-message component. The same text is what the parent model reads; delivery goes through pi's steering queue, so `steeringMode: "all"` delivers several completions in one turn
- **Event bus** — lifecycle events (`subagents:created`, `started`, `completed`, `failed`, `steered`, `compacted`) emitted via `pi.events`, enabling other extensions to react to sub-agent activity
- **Cross-extension RPC** — other pi extensions can spawn and stop subagents via the `pi.events` event bus (`subagents:rpc:ping`, `subagents:rpc:spawn`, `subagents:rpc:stop`). Standardized reply envelopes with protocol versioning. Emits `subagents:ready` on session start
- **Schedule subagents** — pass `schedule` to the `Agent` tool to fire on cron / interval / one-shot. Session-scoped jobs with PID-locked persistence; results land via the same steering-queue notification path as manual background completions; manage via `/agents → Scheduled jobs`
- **Settings-default resolution** — unpinned agent model, thinking, and scope resolve pi's settings as a fresh pi session would, never the parent session; project settings override global and parent CLI flags do not propagate
- **Agent profiles for the main session** — `/agent <type>` (or `/agent` for a picker, or `ctrl+space` to cycle) runs the main session as an agent config: its `model`, `thinking` and `scoped_models` apply in one step, a label on the prompt editor's top border names the active profile, and the pick survives quit/resume. In a child view the same command and key re-point the shown subagent. See [Agent Profiles](#agent-profiles)
- **Model scope enforcement** — opt-in validation that pinned subagent model choices stay within your pi `enabledModels` allowlist (sourced from `/scoped-models`, with both global and project-local pi settings honored). Frontmatter-pinned out-of-scope → warning + runs anyway (frontmatter authoritative). Toggle via `/agents → Settings → Scope models`

## Install

```bash
pi install npm:@cad0p/pi-subagents-tintinweb
```

Releases also land on the `next` tag, the unstable build from `main`: `pi install npm:@cad0p/pi-subagents-tintinweb@next`.

The footer line that counts pending background work is rendered by [`@cad0p/pi-background-work`](https://www.npmjs.com/package/@cad0p/pi-background-work), installed as its own pi package: `pi install npm:@cad0p/pi-background-work`, no tag (`latest` is `0.0.2`, the build that ships the footer extension). The provider that fills the segment comes from this extension, so the two have to match — a subagents build that predates the dependency registers no provider, and then there is no `⏳` footer segment and no pending count, silently, with no error. Everything else works either way. This extension depends on one exact version of the package because it imports the package's registration and listing functions at load and swallows their errors: a background-work version that changed that surface would break the extension or silently drop the provider instead of failing loudly. The pair is meant to move together, so a new background-work version needs a matching release of this extension tested against it. Copies of one version still share the registry on purpose (it lives on `globalThis` under `Symbol.for`), so the pin is about the imported surface, not about duplicates missing each other.

In [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 1.12:

```bash
pi-roam plugin install npm:@cad0p/pi-subagents-tintinweb
```

Then turn on **Subagents, as in the pi CLI** in Settings, under This Pi: [In Pi Roam](#in-pi-roam) says what that changes.

Or load directly for development:

```bash
pi -e ./src/index.ts
```

In the pi CLI, install only one subagents extension. Running this one alongside another (for example `pi-subagents` or `@tintinweb/pi-subagents`) is unsupported: they can register the same tool names and share process-wide state.

## Upgrading from 0.22.0

0.23.0 is the first official release since 0.22.0. What you must change:

1. **Update pi to 1.8.0 or newer**, before this package. After installing, restart pi once: a `/reload` from 0.22.0 loses the agents that are running.
2. **Use `SendMessage` and `ListAgents` where you named the old tools.** This goes for prompts, scripts and the `tools:` lists in agent files. `steer_subagent` becomes `SendMessage({ to, message })`, a finished agent is `SendMessage`d or shown by `ListAgents` instead of `get_subagent_result`, and `checkpoint` is gone: the agent reports with `SendMessage` to `@parent` or `main`.
3. **Add `prompt_mode: replace`** to an agent file whose text is meant to be the whole system prompt. Without it the text is added to pi's own prompt.
4. **Take removed keys out of agent files.** `isolated: true` becomes `extensions: false`, `skills: false` and `scoped_models: false`; `inherit_context` becomes a call with `subagent_type: "fork"`; `output_transcript` goes. And out of `subagents.json`: `widgetMode`, `fleetView`, `reportUsage`, `outputTranscript`, `toolDescriptionMode`.
5. **Check the models of your agents.** A `model:` that matches nothing, matches several providers or has no key stops the agent from starting — write `provider/model`. An agent without a `model:` starts on pi's default model and thinking level, no longer on the chat's.

In Pi Roam, two things differ from the pi CLI: a project's agent file that replaces the instructions, or leaves the steering rules out, runs only in a folder the pi CLI's own rule trusts; and leaving an extension out for one agent takes away only its tools, not what it adds to the instructions.

What behaves differently with nothing to change, and what is new, is at the top of [CHANGELOG.md](./CHANGELOG.md).

## In Pi Roam

The same package gives the agents of a Pi Roam chat the four tools of this page, `Agent`, `SendMessage`, `ListAgents` and `TaskStop`, with the same agent files and `subagents.json`. Each agent is a chat of its own that you can open, write to and stop, in Pi Roam's list of agents. While agents work, they stand above the chat's message box, each with a button that stops it; what else the chat waits for (a timer or a heartbeat of [pi-heartbeat](https://github.com/cad0p/pi-heartbeat)) stands there too.

- **One set at a time.** Pi Roam has subagents of its own, and an agent gets one or the other, never both, except for a moment while you switch. This package's tools are there only while those are off. They are on in a new Pi Roam: turn on **Subagents, as in the pi CLI** in Settings, under This Pi (the owners see it), and they go off. If you had switched them off already, this package's are on at once; agents may then still see Pi Roam's tools for changing that setting, until you turn off **Agents pick their own tools** on that page too. A workspace with a Subagents setting of its own keeps it. When you switch back, agents that are working finish without these tools and their results still arrive; scheduled jobs go on, so cancel those first.
- **Pi Roam 1.12 only.** The plugin holds parts of that version's engine. On another version it does nothing, and the same line in Settings says so; update the package then.
- **A project's agent files.** One that replaces the instructions agents work by (`prompt_mode: replace`), or leaves pi-steering out, runs once you trust the folder, as you do in the pi CLI with `/trust`. Pi Roam can't ask you, so until then the agent is told why it can't start. A folder with nothing in it that the pi CLI asks about, for example one that brings only `.pi/agents`, counts as trusted: the agent files of a repository you cloned then run without a question, as they do in the pi CLI ([#485](https://github.com/cad0p/pi-subagents-tintinweb/issues/485) is to close that in both).
- **`extensions` and `exclude_extensions`** in an agent file decide which tools the agent may call. What a plugin adds to its instructions, and the rules a plugin like pi-steering applies, stay.
- `persist_session` and `session_dir` do nothing there: Pi Roam keeps every agent's chat itself.
- **Agent files on the page.** Each profile in the list below the message box has an edit button, and the list ends with **New profile**. The page changes, makes, disables, deletes and resets agent files by the same rules as `/agents`. Its two tabs are the two places of a file: **Global** (`~/.pi/agent/agents/`) and **Project** (`.pi/agents/` in the chat's folder). A project's file replaces the global one whole; without one, the Project tab offers a copy. A save changes only the lines you changed, and nothing is written over a file that somebody else changed meanwhile. In a folder you don't trust yet, a file is saved but counts only once you do.
- **Another chat** is what another pi session is in the CLI: `ListAgents` names the chats this one may write to, and `SendMessage` reaches one with `session:<title or id>`. Pi Roam decides who may write to whom. These two are the only way: an agent isn't offered Pi Roam's own send, list and stop, so it stops only its own agents, as in the CLI. In the chat a sent message is a card with a link to where it went.

**bb:** not supported.

## Quick Start

The parent agent spawns sub-agents using the `Agent` tool:

```
Agent({
  subagent_type: "Explore",
  prompt: "Find all files that handle authentication",
  description: "Find auth files",
})
```

The call returns an agent ID immediately and the result arrives through the completion notification; `ListAgents` shows what is still running. Give the agent a readable `name` and address it by that name in `SendMessage` and `ListAgents`. Resume a completed agent by name or id to continue its work.

### Scheduling

Add a `schedule` field to register the agent to fire later instead of running now:

```
Agent({
  subagent_type: "Explore",
  prompt: "Look at recent commits and summarize what changed since last week",
  description: "Weekly commit review",
  schedule: "0 0 9 * * 1",   // 9am every Monday (6-field cron)
})
```

Schedule formats:

- **Cron** — 6-field (`second minute hour day-of-month month day-of-week`), e.g. `"0 0 9 * * 1"` for 9am every Monday, `"0 */15 * * * *"` for every 15 minutes.
- **Interval** — `"5m"`, `"1h"`, `"30s"`, `"2d"`. Fires repeatedly at that interval.
- **One-shot relative** — `"+10m"`, `"+2h"`, `"+1d"`. Fires once at that future time.
- **One-shot absolute** — full ISO timestamp, e.g. `"2026-12-25T09:00:00.000Z"`.

When a schedule fires, the spawn runs in background and its completion notification arrives in the conversation through the same steering-queue path as a manually-spawned background agent — your parent agent reasons about the result the same way.

Interval delays are capped by the JS timer ceiling (2,147,483,647 ms, ~24.8 days): longer intervals are rejected at creation, while a one-shot further out stays scheduled and arms at a later scheduler start once it falls within range.

Schedules are **session-scoped**: they reset on `/new` and restore on `/resume`. List and cancel via `/agents → Scheduled jobs` (creation is the `Agent` tool's job — there is no parallel manual-create wizard). Storage at `<cwd>/.pi/subagent-schedules/<sessionId>.json` with PID-based file locking for cross-instance safety. A job keeps the call's `cwd`, checked when it is scheduled and again at every fire. A fire that fails to spawn (a `cwd` that is gone or no longer trusted, an agent type or model pin that no longer resolves, a missing API key) keeps the job and sends the main session a `Scheduled agent "<name>" (job <id>) failed to spawn: …` message that starts a turn.

**Where a fire runs, and which checks see it.** Registering a schedule is an `Agent` call, so every check an ordinary launch meets runs then — agent type, `cwd`, worktree and trust rules, and any extension gate that refuses a launch by its folder. A fire is not a tool call: nothing asks an extension again, and the extension's own checks run instead (the agent type is resolved again, the stored `cwd` must still exist and still be trusted, the worktree switch is read at the fire). The other settings are frozen at registration — an agent's `max_turns` and thinking level are stored then and are what the fire uses. A job made before `cwd` was stored has none, and its agent starts in the session's folder exactly as before: it still runs, and the main session is told once per bound session, naming the job, the folder it started in and how to make it again with a folder.

Malformed store records are skipped rather than crashing the menu: a job whose shape is invalid (missing id, unknown agent type, unparseable cron) is hidden from the scheduler but kept verbatim in the store file, with a one-time warning naming the file and count. Fix such an entry by editing the file, or delete it to discard the job. Duplicate ids are kept too: the first record stays live and the shadowed duplicate is stored verbatim but never armed — deleting the id removes both records. Entries nested past a safe depth are dropped with a warning, and a non-array `jobs` container or non-object file is rewritten on the next change.

**Disable the feature entirely**: `/agents → Settings → Scheduling → disabled` removes `schedule` from the `Agent` tool spec (no LLM-context cost), hides the menu entry, and stops any active scheduler. The schema-level removal takes effect on the next pi session; the runtime kill is immediate. Re-enable from the same menu.

Restrictions:
- `schedule` cannot be combined with `subagent_type: "fork"` (no parent conversation exists at fire time). Schedules always create fresh agents.
- Scheduled fires bypass the `maxConcurrent` queue so a 5-minute interval cannot be deferred behind long-running manual agents.
- **Headless `pi -p` does not wait for background subagents** — the process exits at the parent settle and running children are aborted before their reports can be delivered. Tracked in [#35](https://github.com/cad0p/pi-subagents-tintinweb/issues/35).

## UI

Running subagents are listed in [FleetView](#fleetview) below the editor. Each row shows the agent's description, turns, tool uses, tokens, cost (when `showCost` is on), and elapsed time.

The token field is annotated with two optional signals inside parens:
- **`NN%`** — context-window utilization (color-coded: <70% dim, 70–85% warning, ≥85% error). Omitted when the model has no declared `contextWindow`, or briefly right after compaction.
- **`⇊N`** — number of times the session has compacted, when > 0. Stays dim; the percent's color carries urgency.

### FleetView

While subagents are running, a Claude Code-style navigable list renders **below** the editor. It is always on: there is no setting to hide it. The extension sets no footer status of its own; the footer segment comes from `@cad0p/pi-background-work`, installed next to this one, filled by a provider this extension supplies — the two have to match (see [Install](#install)). Unless the pair matches, FleetView still lists every agent — only pi's own footer line is absent:

```
  esc to interrupt · ← for agents · ↓ to manage

  ⏺ main
  ◯ general-purpose  Sleep then report 1                  ↻3 · 3 tool uses · 13.1k token · 11s
      ⎿  running command…
  ◯ general-purpose  Sleep then report 2                  waiting · 30s
  ◯ general-purpose  Sleep then report 3                  queued · turn 0
```

The list is ordered earliest-launched first. It shows running, waiting, and queued agents, and finished agents while they linger. A finished row shows its outcome (`stopped`, `interrupted`, `error`, and so on). A waiting row reads `waiting` with its figures and run clock and shows no wait details. A queued row reads `queued · turn N`; other agents that have not started yet stay hidden until they start. At most five agents show; the rest collapse into an overflow line such as `↓ 2 more (1 running, 1 finished)`, with zero counts omitted. At an **empty prompt**, press `↓` (or `←`) to move focus from the prompt into the list — the selected row is marked `⏺`, the rest `◯`. `↑`/`↓` move the selection, and the selection is the view: moving onto an agent row opens that agent's session in place (pi's transcript above, pi's editor below, pi's footer at the bottom), and moving back onto `main` closes it and returns to the main session. `Enter` re-affirms the row under the cursor; it is also the way in when pi's live interactive instance cannot be captured, where the conversation overlay opens instead. In the child view `Esc` interrupts the shown run — the transcript shows the abort as pi renders it in the main session (`Operation aborted`, or the tool's own error such as `Command aborted`), and the parent receives the same completion notification as any other end, flagged as stopped — and the view stays on that agent; on an already finished agent `Esc` does nothing, so its transcript stays up to read. `Esc` never leaves the view: `←` at an empty child prompt does. It goes back one level, from a top-level row straight to `main`, and does nothing on `main`; the child view's hint names it (`shift+↑↓ select · shift+→ nested · shift+← back to main · esc interrupts`). With a draft in the child editor the plain arrows stay the editor's (cursor and history); the `shift+arrows` — or whatever `fleetKeys` binds — navigate anyway, and each child keeps its own draft: text typed in one child's prompt is back when its row is re-opened and never carried to another session's prompt. A child's draft is dropped when its record is evicted and on `/reload`, the same baseline as the main prompt. After a child dialog has had the keys, the first `←` only returns focus to the list and the next one goes back. With no child view open, `Esc` (or `↑` above `main`) returns to the prompt. In the child editor, `Enter` steers the agent — type a message and `Enter` to send it — and it redirects the agent the same way the `SendMessage` tool does, except that the owner's line stays a plain user message with no sender frame; a finished nested child whose parent has ended is refused with a notice naming the parent, the one agent its resume belongs to. Built-in slash commands whose subject is the child's own session run there — `/session`, `/name`, `/copy`, `/hotkeys`, `/changelog`, `/debug`, and now `/thinking` and `/model` — while `!` bash mode, `/settings` and the session-replacing commands keep a notice naming the part that owns them (`/settings` lands in part 5) or the way back to main (`… act on the main session; press shift+← to go back to main`). The child view is not token-by-token, but it is live: `Ctrl+R` re-reads it, it refreshes when the run completes, and messages and tool results that land re-read it too. A model switch inside the child is picked up as it happens, and a notice or status line updates in place, so a `ctrl+o` expansion or a text selection survives it. Shift+tab cycles the shown child's thinking level, `ctrl+p`/`shift+ctrl+p` cycle its models (its own scope when it has one), `ctrl+l` or `/model` opens the model list, and `/thinking [level]` and `/model [provider/model]` apply to the child — pi's validation, "No API key" and the selectors' `ctrl+s` arms included, and those arms save the global default through pi's own settings manager, as on main. Because unpinned agents resolve pi's settings on every later spawn, the child view's Default model action — which writes pi's `defaultModel` and can extend `enabledModels` — now steers every later unpinned spawn, not only the child you picked it in. A pick also updates the record the next resume rebuilds from, so a settled agent can be retargeted from its view before it continues; other commands that would write a settled child still say to resume it first. Changing the model or thinking level in a finished child's view is written to that child's session file, as pi writes a `/model` on an idle main session, so the next resume continues on it, after a `/reload` too; a profile's scope applies on the next resume in the same process. A child extension's blocking dialog (`select`, `confirm`, `input`, `editor`, `custom`) parks on its row as `blocked · <title>` and opens on pi's own dialog stack while that row is open; the call's `timeout` and `signal` are honoured, and the dialog settles as cancelled when the view closes or the agent is stopped. In a host with no row a human can reach (`pi -p`, JSON, RPC) a child's dialog resolves immediately to pi's no-op value instead, so a run is never parked on an answer that cannot come. When pi's live interactive instance cannot be captured, the live conversation overlay opens instead. A viewer stays open when its agent finishes so you can read the final output, and finished agents linger in the list for a few seconds before dropping out — except a paused nested child, whose row stays until its parent resumes it or the eviction takes it. Typing anything at a non-empty prompt behaves normally — the list only captures arrow keys when the prompt is empty, the configured fleet keys excepted. Pressing `Enter` on a queued agent notifies `queued, not started yet`; on a stopped agent that never started, it notifies `stopped before it started`.

**Nested subagents** (a subagent spawned by another subagent) are rows under their parent, one indent level per depth and marked `↳`. They are collapsed by default: a parent with children shows `▸ N nested (x running, y waiting)` after its name, with zero counts omitted and queued and finished counted the same way. `→` on that row expands it (`▾`) and selects its first child; `→` on a child expands that level in turn. `←` on a child collapses its parent and selects it, `←` on a top-level row selects `main`, and `←` on `main` does nothing, so repeated `←` reaches `main` from any depth. `→` on a row with no children does nothing. `↑`/`↓` move through the visible rows only. A working child's activity line sits under the child, and a parent's activity line sits above its children. A finished parent whose child is still running stays in the list as context, with its own status. The overflow line counts the nested agents inside a collapsed parent that fall in the hidden range. Expanded state is kept per parent and forgotten once the parent leaves the list. A nested row opens the same in-place session view as any other row. `/agents` → Running agents lists every subagent in the same tree order, nested ones included.

Individual agent results render Claude Code-style in the conversation:

| State | Example |
|-------|---------|
| **Background** | `⎿ Running in background (ID: 56493b20-4d5d-4de)` |
| **Error** | `✗ ↻3 · 3 tool uses · 12.4k token (8%)` / `⎿ Error: timeout` |
| **Aborted** | `✗ ↻55≤50 · 55 tool uses · 102.3k token (95% · ⇊3)` / `⎿ Aborted (max turns exceeded)` |

The `Agent` tool row only ever launches a background run. Rows recorded before foreground mode was removed (`running`/`completed`/`steered`/`stopped`) replay through the error/aborted tail without a result body; completion notifications render their full report directly.

The child's pi session file is the run's transcript, and it is the only copy: every run writes one while it runs (see [Session Persistence](#session-persistence) for the format and for when it is deleted), and the spawn result and the completion notification name it as `Session:`. A spawn result reports pi's planned path, `Session: <path> (written with the child's first message)`, because it is built before that message; a queued spawn's result carries no line. The completion notification prints the line only once the file is on disk, so a run stopped before its first message reports none. The line is also omitted when the child has no file at all: a host session with no file of its own (`--no-session`, an in-memory SDK host) hands its children none. Nothing here changes retention: the file is deleted when the agent record is removed unless `persist_session: true`, and keeping a completed run off disk means no `persist_session: true` **and** none of `isolation: worktree` / `memory:`. Background agent completion notifications render as markdown reports inside pi's standard extension-message box (`[subagent-notification]` label):

```
**✓ Explore completed: Find auth files** · ↻3≤30 · 3 tool uses · 12.4k token · 4.1s

Agent: 56493b20-4d5d-4de
Session: /home/you/.pi/agent/sessions/-home-you-project/2026-12-09T10-22-41-0800_56493b20-4d5d-4de.jsonl

---

Found 5 files related to authentication:
- src/auth.ts
```

The header names the agent by its display name (its type string when the type is no longer registered), then the status word and the description. The notification report is markdown-wrapped child output with terminal control sequences (OSC/CSI escapes, CR, and invisible format characters) stripped from the header, metadata, and body, and unpaired UTF-16 surrogates replaced with U+FFFD (a removal can instead join a split pair back into its character; the result is always well-formed), before the notification is rendered or persisted; markdown structure and body text are otherwise unchanged. The LLM-facing tool text is sanitized per surface: `ListAgents` collapses each roster line's name, type, tool and last-report line through the single-line sanitizer (a name was validated to the charset at spawn, so it cannot carry a control byte), while the spawn and steer result texts — and a refusal's ids and reasons — stay raw; the spawn result (`Agent started in background.` / `Agent resumed in background.`, with its `Name:`, `Type:`, `Description:`, `Session:`, and queue-position lines) is returned raw as well. Per-invocation model name and invocation tags are display-only fields on the `Agent` stats line and in the conversation viewer, sanitized for display; they are not part of the tool result text (a configured agent type's default model does appear in the full `Agent` tool description, which lists each type with its model and tools). For an unpinned agent the `Agent` tool row no longer names a model at spawn time, because the settings winner is resolved asynchronously inside the spawn; the FleetView row and conversation viewer still show the effective model once the session exists.

Each completion is its own notification, delivered through pi's steering queue. To receive several completions in a single parent turn, set pi's `steeringMode: "all"` (pi's default `"one-at-a-time"` delivers one per turn).

## Default Agent Types

| Type | Tools | Model | Prompt Mode | Description |
|------|-------|-------|-------------|-------------|
| `general-purpose` | all 7 | settings default | `append` | pi's own system prompt, as the main session gets it — same rules, AGENTS.md / CLAUDE.md, project conventions |
| `Explore` | read, bash, grep, find, ls | settings default | `replace` (standalone) | Fast codebase exploration (read-only) — pin a fast model by overriding `Explore.md` |
| `Plan` | read, bash, grep, find, ls | settings default | `replace` (standalone) | Software architect for implementation planning (read-only) |

The `general-purpose` agent **inherits the parent's prompt** — it receives the parent's entire system prompt plus a sub-agent context bridge, so it follows the same rules the parent does. Explore and Plan use standalone prompts tailored to their read-only roles.

Default agents can be **ejected** (`/agents` → select agent → Eject) to export them as `.md` files for customization, **overridden** by creating a `.md` file with the same name (e.g. `.pi/agents/general-purpose.md`), or **disabled** per-project with `enabled: false` frontmatter. Disabling `general-purpose` also removes it as the implicit fallback: with `fallbackSubagent` unset, a call whose type is unknown, disabled or omitted is refused with an error naming the enabled types (see [Fallback agent](#persistent-settings)), rather than running a hybrid of the disabled file and the built-in tier. The agent generator (`/agents` → Create new agent → Generate) runs on `general-purpose` as well, so it refuses to start while that agent is disabled.

## Custom Agents

Define custom agent types by creating `.md` files. The filename becomes the agent type name. Any name is allowed — using a default agent's name overrides it.

Agents are discovered from three locations (higher priority wins):

| Priority | Location | Scope |
|----------|----------|-------|
| 1 (highest) | `.pi/agents/<name>.md` | Project — pi's config dir; authoritative, and where `/agents` writes |
| 2 | `.agents/agents/<name>.md` | Project — the shared cross-tool `.agents` workspace (same convention as `.agents/skills/`) |
| 3 | `$PI_CODING_AGENT_DIR/agents/<name>.md` (default `~/.pi/agent/agents/<name>.md`) | Global — available everywhere |

Project-level agents override global ones with the same name, so you can customize a global agent for a specific project. If both project locations define the same name, **`.pi/agents/` wins** — `.pi` stays the project authority; `.agents/agents/` is an additional read location for projects that keep their agent assets in the `.agents` workspace. The global location follows the upstream `PI_CODING_AGENT_DIR` env var — set it to relocate all pi-coding-agent state (agents, skills, settings) to a custom directory.

### Example: `.pi/agents/auditor.md`

```markdown
---
description: Security Code Reviewer
tools: read, grep, find, bash
model: anthropic/claude-opus-4-6
thinking: high
max_turns: 30
---

You are a security auditor. Review code for vulnerabilities including:
- Injection flaws (SQL, command, XSS)
- Authentication and authorization issues
- Sensitive data exposure
- Insecure configurations

Report findings with file paths, line numbers, severity, and remediation advice.
```

Then spawn it like any built-in type:

```
Agent({ subagent_type: "auditor", prompt: "Review the auth module", description: "Security audit" })
```

### Frontmatter Fields

All fields are optional — sensible defaults for everything.

| Field | Default | Description |
|-------|---------|-------------|
| `description` | filename | Agent description shown in tool listings |
| `display_name` | — | Display name for UI (e.g. FleetView, agent list) |
| `tools` | all 7 | Which tools the agent can call. Built-in names (`read, grep, …`), `*` / `all` (all built-ins), `none`, and `ext:<extension>` / `ext:<extension>/<tool>` selectors for extension tools. See [Tool & extension scoping](#tool--extension-scoping) below |
| `extensions` | `true` | Which extensions to load for the agent. `true` (all defaults), `false` (none), or an explicit list: `[mcp, "/abs/path.ts", "*"]`. See [Tool & extension scoping](#tool--extension-scoping) below |
| `exclude_extensions` | — | Extension denylist applied after `extensions:` — exclude wins. Plain names only (case-insensitive), no paths or `*`. Useful with `extensions: true` to drop one extension (e.g. `pi-notify`) |
| `skills` | `true` | Inherit skills from parent. Can be a comma-separated list of skill names to preload (see [Skill Preloading](#skill-preloading) for discovery locations) |
| `memory` | — | Persistent agent memory scope: `project`, `local`, or `user`. Auto-detects read-only agents |
| `disallowed_tools` | — | Comma-separated tools to deny even if extensions provide them |
| `isolation` | — | `worktree` runs the agent in an isolated git worktree. `off` (also `none` / `no` / `false`) refuses one even when the caller asks — frontmatter outranks tool-call params |
| `model` | pi settings default | `provider/modelId`, a bare id, or a partial name, resolved exactly like `pi --model` (fuzzy matching, `:thinking` suffix; an unknown id under a known provider runs as a custom id with pi's warning). Refused when it matches nothing, names an unknown provider, is ambiguous across providers, or its provider has no API key. Omit it to resolve pi's settings defaults as a fresh pi session would |
| `scoped_models` | pi settings scope | Child session's model scope: `inherit` (or omit; must stand alone) uses pi's merged `enabledModels` settings scope (a `fork` keeps the scope of the session it copies), `none` gives the child no scope, or a comma-separated list of model patterns replaces it with an explicit chain. Patterns mean exactly what they mean in pi's `enabledModels` / `--models`: `provider/modelId`, globs (`opencode-go*/deepseek-v4.1-flash`, `*sonnet*`) and `:thinking` suffixes (`:max`) all work, and each entry keeps its own level. Feeds `ctx.scopedModels` for in-session extensions — e.g. `pi-fallback-provider`'s automatic fallback after exhausted retries. Alias: `inherit_scoped_models`. See [Model Scope](#model-scope) |
| `thinking` | pi settings default | off, minimal, low, medium, high, xhigh, max — actual availability depends on your pi version and model; pi clamps unsupported levels down |
| `max_turns` | unlimited | Max agentic turns before graceful shutdown. `0` or omit for unlimited |
| `persist_session` | `false` | The pi CLI only: Pi Roam keeps every agent's chat and ignores this field. Keep this subagent's pi session file after it settles. Every run writes a session file while it runs (so a crashed run stays recoverable); without this flag the file is deleted when the agent record is removed — the `evictAfterMinutes` eviction or a session switch. This file is the run's transcript: the spawn result and the completion notification name it as `Session:`. See [Session Persistence](#session-persistence) |
| `session_dir` | parent session's dir | The pi CLI only: Pi Roam keeps every agent's chat itself and doesn't follow this field. Directory for this agent's pi session file (written during the run; retained after it only with `persist_session: true`). Omitted, the file goes in the parent session's directory (honours `--session-dir`, `PI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting, like the main session; a nested agent's spawner is its parent). Relative paths resolve from the agent's cwd before its own worktree isolation, never from that worktree, so the file survives its cleanup. A nested agent resolves from the root project its branch started in — never from an ancestor's worktree — so its file survives every worktree cleanup above it |
| `prompt_mode` | `append` | `append`: pi renders the agent's system prompt as it does the main session's — its own model, tools, rules, AGENTS.md / CLAUDE.md, APPEND_SYSTEM.md and skills, from the parent's prompt flags (`--system-prompt`, `--append-system-prompt`, `--no-context-files`, `--skill`, `--no-skills`) — and the body follows in the prompt's last section, so an agent on the parent's model and tools shares the parent's prompt prefix; the conversation viewer's header says `prompt: inherits parent` for it, when it fits. `replace`: body is the full system prompt (no AGENTS.md / CLAUDE.md, no pi tool list or rules) |
| `allowed_subagents` | — | Opt this agent into nested delegation: `all`, or a comma-separated list of agent types it may spawn. Omitted = no nested tools at all |
| `max_subagent_depth` | inherit | Per-agent nesting cap. Can only tighten the project's `maxSubagentDepth`, never raise it |
| `enabled` | `true` | Set to `false` to disable an agent (useful for hiding a default agent per-project) |

**Hermetic agents — the old `isolated: true` is gone.** That flag was removed (issue #177); write the fields above instead:

```yaml
extensions: false      # no extension/MCP tools
skills: false          # no skills loaded or preloaded
scoped_models: false   # no model scope
# and do not declare allowed_subagents — that leaves no nested delegation tools
```

That combination is exactly what `isolated: true` used to force: the agent keeps only the built-in tools listed in `tools:` (or all of them when it is omitted). Also drop any `ext:` entries from `tools:` and any `exclude_extensions:` — a hermetic agent loads no extension, so a leftover selector only warns `extension-error:…` on every spawn. A file that still sets `isolated:` loads without it and warns with this recipe; `strictAgentFiles` refuses the file instead (see **Strict agent files** below), and passing `isolated` to the `Agent` tool (or over RPC) is refused with the same recipe.

Frontmatter is authoritative. If an agent file sets `model`, `thinking`, `max_turns`, or `isolation`, those values are locked for that agent. `Agent` tool parameters only fill fields the agent config leaves unspecified. `model` and `thinking` are frontmatter-only — the `Agent` tool doesn't expose them. When an agent file leaves them unset, each spawn resolves pi's settings as a fresh pi session in the child config root would: the scope from `enabledModels`; the model from the saved default when it is in that scope, otherwise the first scoped entry, or — with no scope — pi's `defaultProvider`/`defaultModel` and built-in fallback chain; thinking from a scoped entry's `:thinking` suffix when the pivot supplies one, then pi's per-model override, `defaultThinkingLevel`, and `medium`, clamped to the model. Project `.pi/settings.json` overrides global settings, an isolated worktree reads its own copy, and the parent session's live model, thinking level, scope, and CLI flags never propagate — the one exception is a fork (`subagent_type: "fork"`), which takes the parent's live selection and prompt because its request has to repeat the parent's bytes. Settings are re-read from disk for every spawn, so two spawns in one session can legitimately differ after a settings edit. A resume — `SendMessage`, a nested parent's resume, after `/reload` or a crash — continues on the model and thinking level the child's session last ran with, as pi does when a session is continued, including an account the fallback provider rotated to and a pinned agent's run that switched; its scope stays the one it was spawned with or last given by `/agent`. When that model can no longer be used, pi's fallback picks the settings default, and a warning naming both is shown and added to the `SendMessage` result.

A key this extension doesn't read (a typo, or a field from another tool such as `run_in_background`, `join_mode`, or `name:`) is a silent no-op in the field-by-field parser, so it is reported once per file per key at load — same warning channel as a malformed file — instead of being dropped quietly. A file whose frontmatter cannot be parsed is skipped with a warning naming the path (and, when it was overriding another agent, the file that now wins); `strictAgentFiles` turns that skip into a startup failure.

**`model:` resolves like `pi --model`.** pi's own resolver matches the pin, so an agent file accepts exactly what `pi --model` accepts: an exact `provider/id`, a bare id, a partial id or name under a provider, and a `:level` suffix, which sets the thinking level unless `thinking:` is set (as `--thinking` beats a suffix). An unknown id under a known provider runs as a custom id with pi's warning. pi treats `provider/rest` as a hint: when the named provider lacks the model but another provider carries the whole text as its literal id — a gateway such as openrouter's `anthropic/claude-haiku-4.5` — and is the only such provider with a key, the pin runs there, and `/agents` shows it as `(→ openrouter/anthropic/claude-haiku-4.5)`; write the provider's own id to stay on it. A pin that matches nothing, names an unknown provider, matches several providers that auth cannot separate, or names a provider with no API key refuses the spawn with pi's message; there is no fallback to the settings default.

### Tool & extension scoping

`extensions:` decides **which extensions load**, `tools:` decides **which tools surface to the LLM**. They compose:

```yaml
# Default (both omitted): all extensions load, all 7 built-ins surface

tools: read, grep, find           # narrow to listed built-ins; extensions still load
tools: "*"                        # all 7 built-ins (alias: `all`)
tools: none                       # zero built-ins (alias: `""`)
tools: "*, ext:mcp/search"        # built-ins plus one extension tool

extensions: false                 # no extensions load
extensions: [mcp]                 # only mcp loads
extensions: [builtin:mcp, builtin:codemode]  # pi's built-in MCP + codemode
extensions: ["*", "/abs/foo.ts"]  # all defaults plus one path-loaded extension

exclude_extensions: pi-notify     # everything except pi-notify (with extensions: true)
exclude_extensions: builtin:mcp   # everything except pi's built-in MCP

# Specialist: load one extension, expose only one of its tools, keep built-ins
extensions: [mcp]
tools: "*, ext:mcp/search"

# Hermetic (replaces the removed `isolated: true`): built-ins only
extensions: false
skills: false
scoped_models: false
```

A few rules the examples don't make obvious:

- `extensions:` is the sole loading authority. `ext:foo` in `tools:` narrows what surfaces; it can't load `foo` on its own. Mismatches fire `extension-error:…` warnings.
- Any `ext:` entry flips extension tools to an explicit allowlist — unnamed extensions still load (handlers fire) but expose no tools. So `tools: "*, ext:mcp/search"` exposes only `search` from `mcp`, nothing from any other extension.
- Extension names match case-insensitively (`[Mcp]` = `[mcp]`); tool names in `ext:foo/bar` stay case-sensitive.
- pi's built-in extensions (`builtin:mcp`, `builtin:codemode`, `builtin:tool-search`) load in subagents as they do in the main session, so with `extensions: true` **every subagent starts its own set of `mcp.json` servers**. Address them by the full `builtin:` name — bare `[mcp]` matches a third-party extension named `mcp`, not the built-in — and narrow their tools with `ext:builtin:mcp/<tool>`. MCP tools are reached through codemode (or `tool_search` for `deferred` servers), so an `ext:` allowlist must name that bridge too, as pi's `--tools read,codemode,'mcp__*'` does: `tools: "read, ext:builtin:codemode, ext:builtin:mcp/mcp__radius__search"`. Opt out per agent with `exclude_extensions: builtin:mcp`, or everywhere with `-builtin:mcp` in pi's `extensions` setting; starting pi with `--no-mcp` keeps MCP out of subagents too, and `--no-extensions` keeps all three built-ins out. MCP tools stay undeclared until codemode or `tool_search` reaches them, as in the main session, and a codemode script can only call tools inside the agent's scope. `codemode` and `tool_search` themselves are `defaultActive: false` in pi: listing `builtin:codemode` under `extensions:` loads the extension but leaves the tool dormant unless the parent session has it active or the agent names it (`tools: "read, ext:builtin:codemode"`).
- Subagents inherit the parent session's **project trust**: in a project you did not trust, a subagent loads none of its `.pi` extensions or settings and never starts the servers in its `.pi/mcp.json`. A subagent spawned into another directory (`Agent` tool `cwd`) runs as if pi had started there: that directory's extensions, settings, skills, MCP servers, AGENTS.md and agent files. It is allowed only where pi would trust the directory without asking (`--approve`/`--no-approve`, a saved `/trust` decision for it or a parent folder, no project files that need trust, or `defaultProjectTrust: "always"`); anywhere else the spawn is refused, and every resume checks again. Unlike a pi session started there, the check does not ask extensions through pi's `project_trust` event, because it runs before any session exists in that directory: an extension that would refuse the directory does not refuse the spawn, so keep such a directory out with a saved "no" decision (`/trust`) or `--no-approve`.
- An append-mode agent's prompt is rendered by pi for the agent's own session, so its `<model>`, `<tools>` and `<codemode>` sections name the agent's own model and tools: a subagent on another model is not told it runs the parent's, and one without codemode, `tool_search` or the spawn tools is not told it has them.
- An installed **package** extension matches by its package short name (`@scope/pi-subagents` → `[pi-subagents]`), in addition to its path-derived name (a package whose entry is `src/index.ts` also answers to `[src]`). Prefer the package name — the path-derived one is incidental.
- Plain `tools:` typos fail loudly: `tools: reed, grep` fires `tools-error:…` instead of silently producing an under-tooled agent.
- `exclude_extensions:` wins over `extensions:` and over `ext:` selectors — an excluded extension never loads and a `tools: ext:` entry can't pull it back. Plain names only (no paths, no `*`); a name matching nothing fires an `extension-error:…` warning.
- `exclude_extensions:` is **not a sandbox**: excluded extensions' factory code still executes once during loading. Exclusion suppresses their tools and their bound lifecycle hooks (`pi.on` handlers like `session_start` only fire for extensions bound to the session), but not other load-time side effects — a factory that subscribes directly to the shared `pi.events` bus stays live. Don't rely on it to contain an untrusted extension.
- Subagents follow the parent's CLI extension flags (#92). A child loads the parent's `-e` extensions. Under the parent's `--no-extensions` (`-ne`) it loads only those `-e` paths, not the discovered set. `extensions: false` on an agent opts out of both. The agent's own `extensions:` paths are added to the parent's `-e` paths.
- A discovered copy of an extension that the parent loaded with `-e` is dropped in the child in favor of the `-e` copy. This is the fork's rule, not pi's: pi dedupes by realpath only. The match is by canonical name, so an unrelated extension with the same path-derived name (for example another `src/index.ts`) can be dropped too.
- Under the parent's `-ne`, an allowlisted discovered extension no longer loads in children. Name it with a parent `-e` path instead.
- The parent's flags (`-e`, `-ne`, `--no-mcp`) come from the pi process argv, read once at load with pi's own parser (a flag after `--` is a message, not a flag). The host process must be pi's CLI: an SDK embedder must not put pi flags in its own argv, or its children inherit them.
- Each child resolves the parent's `-e` sources again per spawn. `npm:` sources cost an existence check and a version check, and unpinned `git:` sources refresh on every spawn. Pi's resolution is unchanged.
- `--no-extensions` keeps all three built-ins out of subagents, even when the parent passed `-e builtin:X`.
- Array and string forms are equivalent: `[a, b]` == `"a, b"`.

## Tools

### `Agent`

Launch a sub-agent.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prompt` | string | yes | The task for the agent |
| `description` | string | yes | Short 3-5 word summary (shown in UI) |
| `name` | string | no | Readable name: 1-64 letters, digits, `_` or `-`; reserved (`main`, `user`, `system`, `team-lead`) and id-shaped names are refused, and a live holder's name is refused with the holder named. The name becomes the child's pi session name and addresses it in `SendMessage` and `ListAgents` |
| `subagent_type` | string | yes | Agent type (built-in or custom). `"fork"` forks this conversation into the agent: pi copies the parent's session branch up to the spawn call, so the child runs the parent's model, thinking level, system prompt, tools and extension selection, its first request repeats the parent's prefix byte for byte (provider cache hit) unless the child's rebuilt system prompt differs (see the fork paragraph under the table), and it sees the tool calls and results, not a summary. The child carries its own identity in its first user message; its view starts at the fork point, `/export` shows the whole file including the copied prefix, and a resume reloads fork mode from the marker the child recorded. `fork` is reserved: an agent file named `fork` is skipped with a warning |
| `max_turns` | number | no | Max agentic turns. Omit for the agent's own limit |
| `isolation` | `"worktree"` or `"off"` | no | `worktree` runs in an isolated git worktree; `off` declines one (the default) |
| `cwd` | string | no | Directory to run the agent in, as if pi had started there: its tools, config, AGENTS.md and agent files are that directory's. A relative path resolves from the calling session's directory. Refused for a directory pi would not trust without asking, for the caller's own directory, with `isolation: "worktree"` (from the call or the agent file) and with a fork. The agent's own type and its file's relative `extensions:`/`session_dir` paths still resolve where the call was made; the agents it starts come from the target |

The main session and every subagent that may spawn declare the same `Agent`, `ListAgents`, `SendMessage` and `TaskStop` — one definition, one schema, one description — so a fork that keeps the parent's prefix can reuse its cache. That parity is about the four definitions, not the whole list: a child's built-ins and extensions still follow its agent config. Depth, allowed types, ownership and `schedule` are refused inside the call, never by a different definition: `schedule` is declared on both surfaces and a subagent answers that scheduling is available only from the main session. Every child gets `ListAgents` and `SendMessage`; a child at the depth cap, or one that never set `allowed_subagents`, gets only those two. A fork of a parent that carries the spawn pair declares all four — it may start other agent types, with the parent's `allowed_subagents`, but never another fork — so its tool block stays the parent's and its cache prefix holds. A fork is refused with `schedule`, with `isolation: "worktree"`, with any `cwd`, at the depth cap, and from inside another fork, and the refusal names each reason. The refusal also covers a fork whose tool block would differ from the parent's — a tool missing, added or in another order; an in-memory parent (`--no-session`) has no file to fork and is refused as well. The system prompt is not compared before the run: the child's own `before_agent_start` handlers run after that point, so a prompt an extension edits there would read as a difference pi never sends. A real difference costs a cache miss on the child's first request where the model has pi collapse the system messages into the head (no mid-conversation system messages), which the main session can show (below); a model that keeps them gets pi's patch after the copied prefix, which stays cached. A child on a different model than the copy — a `model:` pin, or an unpinned fork whose restore fell back — skips the tool check, since a cache is keyed per model and could buy nothing, and an unpinned one warns in the TUI — a notification naming both models — that its prefix's cache cannot be hit. A child started with `cwd` declares the same four definitions, except that its `Agent` description lists the target's agent types, the ones it can start.

With pi's `notices.cacheMisses` on in the main session (`/settings`, off by default), a live subagent's cache miss is shown there too, as a TUI warning naming the agent — `Cache miss in agent reviewer: 45k tokens re-billed (~$0.12)` — at pi's own threshold (20k tokens or $0.10) and with pi's cause (`after model switch`, `after 7m idle`) when it names one. The cost is left out under $0.01, as in pi's own notice. The forwarded copy never enters the main model's context. pi's own notice stays in the child's transcript, shown in the child view opened from its row in the running-agents list under the editor; the `/agents` conversation overlay does not draw pi notices.

Press ctrl+o to show the initial prompt in the tool row (the collapsed row shows only the type and description).

### `ListAgents`

List every agent in this process with its name, id, owner, type, status, elapsed time, current tool and last report line. Takes no parameters. The `Type` field is the type id a caller passes back as `subagent_type`, not the type's display name. The roster covers nested children too, names each owner by the address a caller can copy into `SendMessage`, and orders records newest-launched first. An empty roster reads `No agents in this process.` One line per agent:

```
Name: audit | Id: 1a2b3c4d-5e6f-789a-bcde-000000000001 | Owner: main | Type: proof-idle | Status: running | Elapsed: 12.3s (running) | Tool: bash | Last: reading src/index.ts
```

`Last` is what the agent said last — the final assistant line with the worktree note stripped, else its error, else its description — reduced to one line of at most 160 characters.

After the agent lines, a blank line and a peers block list the other pi sessions on this machine that can be messaged:

```
Other pi sessions (message one: SendMessage({ to: "reviewer" }) or { to: "session:01a251f9-21c1" }):
Name: reviewer | Session: 01a251f9-21c1 | Cwd: /home/pier/x | Started: 720.0s ago
```

The session id is the shortest prefix that is unique among the reachable peers — a session id's first characters are a time bucket, so a fixed eight-character id is not an address. The name is the one the session set with `/name`; a frame from it carries that name reduced to `[A-Za-z0-9_-]`. The address to copy is the name or `session:<id>`: the prefix is a convenience, the full id always resolves. One line each for the states with no peers: `No other pi session is reachable on this machine.`, `Peer messaging is off in this session (peerMessaging).`, `Peer messaging is unsupported on this platform.` and `Peer messaging could not start: <reason>.`. An endpoint shadowed by a newer process on the same session file reads `Superseded by pid <n>.` with no name, and a peer whose metadata never parsed is listed by its prefix with `Metadata unreadable; address it as session:<prefix>.`

### `SendMessage`

Send a message to any agent in this process: by name, id, unique id prefix of at least 4 characters (a miss on a shorter query says so), `@parent` (the agent that spawned you), `main` (the main session), or a wildcard such as `*` or `voice-*`. Any agent may steer any other running or queued agent, nested children included. Resuming a finished agent stays with its owner — main for a top-level record, the parent agent for a nested one — and anyone else gets a refusal naming the owner, so it can ask the owner instead. The human at a UI surface takes the same resume as any other caller, with one exception: a nested child whose parent has ended is not resumed there either, because a child never runs while its parent is finished, and the notice names the parent to resume instead. Results always go to the owner.

Every child needs this tool: the run cap's steer and the notice that follows its interrupt both ask the child to report to its owner with `SendMessage`, which is how a run reports without ending. One path serves every case: a running agent gets it as a steer (it interrupts after the current tool execution); a queued agent gets it once it starts; a finished agent is reopened from its session file and resumed with the message and a fresh `max_turns` budget. A message held while a `/reload` hand-over or teardown is in flight is delivered when it ends. An agent stopped with its parent, or still settling, refuses the message; send again in a moment. The result says which case applied (sent, queued, resumed, held, or refused).

A wildcard reaches running and queued agents only, never the sender itself, and never reopens a finished one: a target that settles between the roster snapshot and the delivery answers `it finished before the message arrived`. `*` reaches unnamed agents too; any other pattern matches names only, case-insensitively, where `*` matches any run of characters. A wildcard that matches nothing is refused, naming who is running and queued. A subagent's message to `main` always asks for a turn: it starts one when main is idle and steers into the running turn when main is mid-turn, so a message that arrives between two of main's turns is not left unread.

Names are process-local and unique case-insensitively over every record the manager holds, draining pools included. A name is freed when its record is evicted (or by the session switch that clears finished records), and the child session keeps its own file. The name is written as the child's pi session name, so `/sessions` lists it; a `/name` typed inside the child changes the display name and never the address.

A session address reaches another pi session. Write `session:<name or id>` to force the other session's namespace, or a bare name, id or unique prefix to let this process resolve first: an agent here wins a bare address, and `session:` is the escape. A session address is delivered to that session's main session, never to an agent inside it — message the session and let its model route. Any agent in this process may send to a peer, and the frame names it. A peer accepts only from the same uid, and a session that is not listening for cross-session messages refuses locally without opening a connection. A peer named `main` is not addressable by that name and its frames read `from="session-main"`, because nothing reserves a session name and the owner's sender value is `main`.

A message between agents is attributed. `SendMessage` (the top-level tool, a nested agent's twin, and the RPC `subagents:rpc:steer`) delivers a `pi-subagents-message` custom message whose content is a `<cross-session-message from="main">…</cross-session-message>` frame, or one naming the sending agent by its short id in `from-id`, after its name in `from` when it has one (`from="worker" from-id="4d602738"`, or `from-id="4d602738"` alone), so a search of a session file for the id finds the agent's messages next to its spawn and its notifications. A cross-process frame carries two other attributes — `from-session`, the sender's full session id, and `from-agent` when a subagent sent it. pi's transcript draws it in pi's custom-message box labelled `[Message from <sender>]` (`[Message from worker · 4d602738]` for a named agent, `[Message from 4d602738]` for an unnamed one), with the body rendered as markdown and the frame tags left out (the content the model reads keeps them), the fork's conversation overlay labels it the same way, and a resume opens its prompt on the same frame, ahead of the interruption or paused-children note. What the owner types into a child — the child view's editor, the `/agents` viewer's composer, a FleetView steer — stays a plain user message with no frame.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `to` | string | yes | A name, an id, a unique id prefix of at least 4 characters, `"@parent"`, `"main"`, a wildcard such as `"*"` or `"voice-*"` (running and queued agents only), or `"session:<name or id>"` for another pi session on this machine |
| `message` | string | yes | Message to deliver to the agent |

The message shows as a one-line preview in the tool row; press ctrl+o to expand the full text.

### Cross-session messaging

Each root pi session binds one endpoint: a Unix stream socket plus a metadata file with the session id, name, cwd and pid, under `$PI_AGENTS_DIR` when set, else `$XDG_RUNTIME_DIR/pi-agents`, else `<agent dir>/peers`. The directory is created `0700`, the socket `0600` and the metadata `0600`; a session that loads this extension as a subagent does not bind a second one. Discovery is a directory read, a metadata read and a `connect` probe — never a pid check — so a session that exited disappears from the roster at the next probe, and its files are swept by a later one after a five-second grace. The sweep only ever unlinks inside that directory, and the recorded socket only when it is the metadata's sibling.

Only a message crosses the socket: there is no verb to spawn, stop or steer an agent in another session, and `TaskStop` and resume stay local. A frame is capped at 64 KiB, a sender at 30 frames a minute, a listener at 8 concurrent inbound connections, and a silent peer times out after 3 seconds. Frames are accepted from the same uid only — the `0700` directory is what enforces it, since a `connect` needs search permission — and the body is re-framed locally, so it can never forge an attribute or a tag. Windows is unsupported: the permission model that makes same-uid trust mean something does not hold there, so no listener starts and a session address is refused by name rather than silently.

An idle peer starts a turn on an accepted frame; a busy peer takes it as a steer into the running turn. Two gaps are accepted and stated: a `SIGKILL`ed peer keeps its files until the sweep, and a `SIGSTOP`ped one still accepts the connection while nothing reads it, so the sender waits out the 3-second timeout.

**Peer messaging** (`peerMessaging`, default `true`): the master switch. Off means no socket, no peers block, and a local refusal for a session address, whatever `peerInbound` says.

**Inbound policy** (`peerInbound`, default `"accept"`): what this session does with a frame another session sends it. `accept` starts a turn in an idle session and steers a busy one; `hold` parks the frame so it is read at the next turn boundary (there is no queue and no expiry of ours); `refuse` delivers nothing and answers the sender with the policy named. Read once at session start, so an edit applies at the next start.

### `TaskStop`

Stop one agent in your own subtree: an agent you spawned, or any agent below it. The main session may stop any agent, a nested grandchild included; a subagent may stop only the agents on its own `parentAgentId` chain, so a sibling or a peer is refused with its owner named, and nothing is stopped. `task_id` takes a name, an exact id or a unique id prefix of at least 4 characters (a miss on a shorter query says so); `ListAgents` shows what to pass. Calling it on yourself is refused. The stop is exactly the one the FleetView row's `x` and the child view's `Esc` perform, so the stopped agent's own children are stopped with it.

The stop is accepted, not ended: the call returns as soon as the manager has taken it, while the run is still unwinding, so the result says the stop was accepted. A target that already settled answers with its status instead. A queued agent is a valid target: it leaves the queue and is reported stopped without ever starting.

The agent's owner receives the stopped notification it receives for any stop — `✗ <type> stopped: <description>` with the partial result and the incomplete-output note — and the caller reads its own tool result.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task_id` | string | yes | A name, an exact id, or a unique id prefix of at least 4 characters |

## Commands

| Command | Description |
|---------|-------------|
| `/agents` | Interactive agent management menu |
| `/agent [type]` | Run the main session (or, in a child view, the shown subagent) as an agent profile — see [Agent Profiles](#agent-profiles) |

The `/agents` command opens an interactive menu:

```
Running agents (2) — 1 running, 1 done     ← only shown when agents exist
Agent types (6)                             ← unified list: defaults + custom
Create new agent                            ← manual wizard or AI-generated
Settings                                    ← concurrency, turns, scheduling, failure preview, …
```

- **Running agents** — select one to open its live conversation viewer. Press `Enter` to open the steering composer, then `Enter` again to send a message (a running agent is redirected, a finished one is resumed; same mechanism as the `SendMessage` tool; `Esc` or an empty submit returns; a nested child whose parent has ended is refused, with a notice naming that parent), or press `x` (then `x` again to confirm) to stop/abort it. A stopped agent reports its partial output flagged as incomplete, not as a completion.
- **Agent types** — unified list with source indicators: `•` (project), `◦` (global), `✕` (disabled). Each row shows the agent's model, and the highlighted agent's full description appears below the list. The model column reads `settings default` for an unpinned agent, `(unavailable)` when a configured model can't be resolved, `(no API key)` when its provider has no credentials, `(custom id)` for pi's custom-id fallback, and shows `(→ provider/id)` when it resolves to a different provider than configured. Select an agent to manage it:
  - **Default agents** (no override): Eject (export as `.md`), Disable
  - **Default agents** (ejected/overridden): Edit, Disable, Reset to default, Delete
  - **Custom agents**: Edit, Disable, Delete
  - **Disabled agents**: Enable, Edit, Delete
- **Eject** — writes the embedded default config as a `.md` file to project or personal location, so you can customize it
- **Disable/Enable** — toggle agent availability. Disabled agents stay visible in the list (marked `✕`) and can be re-enabled
- **Create new agent** — choose project/personal location, then manual wizard (step-by-step prompts for name, tools, model, thinking, system prompt) or AI-generated (describe what the agent should do and a sub-agent writes the `.md` file). Any name is allowed, including default agent names (overrides them)
- **Settings** — runtime tuning for max concurrency, default max turns, grace turns, scheduling, scope models, failure preview max chars, and disable defaults

## Graceful Max Turns

Instead of hard-aborting at the turn limit, agents get a graceful shutdown:

1. At `max_turns` — steering message: *"Wrap up immediately — provide your final answer now."*
2. Up to 5 grace turns to finish cleanly
3. Hard abort only after the grace period

An agent whose turn at the limit is its answer is done: it isn't asked for another one. In the CLI the limit also ends an agent that waits for a timer or a child.

| Status | Meaning | Icon |
|--------|---------|------|
| `completed` | Finished naturally | `✓` green |
| `steered` | Hit limit, wrapped up in time | `✓` yellow |
| `aborted` | Grace period exceeded | `✗` red |
| `stopped` | A deliberate stop | `■` dim |
| `stopped` (paused) | A nested child whose parent's run ended; only that parent can continue it with `SendMessage`. The status stays `stopped`; the label comes from the pause | `■` yellow |
| `interrupted` | A crash, or pi shutting down, cut the run short; rebuilt from the session file at the next startup or resume. Resumable with `SendMessage`. Shows no spend until it is resumed — on resume its cost and tokens become the session file's total | `✗` red |

## Run Cap

`max_turns` cannot bound time: an agent waiting on a timer or a child costs no turns. So every agent lifecycle (from the moment it leaves the spawn queue, and again from every resume) carries a `maxBackgroundWait`-minute reporting interval of wall time, working, waiting and queued at the gate alike. The value comes from your `background-work.json` (`<cwd>/.pi/background-work.json`, then `~/.pi/agent/background-work.json`; default `30`, fractions allowed), read at spawn and at resume. The interval is a reporting cadence, not a stop: it asks the agent to report to its owner, and the run continues.

1. Two minutes before the interval's boundary (half the cap when it is under 3 minutes) the agent is steered to send its report to `@parent` with `SendMessage`. A steer sent while a tool runs is read at the run's next loop poll; nothing is aborted and nothing is held.
2. One minute later (three quarters of the cap under 3 minutes), if no report reached its owner since that steer, the tool in flight is interrupted — the same `session.abort()` a stop uses — and a notice telling it to report follows the abort, with the command not to be restarted. An idle agent gets the notice alone.
3. Nothing about either stage settles the record or writes a status: the run continues, and the next interval is anchored one cap after the closed boundary.

The result is the last text the child produced when its run resolved; a rejected run writes none. This release writes no time note: a run the interval steered reads the status its own settle wrote, and its notification carries no *time limit* wording. The strings remain for a record an older release ended at the cap, and only while that record is in memory — the ledger persists neither `limitReason` nor `timeLimit`, so a record rebuilt from a session file reads the plain wording. A resume starts a fresh interval. A paused nested child has no interval and costs nothing: its timers are cleared when its parent's end pauses it, and the fresh interval starts when its parent continues it.

What ends a run is what ended it before, minus the cap: `max_turns` (with its grace turns), `TaskStop`, the owner's stop, and a parent's end pausing a nested child. A run that never reports is not stopped by the interval: it is interrupted once per interval, and the owner sees the elapsed time and the last report line in `ListAgents`.

**In Pi Roam** the same holds, with the same file, times and words: from the message that starts an agent, or wakes a finished one, until it has reported to its owner, also over a restart. There only the tool in flight is cut, not the run, and the notice takes the place of the first text when that wasn't read yet. A call that waits for your approval is left alone.

**In Pi Roam an agent's question to you doesn't hold it up**, where the host tells the engine which questions are open. An agent with nothing else to do reports to its owner, with a line that a question to you is open, and stays in the list as running. Your answer wakes it, and what it does with the answer is a second report. `TaskStop` takes its open questions back.

Why 30 minutes: pi keeps an idle session's prompt cache warm for 30 minutes after its last real request (`MAX_IDLE_WARMING_AGE_MS`, pi 1.4.0 `dist/core/cache-warmer.js`). The parent's last request is at or after the spawn, so a report by 30:00 reaches the parent while its cache is still warm.

## Concurrency

Background agents are subject to a configurable concurrency limit (default: 4). Excess agents are automatically queued and start as running agents complete. FleetView lists each queued agent as a `queued · turn N` row.

The limit counts running turns, nested children included: a child takes a slot when it starts, like any other agent, and queues behind a full pool. A parent waiting on a child or a timer holds no slot, because it ends its turn and is woken with the result. A woken or resumed agent (a timer, a nested result, a `SendMessage` to a finished agent) takes a slot when its next provider request is sent, and shows as queued until one is free. Scheduled fires still start immediately and can exceed the limit.

## Session Persistence

Every subagent run is written to a normal pi session file while it runs — default agents included — so a crashed, killed, or interrupted run leaves a transcript pi's `/resume` can recover. The child's session header records the parent session file as `parentSession`, so subagent sessions nest under the run that spawned them in pi's `/resume` picker. A worktree-isolated child records its worktree as its cwd, so under a custom session directory (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting) it shows only in `/resume`'s all-sessions scope ([#88](https://github.com/cad0p/pi-subagents-tintinweb/issues/88)).

Every subagent session also records its own role, as a `subagents:role` custom entry — on a spawn, its first entry after the header; a resumed one, or one a fork copied into the child, may come later. It is the child's own statement that it is a subagent, so an extension can tell a subagent from a top-level session without inferring the role from its host (`ctx.mode` is a host mode) or from the header, whose `parentSession` `/fork` and `/clone` write too. The payload:

```json
{ "v": 1, "role": "subagent", "id": "a1b2c3d4e5f6", "name": "audit", "type": "Explore", "depth": 1 }
```

`id` and `name` are absent for a direct `runAgent` caller that assigns no agent id, and `name` also for an unnamed agent; `parentAgentId` appears at depth 2 and below and names the spawning **agent** — the parent's conversation is still the header's `parentSession`. `depth` is absent on a nested run recovered from a ledger written before the field: nobody recorded it, and recovery treats that run as at the branch cap for its tool gate, not as a depth-1 run — a top-level run records `1`. It is one entry per agent: a resumed child keeps the one it has, and a child written by an older build gains one on its next resume. Readers take the **last** `subagents:role` entry, because a fork copies its parent's entry and the child's own follows. The entry never enters the model's context and is not rendered in a transcript (`/export` lists it as a settings row); an in-memory child holds it without a file and loses it with the process. A forked child records one `subagents:fork` entry beside it, naming the parent's file and the fork point: the child view starts after it, and a reopen reads it to stay in fork mode (no append-mode prompt override, no tool list — pi restores the loadout from the copied transcript). A policy extension that used to parse `<active_agent>` out of a subagent's system prompt should read the role entry instead, because a fork's system prompt is the parent's.

Retention is decided when the run settles, not when the session is created:

| `persist_session` | Behavior |
|---|---|
| `false` (default) | The session file is deleted when the agent record is removed: the `evictAfterMinutes` eviction after completion (default 60 minutes), `clearCompleted()` on session switch, or a clean shutdown once the run has settled. Until then the completed record can still be resumed through `SendMessage`, which is why the file outlives the run itself. |
| `true` | The session file is kept indefinitely. |

**Crash recovery.** Each spawn, resume and settle is recorded as a `subagents:record` entry in the spawner's session file. On a startup or resume of that session, a run whose record never settled and whose owner process is gone is rebuilt as `interrupted` and reported once, in one notification. The notification takes a turn while the run has been interrupted at most `maxCrashRecoveries` times in a row (`background-work.json`, default `1`); beyond that it says *interrupted twice by a crash; ask the user before resuming* and takes no turn. The policy is the receiver's: main's project for main's notification, and the parent's folder for what a parent's resume is told about its nested runs (a crashed child's notice, a run the quit stopped before its transcript was saved), never main's folder and never the directory the child was sent into with `cwd` ([#371](https://github.com/cad0p/pi-subagents-tintinweb/issues/371)). An `interrupted` run is resumable with `SendMessage`; when a message caused the resume, the prompt opens with the sender's `<cross-session-message>` frame, then a note naming what cut it short, giving the child's last saved activity (or that the time is unknown) and warning that a command may have been killed midway. A recovered run whose session file is missing or unreadable is still reported, with its cause and that file's path, but it is offered no resume and takes no turn of its own: nothing can continue it, a parent's resume included, and whether to redo its work is the user's call. It is reported once, a paused one included: the notice ends it. A paused nested child whose parent is itself recovered and resumed is reported by that parent's resume note instead, with the same reason and path, and the resume that delivers the note ends its pause, so a crash or quit before the parent's next end does not report it again. A resumed or recovered run writes the child's `subagents:role` entry if its session file predates it. An interrupted nested child is listed under its parent and reported when the parent resumes, not to the main session — except a paused one whose parent had settled: that parent's session file is the only place its ledger lives, so the file is kept for it, the parent's record comes back settled to own that file — and so does a chain of settled ancestors above it, each read from the file that spawned it — and main's notification names the child. A nested entry in main's own file is never rebuilt: releases before the parent-file ledger wrote a nested run's first entries there, and its later ones went to its parent's file (written after the parent's first resume, or by a later release), so main's copy never closes, and recovering it posted the same run again at every start ([#350](https://github.com/cad0p/pi-subagents-tintinweb/issues/350)). A recovered record's eviction window starts at the restart, not at the end its ledger recorded, so a run whose end is hours old still gets the full `evictAfterMinutes`. A recovered run's spend is read from its session file only when it is resumed: nothing reads a file for a record nobody may resume, so an interrupted run shows no cost or tokens until then, and after the resume it shows the file's whole total. That pre-resume spend is not added on the strength of the record alone. Spend the parent was never told about is recovered too: every read of a child's totals is booked into the parent file as `kind: "subagent"` usage entries, batched per agent and written at most once a minute plus once at the run's settle, so on a startup or resume every surviving spawn is matched against its child session file (settled runs included) and against those entries, and only the gap past them is booked — once. A crash between two bookings therefore loses nothing. A record whose file a removal would have deleted was already booked at its settle, so the file is simply unlinked; during a `/reload` the draining activation books the reads it still sees and the successor does the rest, with no pooled total to hand over. A run pi stopped when it quit is recovered the same way: its settle is marked as a shutdown stop, its session file is kept, and the next startup rebuilds it as `interrupted` and reports it in the same notification, as *stopped when pi shut down*. A quit is not a crash: it ends the run's crash streak, so the recovered run counts as a first interruption under `maxCrashRecoveries`. A run the quit stopped before its transcript was saved (still queued, or still creating its session file) cannot be resumed: the same notification names it once, with its type and description, and tells the main agent to start it again with a new `Agent` call of the same type and prompt if the work is still needed (the ledger keeps no prompt; the main agent has its own `Agent` call in context). It takes a turn under the same `maxCrashRecoveries` rule as a first interruption; with `0`, it asks the main agent to check with the user first. A notification that takes no turn is still shown and saved in the session at once. A nested run stopped before its transcript was saved is in its parent's session file, and only that parent's context still holds its prompt: it is named in the parent's resume note as a nested run to start again with a new `Agent` call, and never in main's unstarted batch. Its marker is written into the file that recorded the stop, when that resume delivers the note. A fork (`/fork`, `pi --fork`) recovers none of the runs it copied from its source session, whether a crash or a quit cut them short: the source session owns them and recovers them when it is reopened. A run spawned in the fork is the fork's own.

A run's owner is the pid that spawned or last resumed it, with the host's boot id and that process's start time. A run whose owner is alive is left alone, and so is a run this process still holds. The boot id is compared on Linux and macOS and the start time on Linux only, so off Linux a pid reused by another process can look alive until it exits. On Linux, a live pid whose start time cannot be read (for example under a restrictive `hidepid` mount) counts as alive, so its run is not recovered until that pid exits. If a crashed session is never reopened, its children's session files stay on disk and nothing deletes them.

Shutdown keeps an in-flight run's file — a run killed mid-flight is the case this exists for — and deletes a settled one's, because the manager's map is discarded and nothing would ever revisit it. `session_dir:` picks the directory the file is written to; omitted, it is the parent session's own directory, worktree children included, so the file stays beside the parent after the worktree is removed. On a host session with no file of its own (`--no-session`, or an SDK host using an in-memory session) subagent sessions are in-memory too and explicitly not recoverable. A resumed agent keeps the same session file and the same retention decision as its first run.

> **Migration — `persist_session` changed meaning.** It used to mean "persist this subagent at all" (without it, the run used an in-memory session and left nothing behind). It now means "retain this subagent's session file after it settles". An agent with `persist_session: false` — or no `persist_session` at all — now writes a session file *during* the run; that file is deleted when the agent record is removed, so completed runs still leave nothing behind unless pi crashes mid-run (which is the point). Agents with `persist_session: true` behave as before, plus the parent link.

## Reload

A `/reload` does not stop subagents. An agent that is mid-run finishes that run on the old code, then moves to the reloaded session. An idle agent (finished and kept for `SendMessage`) moves at once, and a queued agent moves and starts on the new code. Nested children move with their top-level agent. Each moved child is then reloaded, so its extensions run the new code too. Child reloads happen only while the child is idle, so an in-flight call (an MCP tool, for example) is never cut. Completions, usage and slot releases from a draining agent reach the reloaded session, and `maxConcurrent` is one budget across the old and new sessions, except that a queued nested child whose parent is draining starts on the old session and can briefly exceed it until it settles. A nested child that a draining parent spawns after the reload takes its slot from the reloaded session, and shows as queued until one is free. A nested result still held in its batch at the reload goes to its parent once, never to the main session.

**Bootstrap:** the first release with this code is a one-time exception. A session still on 0.22.0 has no hand-over to give, so the reload that installs it loses its subagents. Restart pi once after updating; every later reload keeps them.

**Not yet:** if a child's reload fails, its record settles as `error` (`reload failed: ...`) and cannot be resumed.

## Model Scope

**Opt-in:** off by default. Enable via `/agents → Settings → Scope models`.

When on, each subagent spawn's pinned model is validated against pi's own `enabledModels` list (configured via pi's `/scoped-models` UI). pi-subagents reads that list; it doesn't manage it. Both of pi's settings files are honored: global `~/.pi/agent/settings.json` and project-local `<cwd>/.pi/settings.json`. **Project overrides global** — mirrors pi's `SettingsManager` deep-merge, so a tighter per-project scope (hand-edited into the project settings) is respected.

**Out-of-scope handling depends on source:**

| Model source | Out-of-scope behavior |
|---|---|
| Pinned in agent frontmatter | Warning toast + the pinned model runs (frontmatter is authoritative) |
| Resolved from pi settings defaults (frontmatter sets no model) | No separate warning — resolution already reads the same `enabledModels` settings |

**Design:** `scopeModels` is a guardrail against explicitly pinned models drifting out of the user's allowlist. The "frontmatter is authoritative" guarantee from v0.5.1 still holds for `model:` — frontmatter pins run even when out of scope (with a visible warning). Unpinned agents need no parallel warning path: their scope pivot is built from `enabledModels` itself, so a scoped result is in scope by construction.

**Pattern format:** an entry means what it means to pi (`--models`, `/scoped-models`), because pi's own resolver matches it. An exact `provider/modelId` (`anthropic/claude-haiku-4-5-20251001`), a bare or partial id (`claude-opus-5-5`), a glob over `provider/id` or over the bare id (`anthropic*/claude-opus-5-5`, `*sonnet*`), and a `:thinking` suffix (`anthropic/claude-opus-5-5:high` — the level belongs to the session, this check only reads the model) all resolve. Entries are filtered to the models available to this session, so an account added since the session started counts once pi refreshes, and an entry that matches several providers admits all of them. The membership key is provider+id, matched case-insensitively.

**No-op safety:** if `enabledModels` is missing or empty in pi's settings — or no entry resolves to an available model, which is all a scope can hold for a typo such as `nope/*` — the scope check skips entirely: no false positives, no spurious errors. The typo is still reported, by pi: it prints `No models match pattern "nope/*"` once at session start. This check reads the resolved set only and repeats no diagnostic, so a pattern that matches nothing is pi's to show and never silent on both sides.

**Child-session scope.** Subagents resolve pi's merged `enabledModels` settings scope by default, so in-session extensions that read `ctx.scopedModels` — notably [`pi-fallback-provider`](https://github.com/cad0p/pi-fallback-provider)'s automatic fallback after exhausted retries — work inside subagent sessions too. A `fork` is the exception: it holds the whole conversation, so it keeps the live scope of the session it copies, and an account that session may not go to doesn't read the copy either. A custom agent's `scoped_models:` frontmatter overrides this per agent: `none` opts out (empty scope, no in-session cycling or fallback) and a comma-separated pattern list replaces the settings scope with an explicit chain. Entries are resolved by pi itself, so a pattern means the same thing here as in `enabledModels` — globs over `provider/id` or the bare id, `:thinking` suffixes, and available-only filtering — and an entry that matches several providers widens to all of them, as it does in pi. Unmatched entries are skipped and never fail the spawn; they surface as a `scoped-models-error:…` activity event, which no current UI draws — the event is not counted as a tool use either, so in practice a typo costs that entry silently. Scope resolution and its diagnostics are re-derived per spawn; the diagnostic channel is invisible in the current UI, so the repeated events are harmless. Quote a glob that starts with `*` or `[` (`scoped_models: "*sonnet*"`, `scoped_models: "[sS]onnet*"`): a leading `*` is a YAML alias and rejects the whole file, not just that entry, and a leading `[` opens a flow sequence — `[ab]` parses as the list `["ab"]` rather than a pattern. A glob whose `*` sits mid-token (`opencode-go*/deepseek-v4.1-flash:max`) needs no quotes. Entries resolve against the session's current availability snapshot (no auth refresh is triggered, so a spawn costs nothing extra and cannot fail on a credential error; an account added since the session started appears once pi refreshes). Scope entries and `model:` pins are both matched by pi, with pi's two rules: a scope entry admits every provider an ambiguous entry matches, a `model:` pin refuses. Name a provider you have if you need to pin the account. Matching is pi's: the provider's exact id, else a substring match on id or name, else nothing. A partial id is only as precise as that rule allows — pi prefers an undated alias over a dated snapshot and then the lexicographically last id, so `acme/gpt-5` can land on `acme/gpt-5-chat-latest`. Write exact ids in a scope list; copy them from `/scoped-models` and they always match. Hermetic agents load no extensions, so their scope stays empty. This is independent of the `scopeModels` setting above: `scopeModels` only *warns* when a spawn's model falls outside the user's allowlist; `scoped_models` decides what the child session itself carries.

## Agent Profiles

An agent config (`.pi/agents/<name>.md`, or a default type) is also a *profile* for the main session: `/agent reviewer` gives the session `reviewer.md`'s `model`, `thinking` and `scoped_models` in one step, instead of `/model`, `/thinking` and `/scoped-models` one by one.

- **`/agent`** opens a picker: the first row is `default (settings.json)`, then every enabled agent type in registry order, each with the model it pins (`(unchanged)` when it pins none). Enter applies, Esc cancels. Disabled agents are not listed. Registry order is the order a type is first registered: the built-in defaults first, in their fixed order (`general-purpose`, `Explore`, `Plan`; skipped with `disableDefaultAgents`), then agent files from the global agents dir (`$PI_CODING_AGENT_DIR/agents/`, default `~/.pi/agent/agents/`), `.agents/agents/` and `.pi/agents/` in that order, each directory in the order the filesystem lists it (by file name in byte order on Linux and macOS, so uppercase sorts first; on Windows the filesystem's own order). A file that overrides an earlier type replaces its config but keeps its position, so a project `general-purpose.md` still lists where the built-in did. **`/agent <type>`** applies directly (case-insensitive, exactly one enabled type; no fallback — an unknown name is an error naming the available types). `/agent default` is the first row.
- **`ctrl+space`** cycles `default` → each enabled type → `default`, applying each one and naming it in a notification (`Profile: reviewer (anthropic/claude-haiku-5-5, high)`).
- **What applies**: only what the agent file pins. `model:` switches the model; `thinking:` sets the level, else the pin's `:level` suffix (pi clamps it to the model). A profile with neither gets the level pi's own model switch picks (the per-model `modelThinkingLevels`, else `defaultThinkingLevel`), exactly as `/model` does. `scoped_models:` with a list replaces the session's scope (so `ctrl+p` and extensions reading `ctx.scopedModels`, such as `pi-fallback-provider`, see only those models); `none` clears it; `inherit` or omitted leaves it alone. The prompt body, `tools:` and every child-only field (`extensions`, `skills`, `allowed_subagents`, `max_turns`, `isolation`, `memory`) are ignored.
- **All or nothing**: every precondition — the model resolves, its provider has auth, the scope can be written — is checked before the first write. A refused profile changes nothing and says why.
- **`default (settings.json)`** applies pi's settings as they are when you pick it, not how the session started: `defaultProvider`/`defaultModel` as the model, the thinking level pi's model switch gives it (`modelThinkingLevels`, else `defaultThinkingLevel`), and `enabledModels` as the scope (absent or empty clears it). An in-session default change is picked up at once; an external edit to `settings.json` after `/reload`, as in pi. Settings that name no default model, or one that does not resolve or has no auth, refuse the whole apply. Its picker row shows the settings model; `ctrl+space` steps past a refused `default` on the next press.
- **The label**: the active profile's name, dim, at the right end of the prompt editor's top border — `default` before any pick. It reads `(custom)` while the session's model or thinking level is outside what the profile pins: `ctrl+p` within the profile's scope keeps the label, a `/model` outside it or a manual thinking change off the pinned level shows `(custom)`, and getting back inside — `ctrl+p` onto a scoped model, or the pinned model and level — brings the name back. A field the profile does not pin never makes it `(custom)`. `default` pins the settings model and owns the settings scope (`enabledModels`), so a session started on a model outside that scope, or — with no scope — on a model other than the settings default (`--model`), reads `(custom)` from the start. At very narrow widths the label is dropped rather than overlapping the border.
- **Persistence**: each pick appends a `subagents:agent` entry to the session file; resuming or forking the session restores the last one (`default` is recorded too, so a later resume does not bring back an earlier pick). pi restores the model and thinking level from the session file itself — every switch you made after the apply included, and a `--model` on the command line ahead of them all — so the restore never writes either: the scope, which pi does not persist, is its only write — a `--models` scope given at startup is replaced too, since the extension sees one resolved scope with no way to tell the command-line list from `enabledModels` — and a model or level that differs from the pins survives the resume while the label follows the state (inside the profile it reads its name, outside it `(custom)`). `/reload` keeps the same session and writes nothing: the label comes back, and a model you switched to before the reload stays (the label then reads `(custom)`), as with pi's own `/reload`. There is no settings key: a new session starts on `default`.
- **Child view**: in a subagent's view the label names that subagent's profile (its spawn type until re-pointed), and `/agent <type>`, `/agent` and `ctrl+space` act on the shown subagent — the agent types only, since a subagent has no `default`. A running subagent switches immediately; a finished one records the profile for its next resume, as `/model` and `/thinking` do there. A subagent recovered after a crash and not yet resumed refuses (`resume it first`). The child's profile survives `/reload` but not crash recovery, which shows the spawn type. Main's label is untouched by anything done in a child view.
- **TUI only for the scope**: the scope write reaches pi's main session object through the interactive mode, so in print, JSON and RPC modes `/agent <type>` applies model and thinking only, and a profile that pins `scoped_models` is refused whole (`scoped_models needs the TUI; nothing applied`), including when a resumed session would restore it.
- **In Pi Roam**: `/agent`, `/agent <type>`, `ctrl+space` and the subagent's tab work the same, and `ctrl+p` goes through the profile's `scoped_models`. The label stands below the message box, left of the model; a press on it opens the profiles as a list. A file that names a model and no level gets the level a subagent of that type starts on. The pick is kept with the chat.
- **Conflicts**: pi has one prompt-editor slot, and other extensions use it too (mitsupi's `prompt-editor` also binds `ctrl+space`). If another extension already owns the editor when a session starts, this one does not replace it: the profile label is hidden, a warning says so once, and `/agent` and `ctrl+space` keep working. If another editor extension loads after this one and replaces its editor, the label simply disappears; that is accepted and not detected. To keep the label, enable only one editor extension.

## Persistent Settings

Runtime tuning values set via `/agents` → Settings (max concurrency, evict after minutes, default max turns, grace turns, nested depth, scheduling on/off, scope models on/off, strict agent files on/off, fallback agent, disable defaults on/off, worktree isolation on/off, show cost on/off, show model on/off, program status on/off, failure preview max chars) persist across pi restarts. One setting is file-only — `fleetKeys` below has no `/agents` row. Two files, merged on load:

- **Global:** `~/.pi/agent/subagents.json` — your machine-wide defaults. Edit by hand; the `/agents` menu never writes here.
- **Project:** `<cwd>/.pi/subagents.json` — per-project overrides. Written by `/agents` → Settings.

**Precedence:** project overrides global on any field present in both. Missing fields fall back to the hardcoded defaults (max concurrency `4`, default max turns unlimited, grace turns `5`, defaults enabled).

**Disable defaults** (`disableDefaultAgents`, default `false`): when on, the three built-in agents (general-purpose, Explore, Plan) are not registered — only your project/global custom agents are advertised and spawnable. User-defined agents are unaffected, including ones that override a default by name. The Agent tool's type list updates on the next pi session (the tool schema is registered at startup).

**Fallback agent** (`fallbackSubagent`, default `general-purpose`): the agent used when a caller-supplied `subagent_type` doesn't resolve to exactly one enabled agent — unknown, disabled, or ambiguous because two agents differ only by case. Name any enabled agent to route those calls there instead, or set `none` for **strict**, fail-closed dispatch: the call is refused with an error listing the available types, and nothing spawns. Strict mode matters most for background and scheduled calls, which would otherwise start executing a substituted agent before the caller learns anything. Also settable from `/agents → Settings → Fallback agent`. The boolean `false` is accepted as a spelling of `none`, because it would otherwise be dropped as the wrong type and silently leave the permissive default in place. Every other value is read as an agent name, so a mistaken `off` fails loudly at dispatch rather than meaning one thing in the settings file and another in the resolver. A fallback agent that is itself unknown or disabled is a misconfiguration and is reported rather than quietly replaced. The same holds for the default: if you disable `general-purpose` with an `enabled: false` file and leave `fallbackSubagent` unset, an unresolvable or omitted `subagent_type`, and an explicit `general-purpose`, are refused with an error saying general-purpose is disabled and listing the enabled agent types to use instead (set `fallbackSubagent` to an enabled agent to route those calls there). Only an unregistered `general-purpose` (no file at all, e.g. with `disableDefaultAgents`) still resolves to the built-in all-tools tier. The fallback applies to the `Agent` tool, the scheduler at fire time, and cross-extension RPC; a scheduled job stores the type the caller actually named, and a resume ignores `subagent_type` because it replays a stored session. A job whose type was already unknown when the store loaded is hidden from the scheduler there and kept verbatim in the store file, so it never reaches dispatch: the fire-time policy covers the registry changes that happen while a job is armed.

**Worktree isolation** (`worktreeIsolation`, default `true`): whether `isolation: worktree` may create a worktree at all. Set `false` on a repo where a copy costs too much time or disk: a requested worktree is then dropped and the agent runs in the main checkout, on every path — agent files, scheduled jobs, and cross-extension RPC. The refusal is immediate; the `isolation` parameter is also dropped from the Agent tool spec (next pi session) so the model is never told a capability exists.

**Strict agent files** (`strictAgentFiles`, default `false`): when on, an unreadable or unparseable `agents/*.md` — or one that sets a removed frontmatter key such as `isolated` — is refused instead of being loaded, and the refusal is reported as an init failure naming the file (see below) while every other agent in the directory still loads. Startup only, by design — mid-session reloads (one per `Agent` call) keep warning instead of throwing, so a bad edit at 3pm cannot kill the session on the next unrelated spawn. The refusal itself holds for the session: a removed-key file stays out of the registry on every reload (with the migration warning), and the nested agent registry applies the same policy, so a refused agent is not advertised or spawnable as a nested child either. For a checked-in `.pi/agents/`, refusing the file is the point: the alternative is running a *different* agent than the file names.

**Init failures (reload mitigation, refs #151):** if one of our own init steps throws while pi is loading the extension, the failure is recorded as a `subagents:init-error` entry, rendered in the transcript and surfaced as a warning, and the rest of the extension — including the `Agent`, `ListAgents` and `SendMessage` tools — keeps working. Pi discards every registration of a package whose factory throws, silently and with no retry, so an unlucky throw used to cost every tool this package owns. The guard covers the seven init steps wrapped in `src/index.ts` — agent files, settings, the entry renderer, program status, background work, handover adoption, stranded-run cleanup — not the whole factory: a throw in an unguarded factory statement still escapes and costs every registration.

**Nested depth** (`maxSubagentDepth`, default `2`): the hard ceiling on nested subagent delegation, counted from the main session — main is 0, its subagents are 1, their children are 2. `0` or `1` disables nesting project-wide. Every subagent gets `ListAgents` and `SendMessage`; the spawn pair (`Agent`, `TaskStop`) needs its own frontmatter to opt in with `allowed_subagents` *and* room below the cap; its `max_subagent_depth` can tighten the project cap but never raise it. A nested child takes a `maxConcurrent` slot like any other agent and queues behind a full pool, while its parent holds none as it waits. A child never runs while its parent is finished: a nested record is resumed by its parent, and a resume from a UI surface is refused once that parent has ended (the notice names it), so no child is ever left running under a parent whose record and session file are gone. A child still running when its parent settles is paused, not killed: it is stopped, its result is not delivered, and only that parent can continue it — the parent's completion notification carries a section of its own naming the paused children and telling its owner to resume the parent rather than re-dispatch the work, with the literal `SendMessage({ to: "<id>", message: "continue" })` and "without asking the user" — or, when the parent was stopped explicitly, "only if the user asks" for the user's stop and "only if its work is needed again" for a model's `TaskStop` or another extension's stop, since the report in the same message names who stopped it. Nothing else polls the parent: the pointer arrives with that notification, alone. When a message resumes the parent, its prompt opens with the sender's `<cross-session-message>` frame, then a note naming the paused children and telling it to continue them with `SendMessage`. Only an explicit stop of the parent (FleetView `Esc`, the RPC stop, a quit) kills the subtree — a child an earlier settle already paused is the exception, staying paused until the parent's eviction — and a queued child is stopped with its parent in both cases ("stopped with parent: <id>"). A paused child costs nothing while paused, and it is evicted only with its parent: the eviction takes it while it is still paused, and the records and both files go together, because the child's only ledger entry is the open spawn entry in that parent's session file, so the erasure must take both or leave both. A stop ends the pause: `TaskStop` on a paused child takes the record, clears the pause and records who stopped it, so the parent's next completion notice no longer names it and the child goes with the parent like any settled nested record; its result stays in the record until it is evicted. A pause nobody can act on gets no pointer either: the completion section names only a child its owner can still resume — a session, the entries captured at its settle, or a session file a resume can open. A paused child whose transcript is gone is named once, in the parent's resume note, as one nothing can continue, with the path of the file a resume would have opened when it has one; that resume ends its pause, and a parent's end with no resume in between ends it silently. A pause nobody continued is simply gone, like any evicted record. A quit keeps those two files — the parent's, which holds the child's open spawn entry, and the child's own transcript — and a restart rebuilds the child as `interrupted` from them even when the parent had settled, at any depth, by walking each settled record's own file down to the pause: every settled link of that chain comes back with its file (settled, its report already delivered, resumed by nothing on its own) because it owns the file below it, and the immediate parent is the only agent that can continue the child, the row's elapsed time ends at the pause instead of at the restart, and main's notification names the child and says to resume the parent only if its work is still needed. Continuing the child ends the pause, and the next eviction takes the parent, the child and both files. A crash rebuilds a paused child through a parent that is still unsettled, as before. A child that finishes has its result reach its parent as the same `subagent-notification` the main session gets (`sendCustomMessage`, `triggerTurn`, `deliverAs: "steer"`); results settling within `NUDGE_HOLD_MS` (200 ms) of each other go out as one message. A settled parent is resumed with the result, and its finish is its one notification to its owner. A result already sent in a notification is not repeated.

**Subagent spend in the session** (`reportUsage` removed): subagents run in their own pi session, so none of what they spend is in the parent's own totals by itself. Every read of a child's totals is booked into the parent session as pi `usage` entries (`pi.appendUsage`, `kind: "subagent"`), one per `provider/model` account, accumulated per agent and written together at most once a minute, plus once at the run's settle, when a reload hand-over item is adopted, at shutdown, before a reload hand-over and before a record is removed (#335). The parent's footer, `getSessionStats()` and `/session` therefore count the delegated work per account — under the child's own `provider/model` rows, with no `Tools/summaries` bucket — and a background agent that finishes between tool calls is counted then, not on the next result. A running child's spend may lag the footer by up to a minute; a settled child's spend is exact. `cacheRead` is included (pi bills the cached prefix on every call) and cost is pi's own per-message figure; the context-window percentage is unaffected. Spend pi recorded with no provider or model (a child's compaction summary, a tool result's own usage) is filed under the model the run is on with an `unattributed` note, or under `subagents`/`unattributed` when no model is known yet. A consumer that wants parent-only numbers filters `/session` or the session file on `kind: "subagent"`, and the same entries are how a later startup tells booked spend from spend nobody was told about: recovery books only the gap past them. Nested children are counted once each. A fork child's spend is its own entries: a session whose header names a `parentSession` is read from its own entries on, so the copied prefix is never booked to the child, folded into every ancestor, or replayed by crash recovery. Always on, unlike upstream's opt-in reporting: a session total that omits the delegated work is wrong about what the session cost. The old `reportUsage` setting is gone; a settings file that still has the key is ignored, as for any unknown key.
**Peer messaging** (`peerMessaging`, default `true`) and **inbound policy** (`peerInbound`, default `"accept"`): whether this session opens a cross-session endpoint, and what it accepts on it. See [Cross-session messaging](#cross-session-messaging).

**Show cost** (`showCost`, default `true`): `~$0.0042` beside the subagent token counts in FleetView, the conversation viewer and completion notifications. Independent of what the session's totals count: this one is what a human reads. Omitted entirely when pi has no pricing data for the model, so `$0.00` never means "measured, free". A parent can complete before an aborted nested child records its final delta; that delta is still booked once, by whichever activation reads it.

**Show model** (`showModel`, default `false`): name the model and thinking level in FleetView's running and waiting rows. Off by default because the row already carries the description, turns, tool uses, tokens and elapsed time, and every character it gains is one the description loses on a narrow terminal; the conversation viewer and the `Agent` result row show the pair either way (the result row names the model the spawn resolved, not the child's read-back). What they show is the *effective* value, read back from the child session rather than re-derived from the request — and when pi clamps a level the request is kept beside it (`low (asked max)`), so a clamp is never presented as what was asked for.

**Program status** (`programStatus`, default `true`): report every subagent to the terminal as a Program Status Protocol child record (OSC 7501), so a terminal that implements the protocol lists the agents beside pi's own session row instead of showing one opaque `working`. Records are `subagents/<id>`, nested children `subagents/<parent>/<child>`, and only this extension's own vocabulary is reported — `queued`, `running`, `waiting · <item>`, `error` with its first line — never model output. A waiting agent is reported as `working`, never `blocked`; a finished one is `done` until its result is delivered, read, or announced to its parent, then the record is cleared. Ids are sanitized to the protocol charset and capped at 128 bytes, past which a nested record is reported under the root by its leaf id. The root record stays pi's: the fork never writes it. Nothing is drawn inside pi — the terminal is captured from a zero-line below-editor widget, so there is no extra line. On by default because a terminal without support ignores the sequences; turning it off clears the rows this session wrote.

**Fleet keys** (`fleetKeys`, default `shift+up`/`shift+down`/`shift+left`/`shift+right`): FleetView's extra navigation keys — the ones that do what the plain arrows do whether or not the prompt holds a draft, in the main prompt and in a child view. Shape: `"fleetKeys": { "up": "shift+up", "down": "shift+down", "left": "shift+left", "right": "shift+right" }`, each value one key or a list, like pi's `keybindings.json`; accepted values are modifier+arrow (`shift`, `ctrl`, `alt`, `super`, any order and case). A direction you omit keeps its shipped default; a value that fails validation — an empty list included — is dropped with a stderr warning and the default stays, so the extra keys can be replaced, never switched off. The plain arrows are not configurable and stay empty-prompt only. Hand-edit only: there is no `/agents → Settings` row, and a menu save leaves a hand-edited value untouched. A `fleetKeys` object in the project file replaces the global one wholesale — directions it omits take the shipped defaults, not the global file's values. Use `ctrl+alt+arrows` on terminals that do not send shift+arrows distinctly. The list hint and the child view's back notices name the configured keys. One trade to know: a configured key is consumed whenever the list has rows, so binding a key pi's editor or alt-screen already uses (`alt+left/right`, `ctrl+left/right` word motion, `ctrl+up/down`, `ctrl+shift+up/down` prompt navigation) gives that binding up on the host prompt too.

**Evict after** (`evictAfterMinutes`, default `60`, minimum `1`): how long a settled run stays in memory, resumable with `SendMessage`, before it is evicted. Its session file goes with it unless `persist_session` is set. Also in `/agents` → Settings as *Evict after minutes*. Pi Roam deletes nothing: there the agent goes to the archive of its chat's agents, once the list is next read, and its name is free again.

**Failure preview** (`failurePreviewMaxChars`, default `65536`): caps the result body (below the `---` separator) of `error`/`stopped` completion notifications, plus the metadata `Error:` line that carries a long truncated error alongside a partial result. The untruncated text remains available in the session record and in the child's session file when it has one.

**Example — global defaults for a beefy machine:**

```bash
mkdir -p ~/.pi/agent
cat > ~/.pi/agent/subagents.json <<'EOF'
{
  "maxConcurrent": 16,
  "graceTurns": 10
}
EOF
```

Every project now starts with concurrency 16 and grace 10, without ever touching the menu. Individual projects can still override via `/agents` → Settings.

**Failure behavior:** missing file is silent; malformed JSON logs a `[pi-subagents] Ignoring malformed settings at …` warning to stderr; invalid/out-of-range field values are dropped per-field; write failures downgrade the `/agents` toast to a warning with `(session only; failed to persist)`.

## Events

Agent lifecycle events are emitted via `pi.events.emit()` so other extensions can react:

| Event | When | Key fields |
|-------|------|------------|
| `subagents:created` | Background agent registered | `id`, `type`, `description` |
| `subagents:started` | Agent transitions to running (including queued→running) | `id`, `type`, `description` |
| `subagents:completed` | Agent finished successfully | `id`, `type`, `durationMs`, `tokens` (lifetime `{ input, output, total }`), `toolUses`, `result` |
| `subagents:failed` | Agent errored, stopped, or aborted | same as completed + `error`, `status` |
| `subagents:steered` | Steering message sent | `id`, `message` |
| `subagents:compacted` | Agent's session successfully compacted | `id`, `type`, `description`, `reason` (`"manual"` / `"threshold"` / `"overflow"`), `tokensBefore`, `compactionCount` |
| `subagents:usage` | An agent's session grew: a reading of pi's own session totals, nested included, and the same delta booked as usage entries | `id`, `type`, `description`, `depth`, `usage` (a pi `Usage`), `byModel` (the same reading split per `<provider>/<model>`, each a pi `Usage`), `model`, `thinking`, `requestedThinking`, `parentAgentId` |
| `subagents:disposed` | Root session shut down; no further `subagents:usage` comes from that session. On any reason but `quit` the process lives on and the next session emits `subagents:usage` again; only on `reload` does a run still draining move to the next activation and keep emitting on the same bus | `reason` |
| `subagents:debug` | Cap diagnostics, only with `PI_SUBAGENTS_DEBUG` set | `{ kind: "headsUp" \| "interrupt" \| "report" \| "settle", … }` |
| `subagents:scheduled` | Schedule lifecycle change | `{ type: "added" \| "removed" \| "updated" \| "fired" \| "error", … }` (job/agentId/error fields per type) |
| `subagents:scheduler_ready` | Scheduler bound to session, enabled jobs armed | `sessionId`, `jobCount` |
| `subagents:ready` | RPC handlers registered and armed — fired on session start; not emitted in a session that excludes pi-subagents | — |
| `subagents:settings_loaded` | Persisted settings applied at extension init | `settings` (merged global + project) |
| `subagents:settings_changed` | `/agents` → Settings mutation was applied | `settings`, `persisted` (`boolean` — `false` on write failure) |

`subagents:usage`'s optional keys are omitted, never `undefined`: `model` and `thinking` until the child's session has reported them (pi clamps a requested level to the model), `parentAgentId` on a top-level agent, and `byModel` on a reading no entry could attribute (a delta from a hand-over whose baseline predates the breakdown). `byModel` is the billing source of truth: an account rotation mid-run (pi-fallback-provider), a model fallback or a nested child's share each appear as their own key, while `model` keeps the record's invocation model — the same source as `thinking` — which is not the billing account: a rotation never writes back, and one reading can span accounts. A reading reports everything pi counted in the subagent's session since the previous reading — an assistant message, a tool result's usage, a compaction summary, a prompt-cache warm — so `model`/`thinking` describe the agent's current invocation, `usage` can include a summary or a tool result nobody billed to that model, and `byModel` puts each part on the account that billed it.

`tokens.total` = `input + output + cacheWrite`. `cacheRead` is excluded — each turn's `cacheRead` is the cumulative cached prefix re-read on that one API call, so summing per-message would over-count it. Use `contextUsage.percent` (surfaced as `(NN%)` in FleetView) for current context size.

## Cross-Extension RPC

Other pi extensions can spawn and stop subagents programmatically via the `pi.events` event bus, without importing this package directly.

All RPC replies use a standardized envelope: `{ success: true, data?: T }` on success, `{ success: false, error: string }` on failure.

### Discovery

Listen for `subagents:ready` to know when RPC handlers are available:

```typescript
pi.events.on("subagents:ready", () => {
  // RPC handlers are registered — safe to call ping/spawn/stop
});
```

`subagents:ready` fires only when pi-subagents is actually loaded **and bound** in the current session. A session that excludes it (via an agent's `extensions:`) emits no `subagents:ready` and does not answer the RPC channels — exactly as if pi-subagents were not installed. Treat "no `subagents:ready`" as "not available here" and give discovery a timeout rather than waiting indefinitely.

### Ping

Check if the subagents extension is loaded and get the protocol version:

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:ping:reply:${requestId}`, (reply) => {
  unsub();
  if (reply.success) console.log("Protocol version:", reply.data.version);
});
pi.events.emit("subagents:rpc:ping", { requestId });
```

### Spawn

Spawn a subagent and receive its ID (and any warning the `Agent` tool would have shown):

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:spawn:reply:${requestId}`, (reply) => {
  unsub();
  if (!reply.success) {
    console.error("Spawn failed:", reply.error);
  } else {
    console.log("Agent ID:", reply.data.id);
    for (const warning of reply.data.warnings ?? []) console.warn(warning);
  }
});
pi.events.emit("subagents:rpc:spawn", {
  requestId,
  type: "general-purpose",
  prompt: "Do something useful",
  options: { description: "My task" },
});
```

RPC spawns share the same pool as `Agent`-tool spawns: they count toward `maxConcurrent`, queue behind a full pool, and deliver the standard completion notification to the session (unless the result was consumed through the RPC `consume` verb first).

`subagents:rpc:steer` and `subagents:rpc:stop` act for main: they resolve any record, nested children included, and may steer or stop a running one, while a resume stays with the owner. `consume` stays top-level-only, because it suppresses a notification addressed to main. A verb accepts a name where it accepted an id, but no RPC verb lists names, so the documented contract stays "by id".

A successful spawn replies `{ success: true, data: { id, warnings? } }`. `warnings` carries every warning the `Agent` tool would show for the same spawn — pi's custom-id warning for an `options.model` string (or an agent's `model:` pin) that resolved as a model id no provider in the catalog serves. Each entry is a single sanitized line, and the field is omitted when there is nothing to warn about, so a caller that ignores it is unaffected (protocol version stays 2). The out-of-scope-model warning (`scopeModels`) is not included: only the `Agent` tool path emits it today.

`options.model` accepts either a `Model` object (e.g. `ctx.model`) or a `"provider/modelId"` string — strings are resolved against `ctx.modelRegistry` at the RPC boundary, resolved like `pi --model`; a string pi refuses, or whose provider has no API key, returns an error reply. `options.thinkingLevel` and the string's `:suffix` are the call's explicit level and beat the agent's `thinking:`.

`options.signal` (parent abort → stop the subagent) is intended for in-process callers that hold the manager directly (the manager registry or a direct reference). Cross-extension callers should pass serializable option values: `signal` is not part of the documented RPC surface and may not survive a serialized boundary. The `Agent` tool no longer forwards its tool-call signal to child runs.

`options.cwd` follows the `Agent` tool's `cwd` rules exactly: a relative path resolves from the main session's directory (`null` means unset), and the agent runs as if pi had started in the target — its extensions, settings, skills, MCP servers, AGENTS.md and memory. The spawn is refused, as an error envelope, for a directory that is missing, not a directory, the session's own directory, or not trusted by pi's own rules, and together with `isolation: "worktree"` or a fork.

### Stop

Stop a running agent by ID:

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:stop:reply:${requestId}`, (reply) => {
  unsub();
  if (!reply.success) console.error("Stop failed:", reply.error);
});
pi.events.emit("subagents:rpc:stop", { requestId, agentId: "agent-id-here" });
```

Reply channels are scoped per `requestId`, so concurrent requests don't interfere.

## Persistent Agent Memory

Agents can have persistent memory across sessions. Set `memory` in frontmatter to enable:

```yaml
---
memory: project   # project | local | user
---
```

| Scope | Location | Use case |
|-------|----------|----------|
| `project` | `.pi/agent-memory/<name>/` | Shared across the team (committed) |
| `local` | `.pi/agent-memory-local/<name>/` | Machine-specific (gitignored) |
| `user` | `~/.pi/agent-memory/<name>/` | Global personal memory |

The three scopes work the same in the pi CLI and in Pi Roam, on the same files.

**The `user` scope on several machines.** `"userMemoryDir": "~/notes/agent-memory"` in the global `~/.pi/agent/subagents.json` keeps that scope in a folder of your choice, for example one that a sync keeps the same on all your machines. The folder above it has to exist. A project's own `subagents.json` can't set it. There is no `MEMORY.md` to write there: each memory is a new file, and the list an agent starts with is made from the files' frontmatter. A file is never changed (a newer one says `replaces: <file>`), so two agents that write at the same time never touch the same file.

**In your notes vault.** `"userMemoryDir": "vault:agent-memory"` means the folder `agent-memory` in the vault that [napkin](https://github.com/cad0p/napkin)'s own config names (`~/.config/napkin/config.json`), so one settings file fits machines whose vaults are in different places. The folder is made when it is missing. An agent that has notes in `~/.pi/agent-memory` finds a copy of them there, in `<name>/from-<time>-<id>/`; the old ones stay where they are, and as long as they do, a file deleted from the copy comes back. Where no vault is named, or it isn't there right now or no folder can be made in it, notes go to `~/.pi/agent-memory`, and are copied once the vault is there. A path with `..` or a symlink inside the vault is refused.

Without that setting an agent with the `user` scope doesn't start while there is a symlink among its notes, or a `MEMORY.md` that can't be read. It looks when the agent starts.

Otherwise memory uses a `MEMORY.md` index file and individual memory files with frontmatter. Agents with write tools get full read-write access. **Read-only agents** (no `write`/`edit` tools) automatically get read-only memory — they can consume memories written by other agents but cannot modify them. This prevents unintended tool escalation.

The `disallowed_tools` field is respected when determining write capability — an agent with `tools: write` + `disallowed_tools: write` correctly gets read-only memory.

## Worktree Isolation

Set `isolation: worktree` to run an agent in a temporary git worktree:

```
Agent({ subagent_type: "refactor", prompt: "...", isolation: "worktree" })
```

The agent gets a full, isolated copy of the repository. On completion:
- **No changes:** worktree is cleaned up automatically
- **Changes made:** changes are committed to a new branch (`pi-agent-<id>`) and returned in the result
- **Agent committed its own work:** the branch is created at the agent's HEAD, preserving its commits (uncommitted leftovers are committed on top first)
- **git could not save the changes:** the copy stays where it is — no work goes with a cleanup — and the report ends with the reason and the copy's path ("Its changes could not be saved to a branch (…). They are still in its worktree: `<path>`."), the same sentence Pi Roam gives. A resume of that agent runs in that copy, and a later `git worktree prune` leaves it alone: only a copy whose directory is gone is pruned

Resuming a settled worktree agent (`SendMessage`, or recovery after a crash) gives it its worktree back: when the settle removed the directory, it is recreated at the same path on the branch the settle kept, or detached at the base commit when nothing changed. The resumed run settles like any other (cleanup, branch note). If the branch was deleted or the repository is gone, the resume is refused with that reason instead of running the agent outside its isolation.

The automatic preservation commit uses `--no-verify`, so local pre-commit hooks can't block it — the commit is local-only and never pushed, and pre-push/server-side hooks still apply.

If the worktree cannot be created (not a git repo, no commits, or `git worktree add` fails), the `Agent` tool returns a clear error instead of running unisolated — `isolation: "worktree"` is a strict guarantee, not a hint. Initialize git and commit at least once, or omit `isolation`.

## Skill Preloading

Skills can be preloaded by name and injected into the agent's system prompt:

```yaml
---
skills: api-conventions, error-handling
---
```

**Discovery roots** (checked in this order, first match wins):

| Scope | Path | Source |
|---|---|---|
| Project | `<cwd>/.pi/skills/` | Pi-standard |
| Project | `<cwd>/.agents/skills/` | [Agent Skills spec](https://agentskills.io/integrate-skills) |
| User | `$PI_CODING_AGENT_DIR/skills/` (default `~/.pi/agent/skills/`) | Pi-standard |
| User | `~/.agents/skills/` | [Agent Skills spec](https://agentskills.io/integrate-skills) |
| User | `~/.pi/skills/` | Legacy (pre-Pi) |

**Per root, a skill named `foo` resolves to the first of:**

- `<root>/foo.md` — flat file at the top level
- `<root>/foo/SKILL.md` — directory skill (top-level)
- `<root>/*/.../foo/SKILL.md` — directory skill, found by recursive descent

Recursion skips dotfile directories and `node_modules`. A directory that itself contains a `SKILL.md` is treated as a single skill — we don't descend into it. Traversal is byte-order sorted for deterministic resolution across filesystems.

**Security:** symlinks are rejected at every layer (root, flat file, skill directory, `SKILL.md` inside a skill directory) — intentional deviation from Pi, which follows symlinks. Skill names with path-traversal characters (`..`, `/`, `\`, spaces, leading dot, >128 chars) are rejected.

## Tool Denylist

Block specific tools from an agent even if extensions provide them:

```yaml
---
tools: read, bash, grep, write
disallowed_tools: write, edit
---
```

This is useful for creating agents that inherit extension tools but should not have write access.

## Architecture

```
src/
  index.ts            # Extension entry: tool/command registration, notification reports
  pi-host.ts          # pi as the Host the shared rules run on
  types.ts            # Type definitions (AgentRecord, etc.; the shared ones re-exported)
  agent-types.ts      # This process's agent registry
  agent-runner.ts     # Session creation, execution, graceful max_turns, steer/resume
  agent-manager.ts    # Agent lifecycle, concurrency queue, completion notifications
  cross-extension-rpc.ts # RPC handlers for cross-extension spawn/ping via pi.events
  custom-agents.ts    # The shared agent-file loader on pi, with the warnings already shown
  settings.ts         # The shared settings loader on pi, applied to this process
  memory.ts           # Persistent agent memory (resolve, read, build prompt blocks)
  skill-loader.ts     # Preload skills (Pi-standard + Agent Skills spec layouts)
  worktree.ts         # Git worktree isolation (create, cleanup, prune)
  context.ts          # Message text extraction shared by the viewer and the result formatter
  env.ts              # Environment detection (git, platform)
  shared/             # The rules, importable without pi (see below)
    host.ts               # What a host supplies: agent folder, frontmatter parser, tool names, trust store, enabled models
    agent-tool.ts         # The Agent tool's name, text and fields (JSON Schema)
    agent-types.ts        # Building a registry and picking a type from it
    custom-agents.ts      # Load user-defined agents from .pi/agents/, .agents/agents/, and global agents
    default-agents.ts     # Embedded default agent configs (general-purpose, Explore, Plan)
    invocation-config.ts  # What a call and an agent file resolve to together
    model-scope.ts        # scoped_models, the model an unpinned agent starts on, the scopeModels warning
    project-trust.ts      # The refusal for a folder the user does not trust
    prompts.ts            # Config-driven system prompt builder
    settings.ts           # subagents.json: loader and defaults
    spawn-cwd.ts          # The checks on a caller's cwd
  ui/
    agent-display.ts      # Shared display helpers: status icons, figures, token and cost text
    fleet-list.ts         # FleetView: below-editor list of running, waiting, queued, and finished agents
    conversation-viewer.ts # Live conversation overlay for viewing agent sessions
```

### Using the rules in another host

`@cad0p/pi-subagents-tintinweb/shared` holds the rules without the pi CLI, for a program that runs agents with another engine: which agents exist, what `subagents.json` means, whether a folder may be used, what the `Agent` tool says. It imports only node builtins. What it cannot know comes in as a `Host`, the first argument of every function that needs one, and it keeps no state, so one process can serve several projects.

```ts
import { buildAgentRegistry, DEFAULT_SETTINGS, type Host, loadCustomAgents, loadSettings, resolveSpawnTypeIn } from "@cad0p/pi-subagents-tintinweb/shared";

const settings = { ...DEFAULT_SETTINGS, ...loadSettings(host, cwd) };
const registry = buildAgentRegistry(loadCustomAgents(host, cwd), { disableDefaults: settings.disableDefaultAgents });
const picked = resolveSpawnTypeIn(registry, requestedType, settings.fallbackSubagent);
```

The rules decide; the host acts. Counting running agents against `maxConcurrent`, for example, is the host's.

## Development

A daily workflow (`.github/workflows/upstream-probe.yml`) probes the latest `@earendil-works/pi-*` release — `pnpm run typecheck`, the full suite, and the one internals row in `test/compat/pi-internals.test.ts` — and opens or closes a single `upstream-probe` issue; a break there is an issue, not a red build.

## License

MIT — [tintinweb](https://github.com/tintinweb)
