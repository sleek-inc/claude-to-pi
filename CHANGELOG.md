# Changelog

Notable changes to the pi plugin for Claude Code. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-11

Running several models on one task is now safe, and you can see and control what runs cost.

### Added

- **Worktree isolation.** `isolation: "worktree"` on the Agent call, or `isolation: worktree` in an agent file, runs pi in a git worktree that Claude Code makes for the agent, started from the last commit. The report says where the copy is and what it holds, read from git; a copy left clean is removed. Follow-ups work in the same copy.
- **A verified change summary.** A report ends with the files pi's own `edit` and `write` calls changed, with lines added and removed, counting only calls pi reported as done. The Agent record carries the line totals.
- **`/pi runs`.** Lists the runs going and ended with their model, time, tools, tokens and cost, and what each model has spent in this session and over all sessions. In a terminal it opens a view with a Stop button on each run.
- **`/pi runs stop <agent id>|all`.** Stops a run, background runs included. The stopped run reports back with what it had written, and its session is kept for a follow-up.
- **A cost cap.** The `maxRunCostUsd` option stops a run before the model turn it has no money left for.

### Changed

- `isolation: "worktree"` used to be refused for pi agents. `isolation: "remote"` still is.
- A background run that ends on `/pi runs stop` says it was stopped, not that it failed.

## [0.5.0] - 2026-12-11

pi agents behave more like Claude Code's own subagents: they can be sent follow-ups, an interrupted run is kept, and pi's own pauses are no longer mistaken for a stalled provider.

### Added

- **Follow-ups through `SendMessage`.** A pi agent keeps its pi session after its run ends. A `SendMessage` to its `agentId` (or to the `name` its Agent call gave it) continues the same conversation in the background, under the same model, tools and instructions, and the answer comes back as a task notification. A message to an agent that is still running waits and is delivered when the run ends. The newest 20 agents stay reachable until the session ends.
- **`/pi doctor`.** Checks that the pi executable runs, its version, and for every model the setup names (the default, tiers, fallbacks and agent files) that its provider is signed in and that pi lists the model, with the fix under each problem.
- **A version check at session start.** A pi that does not run, or one older than 1.5, is said up front instead of by the first run that fails.
- The live row shows what pi is doing while it retries a failed request by itself or compacts its context.
- CI (plugin validation and the test suite on every push and pull request), a LICENSE (MIT) and this changelog.

### Changed

- **Esc keeps the work.** Interrupting a foreground run no longer deletes its pi session. Claude Code gives an interrupted call a fixed "rejected" result, so what the agent had done (its tool steps, everything it had written, and how to continue it) now reaches Claude as context on your next prompt, and the run can be continued with a `SendMessage`.
- **pi's own pauses are not stalls.** The pause pi announces before a retry of its own is no longer counted as silence, and a compaction, which is one long request that streams nothing, gets the idle limit instead of the stall limit. Before, either could get a healthy run killed and resumed.
- A compaction's tokens and cost are counted in the run's totals.
- Runs that finish keep their session folder (for follow-ups) until the session ends; failed and interrupted ones stay after that too, as before, for picking up by hand.
- Failure messages name `/pi doctor`, and say how to continue the run when its session is kept.
- Tested with pi 1.8.

## [0.4.0] - 2026-11-12

### Added

- The `creating-pi-agents` skill: designs a pi agent file with you, including personas modeled on a real person or a blend of people.

## [0.3.0] - 2026-11-12

### Added

- Any Claude Code agent file whose `model` is `pi:<provider>/<model>[:thinking]` runs on pi under its own name, with its `tools`, `disallowedTools`, `skills`, `effort`, `maxTurns`, `background` and `omitClaudeMd` mapped onto pi.

### Changed

- `/pi profile add` writes an agent file. Profiles stored by earlier versions move to `~/.claude/agents/` at session start.

## [0.2.0] - 2026-11-12

### Added

- Stall recovery: a run whose provider goes silent, or fails with a transient error, is resumed by forking its pi session, with a doubled stall limit on each retry and `/pi fallback` models from the second retry on.

## [0.1.0] - 2026-10-31

### Added

- `pi:agent` and `pi:explore` subagents through the Agent tool, in the foreground with a live row or in the background with a task notification.
- `/pi` to pick the default model, map the Agent tool's model tiers, and add profiles.
- Watchdogs for hung tools and runaway runs, and the `using-pi-subagents` skill.

[0.6.0]: https://github.com/tistaharahap/claude-to-pi/compare/196e023...HEAD
[0.5.0]: https://github.com/tistaharahap/claude-to-pi/compare/32e990d...196e023
[0.4.0]: https://github.com/tistaharahap/claude-to-pi/compare/2a729c4...32e990d
[0.3.0]: https://github.com/tistaharahap/claude-to-pi/compare/14287fa...2a729c4
[0.2.0]: https://github.com/tistaharahap/claude-to-pi/compare/df4a4fb...14287fa
[0.1.0]: https://github.com/tistaharahap/claude-to-pi/commits/df4a4fb
