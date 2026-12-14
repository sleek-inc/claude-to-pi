---
name: using-pi-subagents
description: Use when the user asks for pi, for a non-Claude model (GPT, Qwen, DeepSeek, Gemini, OpenRouter models), for a second opinion that isn't Claude, for a cheaper model to do delegated work, or for several models to compare answers, when an agent file in .claude/agents/ has a `model: pi:…`, when deciding between pi:agent, pi:explore, a pi agent file and Claude's own subagents, and when following up on, continuing or resuming a pi agent's run (after its report, a failure or an Esc).
---

# Using pi subagents

## Overview

`pi:agent`, `pi:explore`, and every agent file (`.claude/agents/*.md`, `~/.claude/agents/*.md`) whose `model` is `pi:<provider>/<model>[:thinking]` run on the pi coding agent, so the work is done by that pi model, not by Claude. You call them through the normal Agent tool: a pi agent file under its own name (`subagent_type: "reviewer"`), like any other custom agent. pi gets your prompt, works on its own, and its final message comes back as the Agent result. The agent then stays reachable: a `SendMessage` to its `agentId` continues the same pi conversation (see [Following up](#following-up)).

## When to use which

| Situation | Use |
| --- | --- |
| User asks for pi, or for a non-Claude model | A pi agent file that fits the task, else `pi:explore` (read-only) or `pi:agent` (can edit and run commands) |
| User wants a second opinion that isn't Claude | `pi:explore` on that model |
| Read-only research the user wants done cheaply | `pi:explore` |
| The user didn't mention pi or another model | Claude's own tools or agents (`Explore`, `general-purpose`) |
| The task needs Claude Code's permission prompts, or an MCP server that signs in through Claude Code (a claude.ai connector, OAuth) | Claude's own agents. A pi run can't ask the user anything. |
| The task needs an MCP server configured in Claude Code for the project | A pi agent works: it gets the project's approved `.mcp.json` servers and the user's own for the run. `/pi doctor` lists which. |

## Choosing the model

The Agent tool's `model` parameter only accepts Claude aliases, so a pi model can never go there by name. The user picks pi models with `/pi`. You can't run slash commands, so tell the user the exact line to run:

- Default for `pi:agent` and `pi:explore`: `/pi model openai/gpt-5.5`
- A named agent type: `/pi profile add gpt55 openai/gpt-5.5 --read-only`, which writes `.claude/agents/gpt55.md` (`--user`: `~/.claude/agents/`) with `model: pi:openai/gpt-5.5`. Call it as `gpt55`. Claude Code may list a new file only after a restart. Use these when you need several models side by side.
- A new agent with its own persona (a reviewer, a critic, one modeled on a real person): use the creating-pi-agents skill.
- An existing agent file: its `model:` line picks the pi model. The user can change it with `/pi` (the picker lists agent files) or by editing the file.
- A tier: `/pi tier haiku openai/gpt-5.4-mini`. After that, `model: "haiku"` on a pi type runs that model.
- `/pi status` shows the current mapping. `/pi` opens a picker that lists every model pi can reach.

Model references are `provider/model[:thinking]`, for example `openrouter/qwen/qwen3-coder`. `effort` on the Agent call sets pi's thinking level. On an agent file, the call's `model` alias is ignored: the file's model wins.

- For a one-off model, suggest a profile rather than `/pi model`, so the user's default stays as it was.
- When you don't know a model's exact id, don't guess. Ask the user to look it up with `/pi models <word>`, for example `/pi models deepseek`.

When a run fails on the model id or the provider's sign-in, or the user asks whether pi is set up, tell them to run `/pi doctor`: it checks the pi executable, its version, and the sign-in and id of every model set.

If `/pi status` already maps what the user asked for, dispatch straight away. Each result's `resolvedModel` (`pi:<provider>/<model>`) tells you what actually ran. Report it to the user and flag any mismatch.

## Writing the call

- Make the prompt self-contained. pi sees none of this conversation, only your prompt and the repo, including its `AGENTS.md`/`CLAUDE.md`.
- `run_in_background: true` returns at once. Progress goes to the `outputFile` in the result, and the final report arrives later as a task notification. Don't poll the file.
- A foreground pi call blocks your turn until pi finishes. When the provider stalls (common on OpenRouter: nothing from the model for 90 s) or fails with a timeout or 5xx, the plugin resumes the run in a fresh pi session on its own, keeping the work done so far, and moves to any `/pi fallback` models on later retries. A report that ends with a `[pi bridge: … attempt failed …]` note recovered this way, and the note names the model it finished on. A run that keeps stalling, has a tool silent for 3 minutes, or runs past 30 minutes fails, and the error names the model, the elapsed time, the attempts, the last tool step and pi's stderr. Read that error before retrying.

## Isolated runs and what a run changed

- **`isolation: "worktree"`** on the Agent call runs pi in a git worktree of its own, started from the last commit. Use it whenever a pi agent may edit and you don't want the user's checkout touched, and always when several editing agents run at once. An agent file can set `isolation: worktree` itself.
  - The result ends with a `[pi bridge: … git worktree …]` line naming the folder, the branch and the changed files, and carries `worktreePath` and `worktreeBranch`. Nothing lands in the checkout by itself: review the copy (`git -C <path> diff`), then tell the user what you found and let them choose what to take.
  - The copy has no uncommitted changes and no untracked files. If the task depends on them, say so in the prompt or ask the user to commit first.
  - A copy left clean is removed. Outside a git repository the call is refused: run without isolation only if the user agrees.
- **To compare models**, send one isolated call per agent in a single message with the same prompt, then compare the worktrees' diffs.
- **What actually changed.** Without isolation, a result that edited files ends with `[pi bridge: the files pi changed, from its own edit and write calls: …]`. Trust that line over the model's own summary, and report a mismatch. It doesn't cover what `bash` commands changed, and says so when the run used bash: check `git status` then.

## Following up

A pi agent keeps its pi session after its run ends, whether it answered, failed with work done, or was interrupted. The Agent result says so (`agentId: pi-… (use SendMessage with to: 'pi-…' …)`), and so do a background run's notification and a failure's message.

- `SendMessage` with `to` set to that `agentId` (or to the `name` you gave the Agent call, if your Agent tool has that parameter) continues the same conversation: the agent still has everything it read and did, under the same model, tools and instructions. Send only what is new.
- The follow-up always runs in the background. The tool result only says the message was delivered; the agent's answer arrives later as a task notification. Don't poll for it.
- A message to an agent that is still running waits, and is delivered when that run ends (several waiting messages go together).
- Use it to ask about a report, to have the agent fix what it just wrote, or to continue a run that failed or was interrupted. Start a new Agent call for unrelated work: an old conversation costs tokens on every turn.
- The newest 20 agents stay reachable, until the session ends. A message to one that is gone is refused with the reason: start a new run and paste the earlier report into the prompt.
- If the session has no `SendMessage` tool, pi agents can't be continued: start a new run instead.

**After Esc.** When the user interrupts a foreground pi run, the Agent call's own result only says the call was rejected. What the agent had done (its tool steps, what it wrote, its `agentId`) reaches you as context with the user's next prompt. The work is kept, not lost: ask the user whether to continue it (a `SendMessage` to that id, for example "carry on") or to start over.

## When your Agent tool has no `run_in_background`

Check your Agent tool's parameters. Some sessions (background jobs, setups with background tasks disabled) don't offer `run_in_background`. Two things follow:

- With the plugin's default `background: "auto"`, every pi Agent call in such a session already runs in the background: you get `status: "async_launched"` with an `outputFile`, and the report arrives as a task notification. Don't wait on it or poll the file. Carry on, or end your turn.
- If the user set `background: "never"`, or you need the run outside the Agent tool, and the work is long (whole-repo reviews, several runs in parallel), run pi yourself through Bash with `run_in_background: true` on the Bash call. Use exactly the argv the plugin builds. For `pi:explore` (read-only) that is:

```bash
out="${TMPDIR:-/tmp}/claude-pi-$(id -u)/manual-$(date +%s)-$RANDOM"; mkdir -p -m 700 "$(dirname "$out")"
pi --print --mode json --no-session \
  --model <provider/model> --thinking <level> \
  --tools read,grep,find,ls \
  --no-extensions --no-skills --no-prompt-templates --no-themes \
  --append-system-prompt "$(printf '%s\n\n%s' \
    'You are running as a subagent dispatched by Claude Code (the orchestrating agent). Work autonomously: there is no human to answer questions mid-task, so make reasonable assumptions and state them. Your final message is the only thing returned to the orchestrator. End with a concise, self-contained report: what you did, what you found, files you changed (with paths), and anything left undone.' \
    'You are in read-only mode: investigate and report; do not attempt to modify files.')" \
  -- "<self-contained prompt>" > "$out.jsonl" 2> "$out.err"
```

- Leave out `--model` (and `--thinking`) to use pi's default. Use the model `/pi status` shows for the agent type the user asked for. Don't guess a model id.
- For `pi:agent` (can edit), drop `--tools …` and the second, read-only sentence of the system prompt. Say first that pi edits without Claude Code's permission prompts.
- Keep the isolation flags (`--no-extensions --no-skills --no-prompt-templates --no-themes`) unless the user turned the plugin's `isolate` option off.
- For parallel runs, start one background Bash call per run in the same message, each with its own `$out`.

When the Bash task finishes, read the final answer from the `agent_end` event:

```bash
jq -r 'select(.type=="agent_end") | [.messages[] | select(.role=="assistant")] | last | .content[] | select(.type=="text") | .text' "$out.jsonl"
```

A manual Bash run gets none of the plugin's stall recovery, watchdogs or follow-ups, so give the Bash call a timeout. If that prints nothing, check for a provider error: `jq -r 'select(.type=="message_end" and .message.role=="assistant") | .message | select(.stopReason=="error") | .errorMessage' "$out.jsonl"`, then `tail -5 "$out.err"`.
- To compare models, send one call per profile in a single message with identical prompts. Give editing runs `isolation: "worktree"` so each works in a copy of its own; without it parallel `pi:agent` runs share one checkout, so keep them propose-only ("return a diff, edit nothing") or use `--read-only` profiles.

## Common mistakes

| Mistake | Instead |
| --- | --- |
| Putting a model name in the prompt, or `model: "opus"`, to choose a pi model | Use a profile or `/pi model`, and confirm with `resolvedModel` |
| Several `pi:agent` runs editing the same checkout at once | Give each `isolation: "worktree"`, then compare the copies. |
| Reporting a pi agent's own summary of its edits as fact | Check it against the `[pi bridge: … files pi changed …]` line, or the worktree's status. |
| Treating "stopped at its cost cap" or "stopped by the user (/pi runs stop)" as a crash | The user set that cap, or stopped the run. The work is kept: say what happened and ask before continuing with `SendMessage`. Don't just start it again. |
| Telling the user a background run can't be stopped | `/pi runs stop <agent id>` stops it, and `/pi runs` lists runs with their cost. You can't run slash commands: give the user the line. |
| Starting a pi agent file from a workflow script or as a teammate | Refused: only the Agent tool reaches pi. Dispatch it with the Agent tool. |
| Expecting an agent file's `hooks` or `permissionMode` on pi | Not applied; the report's `[pi bridge: …]` note says so. |
| An agent file's `mcpServers` names a server the run didn't get | The report says why: not configured in Claude Code, or a project server the user hasn't approved. Tell the user (`claude mcp add`, or approve it in Claude Code); don't write the server into the agent file. |
| Working around `[pi bridge: … blocked inside pi by the user's Claude Code deny rules …]` | The user forbade those calls. Report what was blocked and stop there. Don't rerun on another agent, through Bash, or with a reworded command. |
| Starting a new run to ask about a report, pasting the report back in | `SendMessage` to the agent's `agentId`: it still has its whole context. |
| Waiting on, or polling for, the answer to a `SendMessage` | It arrives as a task notification. Carry on or end your turn. |
| Assuming a background `pi:agent` will wait for approvals | pi never asks. It edits files and runs commands without Claude Code's permission prompts; only the user's `deny` rules are applied inside pi, and `ask` rules are not. Say so before dispatching `pi:agent` for edits, and prefer `pi:explore` when nothing should change. |
| Treating a failed run (unknown model, provider 4xx) as Claude's fault | The error names the pi model. Ask the user to fix it with `/pi`. |
| Saying an interrupted pi run "did not run", or restarting it from scratch | The user stopped it, and its work is kept. Ask whether to continue it with `SendMessage` or start over, and offer a background run. |
| Retrying a watchdog kill unchanged | The bridge already resumed stalled runs (and tried any `/pi fallback` models) before it gave up. Split the task, or ask the user to pick another model or add fallbacks with `/pi fallback add <provider/model>`. |
| Firing several long foreground pi calls at once when your Agent tool lacks `run_in_background` | Let `background: "auto"` launch them in the background, or use background Bash runs as above. |
