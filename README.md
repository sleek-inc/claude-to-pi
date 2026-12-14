# Claude to Pi

A Claude Code plugin that runs subagents on [pi](https://github.com/badlogic/pi-mono), the multi-provider coding agent, so Claude can hand work to OpenAI, OpenRouter, or any other provider/model pi supports. It works through the normal `Agent` tool: pi subagents show up in Claude's agent list, run with a live progress row in the transcript, and return through the standard subagent hand-back.

What a pi subagent can do, beyond running:

- **Take follow-ups.** Claude continues a pi agent with `SendMessage`, and a run you interrupt with Esc keeps its work ([Following up](#following-up)).
- **Work in a copy.** `isolation: "worktree"` gives each agent a git worktree of its own, so several models can try the same task side by side ([Isolated runs](#isolated-runs)).
- **Show what it changed and cost.** Reports end with the files pi actually changed, and `/pi runs` lists runs, stops them and totals spend per model, with an optional cost cap ([What a run changed](#what-a-run-changed), [Runs, cost and stopping](#runs-cost-and-stopping)).
- **Respect your Claude Code setup.** Your permission `deny` rules apply inside pi, and pi gets the project's MCP servers ([Claude Code's rules and servers inside pi](#claude-codes-rules-and-servers-inside-pi)).
- **Recover and explain.** Stalled providers are retried without losing work, and `/pi doctor` checks the whole setup ([Stalled providers](#stalled-providers-openrouter), [Choosing providers and models](#choosing-providers-and-models)).

Any Claude Code agent file can run on pi: give it a pi model.

```markdown
# .claude/agents/reviewer.md
---
name: reviewer
description: Reviews diffs for correctness bugs. Use after any non-trivial change.
model: pi:openai/gpt-5.5
effort: high
tools: Read, Grep, Glob
---
You are a strict code reviewer…
```

## Install

```
/plugin install pi --marketplace sleek-inc/claude-to-pi
```

or from a shell: `claude plugin install pi --marketplace sleek-inc/claude-to-pi`.

Installed it from `tistaharahap/claude-to-pi`? The repository moved to `sleek-inc/claude-to-pi`. Your install keeps working and updating, because GitHub forwards the old address, so you don't have to do anything. To follow the new address anyway, do both of these:

1. In `~/.claude/settings.json`, change `repo` in the `claude-to-pi` entry under `extraKnownMarketplaces` to `sleek-inc/claude-to-pi`.
2. Run `claude plugin marketplace add sleek-inc/claude-to-pi`.

That keeps the plugin and its options. Without the first step, Claude Code refuses the second, and the install command above too, because `claude-to-pi` is already added from another source. Removing the marketplace and installing again also works, but it deletes the plugin's saved options and data.

For development, load it from a checkout: `claude --plugin-dir /path/to/claude-to-pi`.

Requirements: `pi` on your `PATH` (or set the plugin's `piPath` option), with at least one provider signed in (`pi auth login <provider>`). `/pi doctor` checks all of it. Tested with pi 1.5 to 1.8.

## Using it

Ask for it the way you would ask for any subagent:

> Use a pi agent to find every place we parse dates and summarize the formats.

Claude picks one of these agent types:

| Agent type | What it does |
| --- | --- |
| `pi:agent` | General-purpose: reads, runs commands, edits files (pi's full tool set, with pi's MCP servers and the ones Claude Code has for the project). |
| `pi:explore` | Read-only: `read`, `grep`, `find`, `ls`. |
| `<name>` | Any agent file whose `model` is `pi:<provider>/<model>[:thinking]` (see below). |

The `Agent` tool's own parameters still apply:

- `model: "haiku" | "sonnet" | "opus" | "fable"` picks the pi model you mapped to that tier with `/pi tier`. Unmapped tiers use the default.
- `effort: "low" … "max"` sets pi's `--thinking` level.
- `isolation: "worktree"` runs pi in a git worktree of its own, so it can't touch your checkout (see [Isolated runs](#isolated-runs)).
- `run_in_background: true` returns right away. Progress streams to an output file Claude can read, and the final report comes back as a task notification when pi finishes. Some sessions' Agent tool has no `run_in_background`; see the `background` option below.

## Following up

A pi agent doesn't end with its report. Its pi session is kept, so Claude can send it a follow-up with the `SendMessage` tool, the way it continues one of its own subagents:

> Ask that pi agent which of those call sites are covered by tests.

- The Agent result carries the agent's id (`agentId: pi-…`). `SendMessage` with `to` set to that id (or to the `name` the Agent call gave the agent, in sessions whose Agent tool takes one) continues the same pi conversation: same model, tools and instructions, with everything the agent already read and did.
- A follow-up runs in the background. The `SendMessage` call returns at once, and the agent's answer arrives as a task notification.
- A message to an agent that is still running waits and is delivered when that run ends. Several waiting messages are delivered together.
- A run that failed with work done, or that you interrupted, can be continued the same way ("carry on").
- The newest 20 agents stay reachable, until the session ends. A message to one that is gone is refused, and says so.

**Esc keeps the work.** Interrupting a foreground pi run stops pi but keeps its session. Claude Code gives the interrupted call a fixed "rejected" result, whatever a plugin answers. So the plugin hands Claude the rest (the agent's tool steps, everything it had written, and its id) as context with your next prompt. Say "continue it" and Claude sends the agent a message, or "start over" and it won't.

## Isolated runs

With `isolation: "worktree"` on the Agent call, or `isolation: worktree` in an agent file, pi works in a git worktree that Claude Code makes for that agent (under `.claude/worktrees/`, on a branch of its own). Your checkout isn't touched. That is what makes it safe to give the same task to several models at once and keep the best result:

> Have qwen, deepseek and gpt-mini each fix the flaky test in a worktree of their own, then compare their diffs.

- The copy starts from your last commit. Uncommitted changes, and files git doesn't track (`.env`, `node_modules`), are not in it.
- When the run ends, the report says where the copy is and what it holds, read from git itself, so it covers what pi's commands changed as well as its edits. The Agent result carries `worktreePath` and `worktreeBranch`.
- A copy the run left clean is removed. One that holds work stays until you merge or remove it: commit there and merge the branch, or `git worktree remove --force` the folder.
- A follow-up to the agent works in the same copy.
- Outside a git repository, the call is refused instead of running in your folder. `isolation: "remote"` is not supported.

## What a run changed

A model's report says what it thinks it did. The plugin adds what pi's own tool events show: a report ends with the files pi's `edit` and `write` calls changed, with the lines added and removed, counting only calls pi reported as done.

```
[pi bridge: the 2 files pi changed, from its own edit and write calls: src/a.ts (1 edit, +2 −1); README.md (written, +2 −0).]
```

Commands pi runs through `bash` can change files too, and those are not in pi's events. The line says so when the run used `bash`. An isolated run reports its worktree's git status instead, which covers everything.

## Runs, cost and stopping

| Command | Effect |
| --- | --- |
| `/pi runs` | Opens the runs view: each run that is going, with a Stop button, then the runs that ended and what each model has spent. Where no pane can be shown it prints the list. |
| `/pi runs list` | Prints the list. |
| `/pi runs stop <agent id>` | Stops that agent's run. The start of an id is enough when it means one agent. |
| `/pi runs stop all` | Stops every run that is going. |
| `/pi runs reset` | Sets the spend totals back to zero. |

```
Running (1):
  pi-435b7613-4c9  pi:agent: Long nap  [running]  openrouter/deepseek/deepseek-v4.1-flash · 3s · 1 tool use · 2.0k tokens · $0.0002 · background
Ended (newest 1):
  pi-e876e147-e96  pi:agent: Edit notes  [completed]  openrouter/deepseek/deepseek-v4.1-flash · 4s · 3 tool uses · 8.3k tokens · $0.0003 · foreground
Spent this session, by model:
  openrouter/deepseek/deepseek-v4.1-flash: 1 run, 8.3k tokens, $0.0003
```

- **Stopping keeps the work.** A stopped run reports back as stopped, with what the agent had written, and its session is kept: a `SendMessage` continues it. This is how a background run is stopped, since Esc doesn't reach it.
- **Spend** is what pi reports for each request, summed by model for this session and over all sessions. A provider that reports no cost shows `$0`.
- **A cost cap.** Set the `maxRunCostUsd` option and a run is stopped before the model turn it has no money left for. pi reports cost when a turn ends, so a run ends within one turn of the cap, and a turn that spends the last of it still returns its answer. A follow-up to the agent is a new run with a cap of its own.

## Claude Code's rules and servers inside pi

pi runs its own tools, so Claude Code's permission system doesn't see what a pi agent does. The plugin closes part of that gap with a small pi extension it ships (`pi/bridge.ts`) and loads into the pi runs it starts. It brings two things across.

**Your deny rules.** The `permissions.deny` rules of your Claude Code settings (user, project, local and managed, merged) are applied to pi's tool calls. A call that breaks one is blocked before it runs, the model inside pi is told which rule it broke, and the report counts blocked calls by rule.

| Rule | Applies to pi's |
| --- | --- |
| `Bash(cmd *)`, `Bash(cmd:*)`, `Bash(exact command)`, `Bash` | `bash`, on each part of a compound command (`a && b`, pipes, `$(…)`, loop and condition bodies) |
| `Read(path)`, `Read` | `read`, and `grep`, `find` and `ls` by the folder they search |
| `Edit(path)`, `Write(path)`, `Edit`, `Write` | `edit` and `write` |
| `Grep`, `Glob`, `LS` | `grep`, `find` and `ls` |
| `mcp__server`, `mcp__server__*`, `mcp__server__tool` | pi's MCP tools of that server |

Paths are anchored as in Claude Code: `./x` and `x` at the folder pi runs in, `/x` at the project, `~/x` at your home, `//x` at the file system's root, with `*` inside one folder and `**` across folders.

**Claude Code's MCP servers.** A pi run gets the servers Claude Code has for the project, for that run only:

- the project's `.mcp.json` servers **that you approved in Claude Code** (`enabledMcpjsonServers` or `enableAllProjectMcpServers`, and not turned off), since that file comes with the repository;
- the servers you added yourself, for the project or for every project (`claude mcp add`, kept in `~/.claude.json`).

Entries are handed to pi as they are, so `${VAR}` in `env` and `headers` is filled in by pi from the environment. An agent file's `mcpServers` list narrows the run to the servers it names. A server of the same name in pi's own `mcp.json` wins.

`/pi doctor` lists the rules and the servers that reach pi runs, and the servers that don't with the reason. The options `denyRules` and `shareMcpServers` turn either part off.

What this does not do:

- **It is not a sandbox.** Like Claude Code's own rules, a `Read` or `Edit` rule covers the file tools, not what a `bash` command reads or writes, and a `Bash` rule matches the command as written. A search of a folder can return lines from a denied file inside it.
- **`ask` and `allow` rules, permission modes and prompts don't apply.** Nobody can be asked from inside a pi run. Only `deny` is enforced.
- **Rules for tools pi doesn't have** (`WebFetch`, `WebSearch`) change nothing.
- **OAuth servers** need a sign-in, which a pi run can't ask for, and Claude Code's own sign-in isn't shared with pi. Such a server stays disconnected in a run unless pi holds a sign-in for it: add it to pi itself (`pi mcp add`, then `pi mcp login`). The older SSE transport isn't supported by pi.
- If the settings can't be read, a run is refused instead of started without your rules.

## Agent files on pi

Claude Code reads agent files from `.claude/agents/` in the project (and its parent folders) and from `~/.claude/agents/`. Set an agent's `model` to `pi:` followed by a pi model reference and it runs on pi. Claude Code lists it under its own name with its own description, and Claude calls it like any other agent: `Agent({ subagent_type: "reviewer", … })`. Everything else about the file works the way Claude Code reads it, as far as pi can do it:

| Field | On pi |
| --- | --- |
| body | Appended to pi's own system prompt, after a short subagent brief. |
| `model: pi:<provider>/<model>[:thinking]` | `--model` (and `--thinking`). The Agent call's `model` alias doesn't change it. |
| `effort` | pi's thinking level, unless the model reference sets one. The Agent call's `effort` wins over both. |
| `tools` | pi's allowlist: `Read`→`read`, `Grep`→`grep`, `Glob`→`find`+`ls`, `LS`→`ls`, `Bash`→`bash`, `Edit`/`MultiEdit`→`edit`, `Write`→`write`, `mcp__server__tool` (or `mcp__server` for all of a server's tools) → pi's MCP tool of that name. Tools with no pi equivalent (`WebFetch`, `WebSearch`, …) are left out, and the report says which. Without `tools`, the agent gets all of pi's tools. |
| `disallowedTools` | pi's denylist, mapped the same way. |
| `skills` | Each skill's `SKILL.md` (from `.claude/skills/<name>/` in the project or in `~/.claude`) is preloaded into the agent's prompt. |
| `omitClaudeMd: true` | `--no-context-files`: pi skips `AGENTS.md`/`CLAUDE.md`. |
| `background: true` | The run goes to the background, as if the call set `run_in_background: true` (the plugin's `background: "never"` still keeps it in the foreground). |
| `maxTurns` | The run stops before turn `maxTurns + 1` and returns what it has, marked as possibly partial. |
| `isolation: worktree` | The agent always runs in a git worktree of its own (see [Isolated runs](#isolated-runs)). `isolation: remote` is refused. |
| `mcpServers` | A list of server names: the run gets those, of the MCP servers Claude Code has configured for the project, instead of all of them. A name that isn't configured, or a project server you haven't approved, is left out and the report says so. A server written out in the file itself is not run. |
| `hooks`, `permissionMode`, `memory` | Not applied. The report ends with a note that says so. |
| `color`, `initialPrompt`, `autoCompactWindow` | Ignored. |

**MCP servers.** A pi agent has the MCP servers configured in pi itself (`pi mcp add <name> …`, `pi mcp list`) and, for the run, the ones Claude Code has for the project (see [Claude Code's rules and servers inside pi](#claude-codes-rules-and-servers-inside-pi)). An agent file's `mcpServers` picks among Claude Code's. Which tools an agent can call follows Claude Code's rule for `tools`: without a `tools` list the agent gets all of them; with one, only the MCP tools it names (and none, with pi's MCP turned off, when it names none). `pi:agent` gets them all; `pi:explore` none.

**Trust.** Claude Code only runs in a folder you trusted (under `claude -p`, trust is implied), so pi runs with `--approve` and trusts the project's own `.pi/` files too.

**Without the plugin.** An agent file with a `pi:` model still loads, but when the plugin isn't there to catch the call, Claude Code sends the model name to the Claude API and the run fails with `model_not_found`. It never quietly runs on Claude.

**Only through the Agent tool.** A pi agent started any other way (a workflow script's `agent()`, a teammate, another plugin's spawn) is refused with a message that says to use the Agent tool. `claude --agent <name>` (a pi agent as the main session) is not supported and fails as above.

To design one with Claude, ask for it ("make me a pi agent that reviews migrations like …"). The `creating-pi-agents` skill runs it as a brainstorming session: the job, then easy or advanced mode, then the persona's character, taste and conviction, and a model picked from what pi lists. It can model the agent on a real person or a blend of people, researching a public figure's published work and interviewing you about a private one. It shows you the full file and writes nothing until you say so. `/pi profile add` writes a minimal file for you (next section). `/pi status` and `/pi profile list` list the pi agent files and warn about fields pi won't apply. Profiles from earlier versions of the plugin are moved to `~/.claude/agents/<name>.md` the first time a session starts, and calls to `pi:<name>` still reach them.

## Options

Set these in the plugin's settings (`claude plugin configure pi`):

| Option | Default | What it does |
| --- | --- | --- |
| `piPath` | `pi` | The pi executable. |
| `isolate` | `true` | Run pi with `--no-extensions --no-skills --no-prompt-templates --no-themes`. |
| `background` | `auto` | `auto`: run in the background when the call sets `run_in_background: true`, or when this session's Agent tool has no `run_in_background` parameter; otherwise run in the foreground. `always`: every pi run is a background task. `never`: every pi run is in the foreground. |
| `stallTimeoutSec` | `90` | A run that gets nothing from the model for this many seconds while pi waits on it counts as stalled: pi is stopped and the run resumes in a fresh pi session. Doubles on each retry. The pause before one of pi's own retries isn't counted, and a compaction gets `idleTimeoutSec` when that is longer. |
| `stallRetries` | `2` | How many times a stalled run (or one that hit a transient provider error: timeout, dropped stream, 429, 5xx) is resumed before it fails. Each `/pi fallback` model gets one retry of its own. `0` turns retrying off. |
| `idleTimeoutSec` | `180` | Kill a run whose pi tool (a long build, a test suite) prints nothing for this many seconds. |
| `maxRunMinutes` | `30` | Kill a run that is still going after this many minutes, retries included. |
| `denyRules` | `true` | Apply the deny rules of your Claude Code permission settings inside pi runs. |
| `shareMcpServers` | `true` | Give pi runs the MCP servers Claude Code has for the project. Off: pi's own servers only, plus the ones an agent file names. |
| `maxRunCostUsd` | `0` | Stop a run once it has spent this many US dollars, as pi reports the cost. `0`: no cap. See [Runs, cost and stopping](#runs-cost-and-stopping). |

**The `background` trade-off.** A foreground run hands its report straight back in the same turn, but it blocks that turn until pi finishes, and several parallel foreground runs block it until the slowest one ends. A background run frees the turn right away, but the report arrives later as a task notification, so Claude has to wait for it or carry on without it. In sessions where the Agent tool has no `run_in_background` parameter (some background jobs, or background tasks disabled), Claude can't ask for a background run. `auto` then assumes the run may be long and backgrounds it rather than silently blocking. The plugin reads this from the Agent tool's description, the only part of its schema a plugin can see. Use `never` if you'd rather keep results inline and watch the live rows, or `always` if every pi run should be a background task.

The plugin also ships two skills. `creating-pi-agents` designs new pi agent files with you (see [Agent files on pi](#agent-files-on-pi)). `using-pi-subagents` teaches Claude when to send work to pi and how to do it. It covers choosing a model with `/pi` (Claude can't pick a pi model through the Agent call), confirming the model that actually ran via `resolvedModel`, comparing several models side by side, and what pi agents don't support.

## Choosing providers and models

| Command | Effect |
| --- | --- |
| `/pi` | Opens the model picker: filter pi's model list, choose a thinking level, and set the default, a tier, or an agent file's model. |
| `/pi status` | Shows which models the pi agent types and pi agent files use. |
| `/pi runs` | Lists pi runs with their cost, stops them, and shows what each model has spent (see [Runs, cost and stopping](#runs-cost-and-stopping)). |
| `/pi doctor` | Checks the setup: that pi runs, its version, and for every model named (default, tiers, fallbacks, agent files) that its provider is signed in and pi lists the model. Each problem comes with its fix. |
| `/pi model openai/gpt-5.5:high` | Sets the default for `pi:agent` and `pi:explore` (`/pi model reset` goes back to pi's own default). |
| `/pi openrouter/qwen/qwen3-coder` | Shorthand for `/pi model …`. |
| `/pi tier haiku openai/gpt-5.4-mini` | Calls with `model: "haiku"` on `pi:agent`/`pi:explore` run that model. |
| `/pi profile add fast openai/gpt-5.4-mini:low --read-only Quick lookups` | Writes `.claude/agents/fast.md` with `model: pi:openai/gpt-5.4-mini:low` (and `tools: Read, Grep, Glob` for `--read-only`). Add `--user` to write `~/.claude/agents/fast.md` instead. Claude Code may list a new file only after a restart. |
| `/pi profile rm fast [--user]` / `/pi profile list` | Removes a pi agent file (never one on a Claude model), or lists them. |
| `/pi fallback add openai/gpt-5.4-mini` | Adds a fallback model for stalled runs (`rm <ref>`, `clear`, `list`). |

Model references use `provider/model[:thinking]`, the same format as `pi --model`. Settings persist across sessions. The status line shows the current default (`π openai/gpt-5.5`).

`/pi doctor` prints one line per check:

```
pi executable
  ✓ pi 1.8.0
Models
  ✗ openai/gpt-5.5 (default, agent reviewer): provider openai is not signed in (credentials_not_configured)
      → pi auth login openai
  ✓ openrouter/qwen/qwen3-coder (tier haiku)
This session
  ✓ SendMessage is here: a finished pi agent can be continued with a message to its id
  ✓ background: "auto" (a pi run goes to the background when the call asks for it)
1 problem to look at.
```

The plugin also looks at pi once when a session starts, and says so if pi doesn't run or is older than 1.5.

## Stalled providers (OpenRouter)

OpenRouter forwards each request to one of several upstream providers, and now and then that provider accepts the request and then sends nothing for minutes. The plugin recovers from this on its own:

1. **It tells a stall from slow work.** While pi waits on the model, silence past `stallTimeoutSec` (90 s) means the provider has stalled. While one of pi's tools runs, silence is normal, and only `idleTimeoutSec` (180 s) applies.
2. **It resumes, it doesn't restart.** Every run keeps a pi session in a temporary folder. On a stall, the bridge stops pi and runs `pi --fork <session>` with a short "continue where you stopped" prompt. The new run keeps everything the model and its tools had already done. The forked session also has a new session id, so OpenRouter routes it from scratch (pi pins an OpenRouter session to one upstream for caching), which usually means a different upstream provider.
3. **It backs off.** Each retry doubles the stall limit (90 s, 180 s, 360 s), so a model that legitimately thinks in silence for a long time still gets through.
4. **It can switch models.** The first retry keeps the model. Later retries move through the models you added with `/pi fallback add <ref>`, keeping the run's thinking level unless the fallback sets its own.
5. **Transient errors count too.** Timeouts, dropped streams, 429s and 5xx errors that pi itself gave up on are retried the same way. Errors such as an unknown model, a 401 or a bad request are not.

6. **pi's own pauses don't count.** pi retries a failed request by itself after a pause, and compacts a long conversation with one request that streams nothing. The pause pi announces is not counted as silence, and a compaction gets the longer `idleTimeoutSec`. The live row says which is going on (`⟳ pi is compacting its context`).

The live row shows `⟳ provider stalled · retry 1/2` while a retry runs. The final report ends with a one-line note listing the failed attempts and the model the run finished on, so Claude (and you) can see it happened. If every retry fails, the error lists each attempt and keeps the pi session, with how to continue it: a `SendMessage` to the agent, or the command to do it by hand. Session folders, and the output files of background runs, live in a folder of your own under the temp directory (`$TMPDIR/claude-pi-<your user id>`, or under `/tmp` when `TMPDIR` is not set), open to you alone: a finished agent's is removed when the Claude Code session ends, a failed or interrupted one's is left for you.

To make stalls rarer in the first place, tell OpenRouter how to pick upstream providers. pi passes `openRouterRouting` through as OpenRouter's [provider routing preferences](https://openrouter.ai/docs/guides/routing/provider-selection). In `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "openrouter": {
      "compat": { "openRouterRouting": { "sort": "throughput" } }
    }
  }
}
```

`"sort": "latency"` favours quick first tokens. `"ignore": ["SomeProvider"]` skips an upstream that keeps stalling for you. The setting also applies when you use pi directly, not only to subagents.

## How it works

The plugin is a Claude Code hooks module (`hooks/register.tsx`). The pure logic (argv, the event stream, the background decision, watchdogs, error messages, which agent a message means) lives in `hooks/pi.ts`, the checks behind `/pi doctor` in `hooks/doctor.ts`, the runs list and spend totals in `hooks/runs.ts`, and which MCP servers a run gets in `hooks/mcp.ts`. `pi/` holds what runs inside pi: the extension (`pi/bridge.ts`) and the rule matching it shares with the plugin (`pi/rules.ts`).

1. **Agent types.** `$.agent.register` declares `pi:agent` and `pi:explore`, so they appear in Claude's agent listing like built-in agent types. Agent files are Claude Code's own: it lists them itself.
2. **Dispatch.** A `tool.call` hook on `Agent` handles every `pi:*` call and every call whose agent file has a `pi:` model. It finds that file the way Claude Code does (the project's folders closest first, then `~/.claude/agents/`, with `agent.offer` telling it which scope the listed agent came from), maps its fields onto pi's flags, and decides foreground or background (the `background` option). It then runs `pi --print --mode json --session-dir <temp> …` through `$.process.spawn` and folds pi's JSON event stream into a run tally (tool calls, tokens, cost, the final message). An `agent.spawn` hook refuses pi agents started any other way.
3. **Result.** A foreground run returns a real `Agent` `completed` record (`resolvedModel: "pi:<provider>/<model>"`, token usage, tool stats with the lines added and removed, `canContinueAgent`, and `worktreePath` for an isolated run), so Claude Code treats the report like any other subagent's. The report ends with the bridge's own notes: the files pi's `edit` and `write` events show it changed, calls a deny rule blocked, and anything a retry or an agent-file field needs saying. A background run returns `async_launched` with an `outputFile` at once, writes progress to that file every few seconds, and submits a `<task-notification>` with the final report (or the error) when pi ends.
4. **Live row.** A `ui.render` hook on the `Agent` tool row draws pi's tool calls, tokens, cost and elapsed time while a foreground run is in progress. The row redraws at least once a second even when pi prints nothing (a long model turn with no tool calls), so the elapsed time keeps ticking. Once the run finishes, the native row takes over.
5. **Watchdogs.** On the same one-second beat the bridge checks three limits: no pi JSON event while pi waits on the model for `stallTimeoutSec` (default 90 s), no event while a pi tool runs for `idleTimeoutSec` (default 180 s), and a wall-clock cap of `maxRunMinutes` (default 30 min). A stall, or a transient provider error, is retried by forking the run's pi session (see [Stalled providers](#stalled-providers-openrouter)). Anything else, or a stall that outlasts the retries, kills pi and returns an error with the model, the elapsed time, the partial tally, the last tool step, the earlier attempts and the last 5 lines of pi's stderr. A stuck run never just hangs.
6. **Errors.** The error says which way the run ended: interrupted by the user (Esc), stopped from `/pi runs`, stopped at the cost cap, stopped by a watchdog (stall, idle or wall-clock), a provider/model error from pi (unknown model, 4xx, rate limits), a bad pi exit, pi not starting at all, or refused before it started because the deny rules could not be read. Each comes with a hint on what to do next, and with how to continue the agent when its session was kept.
7. **Esc** interrupts a foreground run and kills the pi process. The run's session is kept, and a `prompt.submit` hook attaches what the agent had done to your next prompt as context for Claude.
8. **Worktrees.** For an isolated run the plugin asks the engine for a worktree (`$.vcs.isolate`), starts pi in it, reads what it holds when the run ends (`$.vcs.status`), and hands a clean one back (`$.vcs.release`).
9. **Stops and the cost cap.** Each run carries an abort signal that `/pi runs stop` fires. The cost cap is checked as each model turn starts, from the costs pi has reported.
10. **Rules and servers.** Before a run the plugin reads Claude Code's merged settings (`$.settings.read`), the project's `.mcp.json` and `~/.claude.json`, and hands pi a config for that run in the `PI_CLAUDE_BRIDGE` environment variable. Its extension (`-e <plugin>/pi/bridge.ts`, which loads with `--no-extensions` too) registers the servers with `pi.registerMcpServer` and blocks denied calls from pi's `tool_call` event. A blocked call shows in pi's event stream, which is how the report counts them.
11. **Follow-ups.** A `session.send` hook answers a `SendMessage` addressed to a pi agent. It runs `pi --session-id <the agent's session>` with the message as the prompt, in the background, and reports back with a `<task-notification>`. Messages to anyone else pass through untouched.

By default pi runs isolated (`--no-extensions --no-skills --no-prompt-templates --no-themes`) so packages you use in interactive pi don't hijack subagent runs. pi's built-in MCP support is loaded back by name (`-e builtin:mcp -e builtin:codemode -e builtin:tool-search`) for runs that may use MCP, and turned off with `--no-mcp` for the rest. pi still reads `AGENTS.md`/`CLAUDE.md` unless the agent file sets `omitClaudeMd`. Turn isolation off with the `isolate` option.

## Caveats

- pi runs its own tools, so **Claude Code's permission prompts don't apply inside a pi subagent**, and an agent file's `permissionMode` and `hooks` are not applied. Your `deny` rules are applied (see [Claude Code's rules and servers inside pi](#claude-codes-rules-and-servers-inside-pi)), but `ask` and `allow` rules are not, and none of it is a sandbox. Use `pi:explore`, or an agent file whose `tools` are read-only (`Read, Grep, Glob`), when you want a run that can't change anything. This matters more for background runs, which nobody watches, and for agent files that come with a repository you cloned.
- A foreground pi call blocks Claude's turn until pi finishes, and parallel foreground calls block it until the slowest one ends. The live rows keep ticking, but for long work prefer background runs.
- With `background: "auto"`, a session whose Agent tool lacks `run_in_background` runs **every** pi call in the background, short ones included. That costs an extra round trip for a quick lookup. Set `background: "never"` to opt out.
- A follow-up always runs in the background and answers through a task notification, even when the first run was in the foreground. A session without the `SendMessage` tool can't send one (`/pi doctor` says whether it's there).
- The stall watchdog can stop a model that legitimately thinks in silence for more than 90 s. The run is resumed rather than lost, and each retry waits twice as long, but the silent thinking is redone. Raise `stallTimeoutSec` for such models.
- A resumed run starts a new pi session, so the provider's prompt cache starts cold and the retry re-reads the conversation so far. A tool call that was cut off has no result in the session; pi tells the model, which checks its effect before running it again.
- Background runs aren't tied to Esc. Stop one with `/pi runs stop`; otherwise only the watchdogs, the cost cap or the session ending do.
- The cost cap and the spend totals rely on the cost pi reports, which comes from the provider's prices as pi knows them. Treat them as estimates.
- An isolated run starts from your last commit, without uncommitted changes or untracked files, so a project that needs an install step needs it again in the copy.
- An agent file's `mcpServers` names servers Claude Code has configured. A server written out in the file itself isn't run.
- A pi agent file only runs through the Agent tool: workflows, teammates and `claude --agent` can't run it on pi.
- `pi --list-models` only lists providers pi can see. Sign in with pi first.

## Development

```
claude plugin validate .
claude plugin test .
```

Tests live in `tests/`. `tests/pi.test.ts` covers the pure logic: stream, argv, options, the background decision, watchdogs and failure messages. `tests/agents.test.ts` covers agent files: frontmatter, the field and tool mapping, which file wins, and the files `/pi profile` writes. `tests/doctor.test.ts` covers the checks behind `/pi doctor`, `tests/runs.test.ts` the runs list and the spend totals, `tests/rules.test.ts` the deny rules and the pi extension, and `tests/mcp.test.ts` which MCP servers a run gets. `tests/register.test.tsx` drives the hooks against the engine's test kit, with fake `pi` processes behind `process.spawn` on a mocked clock (slow, silent, hung, stalled-then-resumed, failing-over, compacting and parallel runs, follow-ups and queued messages, isolated, capped and stopped runs) and agent files in an in-memory file system.

CI runs both commands on every pull request and on every push to main. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
