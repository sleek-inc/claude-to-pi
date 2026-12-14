# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

A Claude Code plugin (named `pi`; the repo is also its own marketplace) that runs subagents on the [pi](https://github.com/badlogic/pi-mono) coding agent through the normal `Agent` tool. `README.md` is the full user-facing spec of options, `/pi` commands, agent-file fields and caveats; keep it in step with behaviour changes.

## Commands

```
claude plugin validate .      # manifest + static read of the hooks module (which hooks and $ calls it uses)
claude plugin test .          # all tests
claude --plugin-dir .         # try it in a live session (needs `pi` on PATH)
```

- There is no `package.json`, build step or linter; Claude Code loads the TypeScript directly.
- `claude plugin test` takes only a plugin folder: no file argument, no name filter, and `test.only` doesn't exist. To run one test file, copy the repo to a temp directory, delete the other `*.test.*` files there, and run `claude plugin test <copy>`.
- `tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which is gitignored and absent from a fresh clone, so `tsc` doesn't work there.
- `validate` may report a missing icon; that is a plugin-directory check and doesn't fail validation.
- CI (`.github/workflows/ci.yml`) installs Claude Code and runs the two commands above; neither needs a signed-in account. Add an entry to `CHANGELOG.md` and bump `version` in `.claude-plugin/plugin.json` with a release.
- To type-check without `.claude-plugin/types/`, point a scratch `tsconfig.json` (the options are in the header of the engine's type file, which the `plugin-authoring` skill writes) at that file and at `hooks`, `pi`, `types` and `tests`. `tsc` does not catch what the engine refuses at load, so run the tests too.
- To try a change against a real pi without a terminal, drive `claude -p --plugin-dir . --input-format stream-json --output-format stream-json --verbose` from a script: slash commands and Agent calls work as user messages, and a `control_request` with `subtype: "interrupt"` stands in for Esc. A scratch project with its own `.claude/settings.json` and `.mcp.json` keeps deny rules and MCP servers out of your own settings. Run `/pi runs reset` afterwards: a `--plugin-dir` copy shares the installed plugin's store, spend totals included.

## Architecture

The split that matters is pure vs. effectful:

- `hooks/pi.ts`: pure logic for a pi run (model refs, argv, folding pi's JSON event stream into a `RunTally`, background decision, watchdogs, retry policy, failure messages). Never touches `$`.
- `hooks/doctor.ts`: pure logic for `/pi doctor` and the version check at session start (pi versions, which models the setup names, whether pi can run each). Never touches `$`.
- `hooks/mcp.ts`: pure logic for which of Claude Code's MCP servers a pi run gets, and the config handed to the pi extension. Never touches `$`.
- `pi/rules.ts` and `pi/bridge.ts`: what runs **inside pi**. `bridge.ts` is a pi extension the plugin loads into its runs (`-e`); `rules.ts` is the deny-rule matching, which the hooks and tests import too. `rules.ts` is read by two runtimes (pi on Node, and Claude Code's engine with no Node), so it imports nothing and touches no global.
- `hooks/runs.ts`: pure logic for `/pi runs` (the runs list, spend by model, which runs a stop means). Never touches `$`.
- `hooks/agents.ts`: pure logic for agent files (a hand-written YAML-subset frontmatter parser, Claude→pi tool mapping, which file wins for a name). Never touches `$`.
- `hooks/register.tsx`: the only module `hooks/hooks.json` loads. All side effects go through the engine interface `$` (`$.fs`, `$.process`, `$.clock`, `$.store`, `$.ui`, …) rather than Node APIs, which is what lets tests mock them.
- `types/index.d.ts`: shared types, plus the `PluginState` augmentation that types the plugin's atoms.

### Life of an Agent call

1. The `tool.call` hook on `Agent` calls `resolveTarget`. `pi:agent`/`pi:explore` are planned from settings (`planRun`). Any other name is looked up in `.claude/agents/` files, and is pi's only if the winning file's `model` starts with `pi:`. Everything else goes to `next(e)` untouched.
2. The result is a `RunPlan`, the common form both kinds of agent reduce to; `buildArgv` turns it into pi flags.
3. With `isolation: "worktree"` (on the call or in the agent file) `makeWorktree` gets the agent a copy from the engine, and pi is started in it.
4. `runPi` is the core loop. Before the first attempt `bridgeFor` builds what the pi extension applies in this run (deny rules, MCP servers). The loop then races pi's output against a 1 s tick that redraws the live row and checks the watchdogs. On a stall or transient provider error it kills pi and resumes by `--fork`ing the run's session, with a doubled stall limit and, from the second retry on, fallback models. pi's own pauses are not stalls: the delay it announces before a retry of its own (`quietMsOf`) is not counted, and a compaction gets the idle limit (`silenceLimit`). The cost cap and `maxTurns` end a run at a `turn_start`; Esc and `/pi runs stop` end it through abort signals.
5. When pi is done, `runPi` works out what the run changed (the worktree's status, else `changeSummary` from pi's own `edit` and `write` events), adds the run's spend to the totals (`recordSpend`: this session's in `spendAtom`, every session's in `$.store` under `spend`), and builds the failure message if there is one.
6. Foreground runs return a `completed` Agent record. Background runs return `async_launched` at once and later submit a `<task-notification>` through `$.prompt.submit`. `reportNote` appends the bridge's notes to the report either way.
7. Either way the agent becomes a `PiThread` in `threadsAtom`: its plan, its session folder, its worktree and the pi session that holds the conversation. The `session.send` hook answers a SendMessage to it by running pi again on that session (`--session-id`) in the background.

Failures the model should read are returned as `{ deny: message }`, not thrown.

### Constraints that aren't obvious from one file

- A call that belongs to pi must never silently run on Claude. Hence the stub prompt on the registered `pi:*` agents, the `claimed` set consulted by the `tool.call` `.catch`, and the `agent.spawn` hook that refuses pi agents started outside the Agent tool. Conversely, a failed lookup must not block non-pi agents.
- Atoms survive hot reloads. When a stored value's fields change, bump that atom's `shape` tag in `register.tsx`.
- `update` writes compare-and-set, so its callback can run more than once: keep it free of side effects. Whether an agent is running is decided inside the `threadsAtom` callback itself (`status` plus the `runner` stamp of this module load), never from a module variable, so two messages can't start two pi processes on one session. A reload changes the stamp, which is how a run it killed is told from a live one.
- Claude Code answers an interrupted (Esc) tool call with its own fixed "rejected" result and drops the hook's. What an interrupted run did is stored on its thread (`untold`) and attached to the next prompt through `prompt.submit`'s `context`.
- The test kit can't abort a tool call, so the Esc path is tested from its pure parts and from state a test seeds (`fakeState` in `tests/register.test.tsx`).
- A function that is handed `$` must be declared at the top of `register.tsx` (or imported from a file of the plugin): the engine refuses to load a module that passes `$` to a closure defined inside `register`. Pass what the closure needed (such as `threads`) as an argument.
- An isolated run's worktree belongs to the engine: made with `$.vcs.isolate` under the agent's id (asking again answers the same copy, which is how a follow-up gets it back), read with `$.vcs.status`, and handed back with `$.vcs.release` and `isDiscard: false`, so the engine alone decides it is empty enough to remove. pi must be started in the same folder every time, because pi ties a session to its folder.
- `/pi runs stop` works through `threads.stops`, one `AbortController` per running agent, armed when its job is built. `runPi` kills the child itself on that signal; only Esc has the engine do it.
- The pi extension is how Claude Code's deny rules and MCP servers get into a run: `bridgeFor` builds a config per run and passes it as JSON in `PI_CLAUDE_BRIDGE`. The extension cannot call back into the plugin, so everything it needs must be in that config. A blocked call is recognised in pi's event stream by the wording `blockedReason` writes (`blockedRuleOf` reads it back): change the two together.
- Deny rules fail closed: when `$.settings.read()` throws, the run is refused (`cause.kind === 'refused'`), never started without the rules. MCP servers are best effort.
- A project's `.mcp.json` comes with the repository, so its servers reach pi only when the person approved them in Claude Code. Don't loosen that for servers an agent file names: the agent file comes with the repository too.
- The cost cap is checked at `turn_start`, never as cost comes in, so the turn that crosses the cap still ends as an answer.
- The temp directory is shared on a machine with several users, so a run's files go in the user's own folder there, `claude-pi-<uid>`. `tempDir` has a shell make or check it before every new agent (`tempDirArgv`: owner-only, never a link or someone else's folder, else a fresh `mktemp` one) and refuses the run when none can be made. The plugin removes only what `isSessionDir` matches: change it together with the folder's name.
- A run's session folder is no longer removed when it ends: `settleThread` keeps or prunes it, and `session.end` removes the finished ones.
- A plugin can't see the Agent tool's schema, so whether `run_in_background` exists is inferred from its description text (`tool.describe` hook, `hostExposesBackground`).
- `PiSettings.profiles` is legacy: kept only so `migrateProfiles` can move old profiles to `~/.claude/agents/` at session start.
- User options are declared in `.claude-plugin/plugin.json` (`userConfig`) and read by `readOptions` in `pi.ts`; change both, and the README table.
- Everything the tally knows comes from pi's JSON events, folded in `applyEvent`: tool steps, usage by model, the files `edit` and `write` changed (a call counts only once pi reports it done), pi's own retries and compactions, and calls the extension blocked. A new thing to report starts there, with a recorded event shape in a test.

## Tests

`tests/pi.test.ts`, `tests/doctor.test.ts`, `tests/runs.test.ts`, `tests/mcp.test.ts`, `tests/rules.test.ts` and `tests/agents.test.ts` test the pure modules directly (`rules.test.ts` also drives the pi extension's `install` with a fake pi). `tests/register.test.tsx` drives the hooks through `claude-code/testing`: each test gets `($, on)` and uses `on(...)` to stand in for the engine, with helpers that each fake one part of it: `engine(on, { settings })` (registrations, the mocked clock, and Claude Code's settings), `fakeFs`, `fakePi` and `fakePiAt` (which also records each run's folder and environment), `backgroundHooks` (files, toasts, notifications, removed folders), `fakeVcs` (the engine's worktrees), `fakeState` (the plugin's atoms, to seed a state a test can't reach) and `doctorPi`. A test's `on(...)` calls must all come before its first `$` call, and each event can be answered once, so a helper that answers an event can't be combined with another that does. `tests/fixture.ts` is a trimmed recording of pi's JSON event stream.

## Skills

`skills/` ships to users of the plugin: `using-pi-subagents` (when and how Claude delegates to pi) and `creating-pi-agents` (designing agent files). They describe the plugin's behaviour, so update them alongside it.
