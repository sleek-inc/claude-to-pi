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
- `validate` may report a missing LICENSE and icon; those are plugin-directory checks and don't fail validation.

## Architecture

The split that matters is pure vs. effectful:

- `hooks/pi.ts`: pure logic for a pi run (model refs, argv, folding pi's JSON event stream into a `RunTally`, background decision, watchdogs, retry policy, failure messages). Never touches `$`.
- `hooks/agents.ts`: pure logic for agent files (a hand-written YAML-subset frontmatter parser, Claude→pi tool mapping, which file wins for a name). Never touches `$`.
- `hooks/register.tsx`: the only module `hooks/hooks.json` loads. All side effects go through the engine interface `$` (`$.fs`, `$.process`, `$.clock`, `$.store`, `$.ui`, …) rather than Node APIs, which is what lets tests mock them.
- `types/index.d.ts`: shared types, plus the `PluginState` augmentation that types the plugin's atoms.

### Life of an Agent call

1. The `tool.call` hook on `Agent` calls `resolveTarget`. `pi:agent`/`pi:explore` are planned from settings (`planRun`). Any other name is looked up in `.claude/agents/` files, and is pi's only if the winning file's `model` starts with `pi:`. Everything else goes to `next(e)` untouched.
2. The result is a `RunPlan`, the common form both kinds of agent reduce to; `buildArgv` turns it into pi flags.
3. `runPi` is the core loop. It races pi's output against a 1 s tick that redraws the live row and checks the watchdogs. On a stall or transient provider error it kills pi and resumes by `--fork`ing the run's session, with a doubled stall limit and, from the second retry on, fallback models.
4. Foreground runs return a `completed` Agent record. Background runs return `async_launched` at once and later submit a `<task-notification>` through `$.prompt.submit`.

Failures the model should read are returned as `{ deny: message }`, not thrown.

### Constraints that aren't obvious from one file

- A call that belongs to pi must never silently run on Claude. Hence the stub prompt on the registered `pi:*` agents, the `claimed` set consulted by the `tool.call` `.catch`, and the `agent.spawn` hook that refuses pi agents started outside the Agent tool. Conversely, a failed lookup must not block non-pi agents.
- Atoms survive hot reloads. When a stored value's fields change, bump that atom's `shape` tag in `register.tsx`.
- A plugin can't see the Agent tool's schema, so whether `run_in_background` exists is inferred from its description text (`tool.describe` hook, `hostExposesBackground`).
- `PiSettings.profiles` is legacy: kept only so `migrateProfiles` can move old profiles to `~/.claude/agents/` at session start.
- User options are declared in `.claude-plugin/plugin.json` (`userConfig`) and read by `readOptions` in `pi.ts`; change both, and the README table.

## Tests

`tests/pi.test.ts` and `tests/agents.test.ts` test the pure modules directly. `tests/register.test.tsx` drives the hooks through `claude-code/testing`: each test gets `($, on)` and uses `on(...)` to stand in for the engine, with `engine(on)` (registrations and the mocked clock), `fakeFs` and `fakePi` as helpers. `tests/fixture.ts` is a trimmed recording of pi's JSON event stream.

## Skills

`skills/` ships to users of the plugin: `using-pi-subagents` (when and how Claude delegates to pi) and `creating-pi-agents` (designing agent files). They describe the plugin's behaviour, so update them alongside it.
