// Pure helpers for driving `pi --mode json` as a Claude Code subagent:
// model references, argv, the event stream, and the Agent tool's record.
// Nothing here touches `$`, so it is tested directly.

import { blockedRuleOf } from '../pi/rules'
import type { PiModel, PiModelRow, PiProfile, PiRun, PiSettings, PiStep, PiThread, RunPlan } from '../types'

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const TIER_ALIASES = ['haiku', 'sonnet', 'opus', 'fable'] as const
export type TierAlias = (typeof TIER_ALIASES)[number]

export const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls']
export const BUILTIN_AGENTS = ['agent', 'explore'] as const

export const EMPTY_SETTINGS: PiSettings = { tiers: {}, profiles: [] }

/**
 * Parses `provider/model[:thinking]`. The provider is the first path segment,
 * so OpenRouter ids such as `openrouter/anthropic/claude-x` keep their slash.
 * A bare `model` (no provider) is allowed; pi then resolves it by pattern.
 */
export function parseModelRef(ref: string): PiModel | undefined {
  const text = ref.trim()
  if (text === '') return undefined
  let body = text
  let thinking: string | undefined
  const colon = text.lastIndexOf(':')
  if (colon > 0) {
    const level = text.slice(colon + 1)
    if ((THINKING_LEVELS as readonly string[]).includes(level)) {
      thinking = level
      body = text.slice(0, colon)
    }
  }
  const slash = body.indexOf('/')
  const provider = slash > 0 ? body.slice(0, slash) : ''
  const model = slash > 0 ? body.slice(slash + 1) : body
  if (model === '') return undefined
  return thinking === undefined ? { provider, model } : { provider, model, thinking }
}

export function formatModel(m: PiModel | undefined, withThinking = true): string {
  if (m === undefined) return 'pi default'
  const id = m.provider === '' ? m.model : `${m.provider}/${m.model}`
  return withThinking && m.thinking !== undefined ? `${id}:${m.thinking}` : id
}

/** Parses the table `pi --list-models` prints. */
export function parseModelList(stdout: string): PiModelRow[] {
  const rows: PiModelRow[] = []
  for (const line of stdout.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 4 || cols[0] === 'provider') continue
    const [provider, model, context, , thinking] = cols
    if (provider === undefined || model === undefined) continue
    rows.push({ provider, model, context: context ?? '', thinking: thinking === 'yes' })
  }
  return rows
}

export function filterModels(rows: readonly PiModelRow[], filter: string): PiModelRow[] {
  const words = filter.toLowerCase().split(/\s+/).filter(w => w !== '')
  if (words.length === 0) return [...rows]
  return rows.filter(r => {
    const id = `${r.provider}/${r.model}`.toLowerCase()
    return words.every(w => id.includes(w))
  })
}

export type { RunPlan } from '../types'

/**
 * Plans a run of a built-in pi agent type (`pi:agent`, `pi:explore`). The
 * model is the Agent call's `model` alias mapped through the tiers, else the
 * default; the call's `effort` overrides thinking. Agent files plan their own
 * runs (see agents.ts).
 */
export function planRun(
  settings: PiSettings,
  agentName: string,
  alias?: string,
  effort?: string,
): RunPlan | undefined {
  if (!(BUILTIN_AGENTS as readonly string[]).includes(agentName)) return undefined
  const tier = alias !== undefined ? settings.tiers[alias as TierAlias] : undefined
  const model = withEffort(tier ?? settings.defaultModel, effort)
  if (agentName === 'explore') {
    return { agentType: 'pi:explore', ...(model !== undefined ? { model } : {}), readOnly: true, tools: READ_ONLY_TOOLS, mcp: false }
  }
  return { agentType: `pi:${agentName}`, ...(model !== undefined ? { model } : {}), readOnly: false, mcp: true }
}

/** A model with the call's effort as its thinking level; an effort alone keeps pi's default model. */
export function withEffort(model: PiModel | undefined, effort?: string): PiModel | undefined {
  if (effort === undefined) return model
  return model !== undefined ? { ...model, thinking: effort } : { provider: '', model: '', thinking: effort }
}

export const SUBAGENT_BRIEF = [
  'You are running as a subagent dispatched by Claude Code (the orchestrating agent).',
  'Work autonomously: there is no human to answer questions mid-task, so make reasonable assumptions and state them.',
  'Your final message is the only thing returned to the orchestrator. End with a concise, self-contained report:',
  'what you did, what you found, files you changed (with paths), and anything left undone.',
].join(' ')

export const READ_ONLY_BRIEF =
  'You are in read-only mode: investigate and report; do not attempt to modify files.'

/**
 * Where a run keeps its pi session. A fresh attempt names its own session
 * `id`, and a follow-up names the `id` of the session it continues (pi opens
 * the session with that id when there is one). A retry `fork`s the session an
 * earlier attempt left, which keeps the work done so far under a new session
 * id. Without one the run is ephemeral.
 */
export type SessionArgs = { dir: string; id?: string; fork?: string }

/** pi's built-in extensions that serve MCP servers (codemode and tool search call their tools). */
export const MCP_EXTENSIONS = ['builtin:mcp', 'builtin:codemode', 'builtin:tool-search']

export function buildArgv(opts: {
  piPath: string
  plan: RunPlan
  prompt: string
  isolate: boolean
  session?: SessionArgs
  /** Extension files to load on top (`-e`); they load with `--no-extensions` too. */
  extensions?: readonly string[]
}): string[] {
  const { piPath, plan, prompt, isolate, session } = opts
  const argv = [piPath, '--print', '--mode', 'json']
  if (session === undefined) argv.push('--no-session')
  else {
    argv.push('--session-dir', session.dir)
    if (session.fork !== undefined) argv.push('--fork', session.fork)
    else if (session.id !== undefined) argv.push('--session-id', session.id)
  }
  const m = plan.model
  if (m !== undefined && m.model !== '') {
    argv.push('--model', m.provider === '' ? m.model : `${m.provider}/${m.model}`)
  }
  if (m?.thinking !== undefined) argv.push('--thinking', m.thinking)
  const tools = plan.tools ?? (plan.readOnly ? READ_ONLY_TOOLS : undefined)
  if (tools !== undefined) {
    if (tools.length === 0) argv.push('--no-tools')
    else argv.push('--tools', tools.join(','))
  }
  if (plan.excludeTools !== undefined && plan.excludeTools.length > 0) argv.push('--exclude-tools', plan.excludeTools.join(','))
  // Claude Code only runs in a folder its person trusted (or under -p, where
  // trust is implied), so pi trusts the project's own files (.pi/) as well.
  argv.push('--approve')
  if (isolate) argv.push('--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes')
  if (plan.mcp === false) argv.push('--no-mcp')
  // Isolation drops pi's built-in extensions; MCP is one, so it comes back by name.
  else if (plan.mcp === true && isolate) for (const ext of MCP_EXTENSIONS) argv.push('-e', ext)
  for (const ext of opts.extensions ?? []) argv.push('-e', ext)
  if (plan.noContextFiles === true) argv.push('--no-context-files')
  const brief = plan.readOnly ? `${SUBAGENT_BRIEF}\n\n${READ_ONLY_BRIEF}` : SUBAGENT_BRIEF
  const own = plan.prompt?.trim() ?? ''
  argv.push('--append-system-prompt', own === '' ? brief : `${brief}\n\n${own}`)
  argv.push('--', prompt)
  return argv
}

// ---------------------------------------------------------------------------
// The event stream

type Json = Record<string, unknown>

/** What pi's own calls did to one file: how many edits and whole writes, and the lines they added and removed. */
export type FileChange = { edits: number; writes: number; added: number; removed: number }

/** What one model spent in a run. */
export type ModelSpend = { tokens: number; cost: number }

/** Everything one run accumulates from pi's JSON lines. */
export type RunTally = {
  steps: PiStep[]
  pending: Record<string, number>
  toolCount: number
  toolsUsed: string[]
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
  models: string[]
  finalText: string
  tail: string
  error?: string
  isSettled: boolean
  stats: { read: number; search: number; bash: number; edit: number; other: number }
  /** The files pi's own edit and write calls changed, by the path pi gave. */
  files: Record<string, FileChange>
  /** Edit and write calls started and not yet ended, by tool call id. */
  writing: Record<string, { tool: string; path: string; lines: number }>
  /** Tokens and cost by the model that spent them, over every attempt. */
  byModel: Record<string, ModelSpend>
  /** Tool calls a Claude Code deny rule blocked inside pi, counted by rule. */
  blocked: Record<string, number>
  /** Tool calls started and not yet ended in this attempt: pi is running a tool, not waiting on the model. */
  openTools: string[]
  /** The pi session this attempt writes, from pi's `session` header. */
  sessionId?: string
  /** Whether this attempt's session holds any message yet (so it can be forked). */
  sawMessage: boolean
  /** Model turns started, over every attempt. */
  turns: number
  /** What pi is doing besides a model turn or a tool: retrying a failed request, compacting. */
  activity?: string
  /** Whether pi is compacting the session: one silent model call of its own. */
  isCompacting: boolean
  /** Failed requests pi retried by itself, over every attempt. */
  piRetries: number
  /** Times pi compacted the session, over every attempt. */
  compactions: number
  /** The assistant message pi is streaming now, as far as it got. */
  draft: string
}

export function newTally(): RunTally {
  return {
    steps: [],
    pending: {},
    toolCount: 0,
    toolsUsed: [],
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    models: [],
    finalText: '',
    tail: '',
    isSettled: false,
    stats: { read: 0, search: 0, bash: 0, edit: 0, other: 0 },
    files: {},
    writing: {},
    byModel: {},
    blocked: {},
    openTools: [],
    sawMessage: false,
    turns: 0,
    isCompacting: false,
    piRetries: 0,
    compactions: 0,
    draft: '',
  }
}

/**
 * Readies a tally for another attempt of the same run. Counts, tokens, cost
 * and steps carry over; the answer, the error and the session start again.
 * Steps the killed attempt left running are marked failed.
 */
export function beginAttempt(tally: RunTally): RunTally {
  for (const id of tally.openTools) {
    const step = tally.steps[tally.pending[id] ?? -1]
    if (step !== undefined && !step.isDone) {
      step.isDone = true
      step.isError = true
    }
  }
  tally.openTools = []
  tally.finalText = ''
  tally.tail = ''
  tally.error = undefined
  tally.isSettled = false
  tally.sessionId = undefined
  tally.sawMessage = false
  tally.activity = undefined
  tally.isCompacting = false
  tally.draft = ''
  tally.writing = {}
  return tally
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** A short label for a tool call, the way Claude Code's own rows read. */
export function summarizeCall(tool: string, args: unknown): string {
  const a = (args ?? {}) as Json
  const pick =
    str(a.command) || str(a.path) || str(a.file_path) || str(a.pattern) || str(a.query) || str(a.url)
  return oneLine(pick === '' ? JSON.stringify(a) : pick, 80)
}

function countStat(tally: RunTally, tool: string): void {
  if (tool === 'read') tally.stats.read++
  else if (tool === 'grep' || tool === 'find' || tool === 'ls') tally.stats.search++
  else if (tool === 'bash') tally.stats.bash++
  else if (tool === 'edit' || tool === 'write') tally.stats.edit++
  else tally.stats.other++
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Json => typeof b === 'object' && b !== null && (b as Json).type === 'text')
    .map(b => str(b.text))
    .join('')
}

/** How much of a streamed message the tally keeps, for a run that is cut off. */
const DRAFT_MAX = 20_000

/** Adds one request's usage to the run, and to the model the run is on now. */
function addUsage(tally: RunTally, raw: unknown): void {
  const usage = (raw ?? {}) as Json
  const tokens = ['input', 'output', 'cacheRead', 'cacheWrite'].map(k => Number(usage[k] ?? 0))
  const cost = Number(((usage.cost ?? {}) as Json).total ?? 0)
  tally.input += tokens[0] ?? 0
  tally.output += tokens[1] ?? 0
  tally.cacheRead += tokens[2] ?? 0
  tally.cacheWrite += tokens[3] ?? 0
  tally.cost += cost
  const model = tally.models[tally.models.length - 1]
  if (model === undefined) return
  const spent = tally.byModel[model] ?? { tokens: 0, cost: 0 }
  tally.byModel[model] = { tokens: spent.tokens + tokens.reduce((a, b) => a + b, 0), cost: spent.cost + cost }
}

function lineCount(text: string): number {
  if (text === '') return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** Counts a finished edit or write: an edit by the patch pi reports, a write by the lines it wrote. */
function recordWrite(tally: RunTally, call: { tool: string; path: string; lines: number }, result: unknown): void {
  const was = tally.files[call.path] ?? { edits: 0, writes: 0, added: 0, removed: 0 }
  if (call.tool === 'write') {
    tally.files[call.path] = { ...was, writes: was.writes + 1, added: was.added + call.lines }
    return
  }
  const patch = str((((result ?? {}) as Json).details as Json | undefined)?.patch)
  let added = 0
  let removed = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  tally.files[call.path] = { ...was, edits: was.edits + 1, added: was.added + added, removed: was.removed + removed }
}

/** How many files a report lists by name before it counts the rest. */
const FILES_LISTED = 20

/**
 * The line a report ends with on the files pi changed, taken from the edit and
 * write calls pi reported as done, not from what the model says it did.
 * Undefined when it made none. Commands pi ran can change files too, and those
 * are not in pi's events: the line says so when it ran any.
 */
export function changeSummary(tally: Pick<RunTally, 'files' | 'stats'>): string | undefined {
  const paths = Object.keys(tally.files)
  if (paths.length === 0) return undefined
  const one = (path: string) => {
    const f = tally.files[path] ?? { edits: 0, writes: 0, added: 0, removed: 0 }
    const how = [
      f.writes > 0 ? (f.writes === 1 ? 'written' : `written ${f.writes} times`) : '',
      f.edits > 0 ? `${f.edits} edit${f.edits === 1 ? '' : 's'}` : '',
    ].filter(x => x !== '')
    return `${path} (${how.join(', ')}, +${f.added} −${f.removed})`
  }
  const listed = paths.slice(0, FILES_LISTED).map(one)
  const more = paths.length > FILES_LISTED ? `, and ${paths.length - FILES_LISTED} more` : ''
  const bash =
    tally.stats.bash > 0 ? ' Commands it ran through bash may have changed other files: those are not listed.' : ''
  return `[pi bridge: ${paths.length === 1 ? 'the file' : `the ${paths.length} files`} pi changed, from its own edit and write calls: ${listed.join('; ')}${more}.${bash}]`
}

const STATE_MARK: Record<string, string> = { modified: 'M', added: 'A', deleted: 'D', untracked: '??', conflict: 'U' }

/**
 * The line a report ends with when the run worked in a worktree of its own:
 * where it is and what it holds, read from the working copy itself (so it
 * covers what commands changed too), or that it was removed for holding nothing.
 */
export function worktreeNote(opts: {
  path: string
  branch?: string
  revision?: string
  /** What the copy holds; undefined when it could not be read. */
  changes?: readonly { path: string; state: string }[]
  /** Commits made in the copy. */
  unpublished?: number
  /** Whether the copy held nothing and was removed. */
  isRemoved: boolean
  /** Why the copy could not be read. */
  unknown?: string
}): string {
  if (opts.isRemoved) {
    return '[pi bridge: the run worked in a git worktree of its own and left no changes there, so the worktree was removed. Nothing in your checkout changed.]'
  }
  const where = `${opts.path}${opts.branch !== undefined ? ` (branch ${opts.branch})` : ''}`
  const from =
    opts.revision !== undefined
      ? `, started from commit ${opts.revision.slice(0, 7)}, so without any uncommitted changes of your checkout`
      : ''
  const head = `[pi bridge: the run worked in a git worktree of its own, not in your checkout: ${where}${from}.`
  const next = `Review it with \`git status\` and \`git diff\` in that folder. To take the work, commit it there and merge${opts.branch !== undefined ? ` ${opts.branch}` : ' its branch'}; to drop it, \`git worktree remove --force\` that folder.]`
  if (opts.changes === undefined) {
    return `${head} What it holds could not be read${opts.unknown !== undefined ? ` (${opts.unknown})` : ''}, so it is kept. ${next}`
  }
  const commits = opts.unpublished ?? 0
  const listed = opts.changes.slice(0, FILES_LISTED).map(c => `${STATE_MARK[c.state] ?? c.state} ${c.path}`)
  const more = opts.changes.length > FILES_LISTED ? `, and ${opts.changes.length - FILES_LISTED} more` : ''
  const holds = [
    opts.changes.length > 0
      ? `${opts.changes.length} changed file${opts.changes.length === 1 ? '' : 's'} (${listed.join(', ')}${more})`
      : '',
    commits > 0 ? `${commits} commit${commits === 1 ? '' : 's'} of its own` : '',
  ].filter(x => x !== '')
  return `${head} It holds ${holds.join(' and ')}. Nothing in your checkout changed. ${next}`
}

/**
 * The folder in a worktree that stands for the session's folder: the same
 * path under the copy when the session is in a subfolder of the repository.
 */
export function folderInCopy(copy: string, root: string | undefined, cwd: string): string {
  const base = root?.replace(/\/+$/, '')
  if (base === undefined || base === '' || !cwd.startsWith(`${base}/`)) return copy
  return `${copy}/${cwd.slice(base.length + 1)}`
}

/** The line a report ends with when Claude Code's deny rules blocked tool calls inside pi; undefined when none were. */
export function blockedSummary(tally: Pick<RunTally, 'blocked'>): string | undefined {
  const rules = Object.entries(tally.blocked)
  if (rules.length === 0) return undefined
  const total = rules.reduce((n, [, count]) => n + count, 0)
  return `[pi bridge: ${total} tool call${total === 1 ? ' was' : 's were'} blocked inside pi by the user's Claude Code deny rules: ${rules
    .map(([rule, count]) => `${rule}${count > 1 ? ` (${count} times)` : ''}`)
    .join(', ')}. This is the user's setting, not a fault: do not work around it.]`
}

/** The lines pi's edit and write calls added and removed, over every file. */
export function lineTotals(tally: Pick<RunTally, 'files'>): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const f of Object.values(tally.files)) {
    added += f.added
    removed += f.removed
  }
  return { added, removed }
}

function attemptOf(event: Json): string {
  const max = Number(event.maxAttempts ?? 0)
  return max > 0 ? `${String(event.attempt ?? '?')}/${max}` : String(event.attempt ?? '?')
}

/**
 * How long pi said it will now wait before it does anything: the pause ahead
 * of a retry of its own. Silence for that long is expected, not a stall.
 */
export function quietMsOf(event: Json): number {
  if (event.type !== 'auto_retry_start' && event.type !== 'summarization_retry_scheduled') return 0
  const ms = Number(event.delayMs ?? 0)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

/**
 * The silence an attempt allows while pi waits on a model. A compaction is one
 * long request that streams nothing, so it gets at least the idle limit a
 * silent tool gets.
 */
export function silenceLimit(tally: Pick<RunTally, 'isCompacting'>, stallMs: number, limits: RunLimits): number {
  return tally.isCompacting ? Math.max(stallMs, limits.idleMs) : stallMs
}

/** Folds one parsed JSON event into the tally (mutates and returns it). */
export function applyEvent(tally: RunTally, event: Json): RunTally {
  switch (event.type) {
    case 'session':
      if (str(event.id) !== '') tally.sessionId = str(event.id)
      break
    case 'turn_start':
      tally.turns++
      break
    case 'tool_execution_start': {
      const tool = str(event.toolName)
      tally.pending[str(event.toolCallId)] = tally.steps.length
      tally.openTools.push(str(event.toolCallId))
      tally.steps.push({ tool, summary: summarizeCall(tool, event.args), isDone: false, isError: false })
      tally.toolCount++
      if (!tally.toolsUsed.includes(tool)) tally.toolsUsed.push(tool)
      countStat(tally, tool)
      if (tool === 'edit' || tool === 'write') {
        const args = (event.args ?? {}) as Json
        const path = str(args.path) || str(args.file_path)
        if (path !== '') tally.writing[str(event.toolCallId)] = { tool, path, lines: lineCount(str(args.content)) }
      }
      break
    }
    case 'tool_execution_end': {
      tally.openTools = tally.openTools.filter(id => id !== str(event.toolCallId))
      const at = tally.pending[str(event.toolCallId)]
      const step = at === undefined ? undefined : tally.steps[at]
      if (step !== undefined) {
        step.isDone = true
        step.isError = event.isError === true
      }
      // A call the plugin's pi extension blocked says which deny rule did it.
      if (event.isError === true) {
        const rule = blockedRuleOf(textOf(((event.result ?? {}) as Json).content))
        if (rule !== undefined) tally.blocked[rule] = (tally.blocked[rule] ?? 0) + 1
      }
      // Only a call pi reports as done changed the file.
      const wrote = tally.writing[str(event.toolCallId)]
      if (wrote !== undefined) {
        delete tally.writing[str(event.toolCallId)]
        if (event.isError !== true) recordWrite(tally, wrote, event.result)
      }
      break
    }
    case 'message_update': {
      const inner = event.assistantMessageEvent as Json | undefined
      if (inner?.type === 'text_delta') {
        tally.tail = (tally.tail + str(inner.delta)).slice(-400)
        tally.draft = (tally.draft + str(inner.delta)).slice(-DRAFT_MAX)
      }
      break
    }
    case 'message_start':
      if ((event.message as Json | undefined)?.role === 'assistant') tally.draft = ''
      break
    case 'message_end': {
      const msg = event.message as Json | undefined
      if (msg !== undefined) tally.sawMessage = true
      if (msg?.role !== 'assistant') break
      // The message is whole now: what it said is the answer so far, not a draft.
      tally.draft = ''
      const model = `${str(msg.provider)}/${str(msg.model)}`
      if (model !== '/' && !tally.models.includes(model)) tally.models.push(model)
      addUsage(tally, msg.usage)
      const text = textOf(msg.content)
      if (text.trim() !== '') tally.finalText = text
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        tally.error = str(msg.errorMessage) || `pi stopped: ${str(msg.stopReason)}`
      } else if (text.trim() !== '') {
        tally.error = undefined
      }
      break
    }
    case 'agent_settled':
      tally.isSettled = true
      if (event.aborted === true && tally.error === undefined) tally.error = 'pi run was aborted'
      break
    // pi retries a failed request by itself, after a pause that grows each time.
    case 'auto_retry_start': {
      tally.piRetries++
      const why = oneLine(str(event.errorMessage), 80)
      tally.activity = `pi is retrying the request (${attemptOf(event)})${why === '' ? '' : `: ${why}`}`
      break
    }
    case 'auto_retry_end':
      tally.activity = undefined
      if (event.success === false && tally.error === undefined && str(event.finalError) !== '') {
        tally.error = str(event.finalError)
      }
      break
    // Compaction is a model call of pi's own that streams nothing until it ends.
    case 'compaction_start':
      tally.isCompacting = true
      tally.activity = 'pi is compacting its context'
      break
    case 'compaction_end': {
      tally.isCompacting = false
      tally.activity = undefined
      const result = event.result as Json | undefined
      if (result !== undefined) {
        tally.compactions++
        addUsage(tally, result.usage)
      }
      break
    }
    case 'summarization_retry_scheduled':
      tally.piRetries++
      tally.activity = `pi is retrying the compaction (${attemptOf(event)})`
      break
    case 'summarization_retry_finished':
      tally.activity = tally.isCompacting ? 'pi is compacting its context' : undefined
      break
    default:
      break
  }
  return tally
}

/** Splits streamed stdout into complete lines, keeping the unfinished rest. */
export function takeLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split('\n')
  const rest = parts.pop() ?? ''
  return { lines: parts.filter(l => l.trim() !== ''), rest }
}

export function parseLine(line: string): Json | undefined {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === 'object' && v !== null ? (v as Json) : undefined
  } catch {
    return undefined
  }
}

/** The live row's view of a run, small enough to redraw often. */
export function viewOf(base: PiRun, tally: RunTally): PiRun {
  return {
    ...base,
    steps: tally.steps.slice(-6),
    toolCount: tally.toolCount,
    tokens: tally.input + tally.output + tally.cacheRead + tally.cacheWrite,
    cost: tally.cost,
    tail: oneLine(tally.tail, 160),
    model: tally.models[tally.models.length - 1] ?? base.model,
  }
}

/** The Agent tool's `completed` record, so Claude Code reads a pi run as its own. */
export function agentRecord(opts: {
  agentId: string
  agentType: string
  prompt: string
  tally: RunTally
  durationMs: number
  /** A line from the bridge appended to the report, e.g. that the run recovered from a stall. */
  note?: string
  /** Whether the run's pi session is kept, so a SendMessage to `agentId` continues it. */
  canContinue?: boolean
  /** The worktree the run worked in, when it holds work and was kept. */
  worktree?: { path: string; branch?: string }
}) {
  const { agentId, agentType, prompt, tally, durationMs, note } = opts
  const model = tally.models[tally.models.length - 1]
  const answer =
    tally.finalText.trim() === '' ? '(pi finished without a final message)' : tally.finalText
  const text = note === undefined ? answer : `${answer}\n\n${note}`
  return {
    status: 'completed' as const,
    canContinueAgent: opts.canContinue === true,
    ...(opts.worktree !== undefined
      ? { worktreePath: opts.worktree.path, ...(opts.worktree.branch !== undefined ? { worktreeBranch: opts.worktree.branch } : {}) }
      : {}),
    agentId,
    agentType,
    prompt,
    content: [{ type: 'text' as const, text }],
    ...(model !== undefined ? { resolvedModel: `pi:${model}`, modelsUsed: tally.models.map(m => `pi:${m}`) } : {}),
    totalToolUseCount: tally.toolCount,
    totalDurationMs: durationMs,
    totalTokens: tally.input + tally.output + tally.cacheRead + tally.cacheWrite,
    usage: {
      input_tokens: tally.input,
      output_tokens: tally.output,
      cache_creation_input_tokens: tally.cacheWrite,
      cache_read_input_tokens: tally.cacheRead,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
    toolsUsed: tally.toolsUsed,
    toolStats: {
      readCount: tally.stats.read,
      searchCount: tally.stats.search,
      bashCount: tally.stats.bash,
      editFileCount: tally.stats.edit,
      linesAdded: lineTotals(tally).added,
      linesRemoved: lineTotals(tally).removed,
      otherToolCount: tally.stats.other,
    },
  }
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

export function formatCost(c: number): string {
  return c <= 0 ? '' : c < 0.01 ? `$${c.toFixed(4)}` : `$${c.toFixed(2)}`
}

/** Agent type name check: letters, digits, `_`, `-`; up to 64. */
export function isValidProfileName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(name) && !(BUILTIN_AGENTS as readonly string[]).includes(name)
}

export function profileDescription(p: PiProfile): string {
  const base =
    p.description ??
    (p.readOnly
      ? 'Read-only pi subagent for searching and investigating code.'
      : 'pi subagent that can read, run commands and edit files.')
  return `${base} Runs on the pi coding agent with ${formatModel(p.model)}.`
}

// ---------------------------------------------------------------------------
// Plugin options, background choice, watchdogs and failure messages

export const BACKGROUND_MODES = ['auto', 'always', 'never'] as const
export type BackgroundMode = (typeof BACKGROUND_MODES)[number]

export const DEFAULT_IDLE_TIMEOUT_SEC = 180
export const DEFAULT_MAX_RUN_MINUTES = 30
export const DEFAULT_STALL_TIMEOUT_SEC = 90
export const DEFAULT_STALL_RETRIES = 2

/**
 * How long a run may stay silent and how long it may run at all.
 * - `stallMs`: no pi event while pi waits on the model (a stalled provider).
 * - `idleMs`: no pi event while one of pi's tools runs (a hung command).
 * - `wallMs`: the whole run, retries included.
 */
export type RunLimits = { idleMs: number; wallMs: number; stallMs: number }

export type PluginSettings = {
  piPath: string
  isolate: boolean
  background: BackgroundMode
  limits: RunLimits
  /** How many times a stalled run is resumed in a fresh pi session before it fails. */
  retries: number
  /** What one run may cost in US dollars before it is stopped; undefined: no cap. */
  costCapUsd?: number
  /** Whether Claude Code's permission deny rules are applied inside pi runs. */
  applyDeny: boolean
  /** Whether pi runs get the MCP servers configured in Claude Code. */
  shareMcp: boolean
}

function positive(v: unknown, fallback: number): number {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback
}

function count(v: unknown, fallback: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.min(10, Math.floor(n)) : fallback
}

/** Reads the plugin's `userConfig` values, falling back to defaults on anything odd. */
export function readOptions(options: Readonly<Record<string, unknown>>): PluginSettings {
  const piPath = typeof options.piPath === 'string' && options.piPath.trim() !== '' ? options.piPath : 'pi'
  const mode = typeof options.background === 'string' ? options.background.trim().toLowerCase() : ''
  return {
    piPath,
    isolate: options.isolate !== false,
    background: (BACKGROUND_MODES as readonly string[]).includes(mode) ? (mode as BackgroundMode) : 'auto',
    limits: {
      idleMs: positive(options.idleTimeoutSec, DEFAULT_IDLE_TIMEOUT_SEC) * 1000,
      wallMs: positive(options.maxRunMinutes, DEFAULT_MAX_RUN_MINUTES) * 60_000,
      stallMs: positive(options.stallTimeoutSec, DEFAULT_STALL_TIMEOUT_SEC) * 1000,
    },
    retries: count(options.stallRetries, DEFAULT_STALL_RETRIES),
    ...(positive(options.maxRunCostUsd, 0) > 0 ? { costCapUsd: positive(options.maxRunCostUsd, 0) } : {}),
    applyDeny: options.denyRules !== false,
    shareMcp: options.shareMcpServers !== false,
  }
}

/** Whether a run has spent its cost cap. pi reports cost per finished model turn, so a run stops within one turn of it. */
export function isOverCostCap(tally: Pick<RunTally, 'cost'>, capUsd: number | undefined): boolean {
  return capUsd !== undefined && capUsd > 0 && tally.cost >= capUsd
}

/**
 * Whether the host's Agent tool lets the model ask for a background run, read
 * off the tool's description (the only part of its schema a plugin can see).
 * Undefined when the description is unknown.
 */
export function hostExposesBackground(agentDescription: string | undefined): boolean | undefined {
  if (agentDescription === undefined) return undefined
  return /run_in_background/.test(agentDescription)
}

/**
 * Combines what the host told us about its Agent tool. `described` comes from
 * the full description (`tool.describe`); `summary` is `$.tool.list()`'s,
 * which the engine cuts to its first 300 characters, so a summary can prove
 * the parameter is there but never that it is missing.
 */
export function resolveHostExposes(described: boolean | undefined, summary: string | undefined): boolean | undefined {
  if (described !== undefined) return described
  return hostExposesBackground(summary) === true ? true : undefined
}

/**
 * Decides whether one Agent call runs in the background.
 *
 * - `always` / `never` force it.
 * - `auto` honours an explicit `run_in_background` on the call. When the call
 *   carries none and the host's Agent tool has no such parameter (so the model
 *   could not have asked), the run goes to the background: a long pi run in
 *   the foreground blocks the whole turn. When the host does offer the
 *   parameter, or we can't tell, its absence means foreground.
 */
export function decideBackground(
  mode: BackgroundMode,
  flag: unknown,
  hostExposes: boolean | undefined,
): { background: boolean; reason: string } {
  if (mode === 'always') return { background: true, reason: 'background: "always"' }
  if (mode === 'never') return { background: false, reason: 'background: "never"' }
  if (flag === true) return { background: true, reason: 'run_in_background: true' }
  if (flag === false) return { background: false, reason: 'run_in_background: false' }
  if (hostExposes === false) {
    return { background: true, reason: 'the Agent tool here has no run_in_background parameter' }
  }
  return { background: false, reason: 'run_in_background not set' }
}

/** `stall`: silent while waiting on the model; `idle`: silent while a tool runs; `wall`: too long in all. */
export type WatchdogKind = 'idle' | 'wall' | 'stall'

/**
 * Which watchdog, if any, has expired for a run. Silence means something
 * different by phase: while a pi tool runs (a long build, a slow test) it is
 * normal, so only the idle limit applies; while pi waits on the model it means
 * the provider has stalled, and the (shorter) stall limit applies.
 */
export function watchdogCheck(opts: {
  now: number
  startedAt: number
  lastEventAt: number
  limits: RunLimits
  /** Whether a pi tool is running right now. */
  isToolRunning?: boolean
  /** The stall limit for this attempt; defaults to `limits.stallMs`. */
  stallMs?: number
}): WatchdogKind | undefined {
  const { now, startedAt, lastEventAt, limits } = opts
  if (now - startedAt >= limits.wallMs) return 'wall'
  const silent = now - lastEventAt
  if (opts.isToolRunning === true) return silent >= limits.idleMs ? 'idle' : undefined
  return silent >= (opts.stallMs ?? limits.stallMs) ? 'stall' : undefined
}

/**
 * The stall limit for an attempt (0 is the first): it doubles on each retry,
 * so a model that legitimately thinks in silence for long still gets through
 * while a provider that stalled is dropped quickly the first time.
 */
export function stallLimitFor(limits: RunLimits, attempt: number): number {
  return limits.stallMs * 2 ** Math.max(0, attempt)
}

// Errors a fresh request may well not hit again: timeouts, dropped streams,
// overloaded or failing upstreams (OpenRouter relays these from its providers).
const TRANSIENT =
  /timed? ?out|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network error|stream (?:ended|closed|error)|premature close|overloaded|bad gateway|gateway time|upstream (?:error|connect)|provider returned error|\b(?:408|425|429|500|502|503|504|520|522|524|529)\b/i

/** Whether a provider error from pi looks transient (worth a fresh attempt). */
export function isTransientError(message: string): boolean {
  return TRANSIENT.test(message)
}

/** Whether a failed attempt is worth resuming in a fresh pi session. */
export function isRetryable(cause: FailureCause): boolean {
  if (cause.kind === 'watchdog') return cause.watchdog === 'stall'
  if (cause.kind === 'provider') return isTransientError(cause.message)
  return false
}

/**
 * How many retries a run gets: `retries`, raised so every fallback model gets
 * one retry of its own; 0 turns retrying off.
 */
export function retryBudget(retries: number, fallbacks: readonly PiModel[]): number {
  return retries === 0 ? 0 : Math.max(retries, 1 + fallbacks.length)
}

/**
 * The model retry `n` (1 is the first retry) runs on. The first retry keeps
 * the model: a fresh session gets a fresh route, and on OpenRouter usually
 * another upstream provider. Later retries walk the fallback list, keeping
 * the run's thinking level when the fallback names none.
 */
export function retryModel(
  n: number,
  model: PiModel | undefined,
  fallbacks: readonly PiModel[],
): PiModel | undefined {
  const fallback = n >= 2 ? fallbacks[n - 2] : undefined
  if (fallback === undefined) return model
  return fallback.thinking === undefined && model?.thinking !== undefined
    ? { ...fallback, thinking: model.thinking }
    : fallback
}

/** What a resumed attempt is told, on top of the session it continues. */
export const CONTINUE_PROMPT = [
  'Your previous attempt at this task was cut off because the model provider stalled or failed (this is not something you did).',
  'Continue the task from where it stopped, using what is already in this conversation. Do not redo work that is already done;',
  'if a tool call has no result, check its effect before running it again.',
  'When you are done, end with the final report as instructed.',
].join(' ')

/** One line on why an attempt ended, for the run's history. */
export function attemptSummary(opts: {
  n: number
  model: string
  cause: FailureCause
  stallMs: number
  elapsedMs: number
}): string {
  const { n, model, cause, stallMs, elapsedMs } = opts
  const why =
    cause.kind === 'watchdog' && cause.watchdog === 'stall'
      ? `stalled (no events for ${formatDuration(stallMs)} while waiting on the model)`
      : cause.kind === 'provider'
        ? `provider error: ${oneLine(cause.message, 160)}`
        : cause.kind
  return `attempt ${n} on ${model}: ${why}, after ${formatDuration(elapsedMs)}`
}

/** The line a recovered run's report ends with. */
export function recoveryNote(history: readonly string[], model: string): string | undefined {
  if (history.length === 0) return undefined
  return `[pi bridge: ${history.length === 1 ? 'one attempt' : `${history.length} attempts`} failed (${history.join('; ')}); the run was resumed in a fresh pi session and finished on ${model}.]`
}

// Lines pi prints on every run the bridge starts: nothing a failure is explained by.
const STDERR_NOISE = /^Warning: (?:Extension package|No project session found with id)/

/** The last `n` meaningful lines pi wrote to stderr. */
export function stderrTail(stderr: string, n = 5): string[] {
  return stderr
    .split('\n')
    .map(l => l.trimEnd())
    .filter(l => l.trim() !== '' && !STDERR_NOISE.test(l))
    .slice(-n)
}

/** The run's last tool step, as one line. */
export function lastStep(tally: RunTally): string | undefined {
  const s = tally.steps[tally.steps.length - 1]
  if (s === undefined) return undefined
  const state = s.isError ? 'failed' : s.isDone ? 'done' : 'still running'
  return `${s.tool} ${s.summary} (${state})`
}

/** Why a run ended without an answer. */
export type FailureCause =
  | { kind: 'user' }
  | { kind: 'watchdog'; watchdog: WatchdogKind }
  | { kind: 'provider'; message: string }
  | { kind: 'exit'; code: number | null; signal: string | null }
  | { kind: 'spawn'; message: string }
  /** The person stopped it from `/pi runs`. */
  | { kind: 'stopped' }
  /** It reached the cost cap (US dollars) and was stopped there. */
  | { kind: 'cost'; capUsd: number }
  /** The bridge did not start it, for the reason given. */
  | { kind: 'refused'; message: string }

/**
 * Classifies how a run ended: a watchdog kill, the cost cap, a stop from
 * `/pi runs` and the person's Esc come first (all of them end pi), then pi's
 * own error, then a bad exit.
 */
export function classifyEnd(opts: {
  watchdog?: WatchdogKind
  /** The cost cap the run reached, when that is what ended it. */
  costCapUsd?: number
  /** Whether `/pi runs stop` ended it. */
  stopped?: boolean
  aborted: boolean
  spawnError?: string
  tally: RunTally
  exit?: { code: number | null; signal: string | null }
}): FailureCause | undefined {
  const { watchdog, aborted, spawnError, tally, exit } = opts
  if (watchdog !== undefined) return { kind: 'watchdog', watchdog }
  if (opts.costCapUsd !== undefined) return { kind: 'cost', capUsd: opts.costCapUsd }
  if (opts.stopped === true) return { kind: 'stopped' }
  if (aborted) return { kind: 'user' }
  if (spawnError !== undefined) return { kind: 'spawn', message: spawnError }
  if (tally.error !== undefined) return { kind: 'provider', message: tally.error }
  if (exit !== undefined && exit.code !== 0 && tally.finalText.trim() === '') {
    return { kind: 'exit', code: exit.code, signal: exit.signal }
  }
  return undefined
}

/** The message the model (or a task notification) reads for a failed run. */
export function failureMessage(opts: {
  cause: FailureCause
  agentType: string
  model: string
  elapsedMs: number
  limits: RunLimits
  tally: RunTally
  stderr: string
  piPath?: string
  /** The stall limit the last attempt ran under. */
  stallMs?: number
  /** Earlier attempts that failed and were retried, one line each. */
  history?: readonly string[]
  /** How to pick the run up by hand, when its pi session was kept. */
  resumeHint?: string
  /** How the model continues the run (a SendMessage to its id), when its pi session was kept. */
  continueHint?: string
  /** Lines from the bridge on what the run left behind: the files it changed, its worktree. */
  notes?: readonly string[]
}): string {
  const { cause, agentType, model, elapsedMs, limits, tally } = opts
  const tries = (opts.history?.length ?? 0) + 1
  const after = tries > 1 ? ` on attempt ${tries} of ${tries}` : ''
  const ran = formatDuration(elapsedMs)
  const who = `${agentType} on ${model}`
  let head: string
  let hint: string
  switch (cause.kind) {
    case 'user':
      head = `The pi subagent ${who} was interrupted by the user (Esc) after ${ran}.`
      hint =
        opts.continueHint !== undefined
          ? 'Its work so far is kept. Ask the user before continuing it or starting over; for long work use run_in_background.'
          : 'Ask the user before retrying; for long work use run_in_background, or pi through Bash in the background.'
      break
    case 'watchdog':
      if (cause.watchdog === 'stall') {
        head = `The pi watchdog stopped ${who}${after}: the model sent nothing for ${formatDuration(opts.stallMs ?? limits.stallMs)} while pi waited on it (stall limit), after ${ran} in total.`
        hint =
          'The provider looks stalled. Retry later, add fallback models with /pi fallback add <provider/model>, or pick another model with /pi. ' +
          'On OpenRouter, steer routing to faster upstream providers (openRouterRouting in pi’s models.json). ' +
          'If this model just thinks silently for long, raise the plugin option stallTimeoutSec.'
      } else if (cause.watchdog === 'idle') {
        head = `The pi watchdog stopped ${who}: a pi tool ran for ${formatDuration(limits.idleMs)} with no output (idle limit), after ${ran} in total.`
        hint = 'A command pi ran looks hung. Retry, ask for a shorter command, or raise the plugin option idleTimeoutSec.'
      } else {
        head = `The pi watchdog stopped ${who}: it hit the ${formatDuration(limits.wallMs)} wall-clock cap (ran ${ran}).`
        hint = 'Split the task into smaller runs, or raise the plugin option maxRunMinutes.'
      }
      break
    case 'provider':
      head = `pi subagent ${who} failed with a provider/model error${after} after ${ran}: ${cause.message}`
      hint = isTransientError(cause.message)
        ? 'The provider looks overloaded or flaky. Retry later, add fallback models with /pi fallback add <provider/model>, or pick another model with /pi.'
        : 'Check the model id and provider sign-in with /pi doctor, or pick another model with /pi.'
      break
    case 'exit':
      head = `pi subagent ${who} exited ${cause.signal !== null ? `on ${cause.signal}` : `with code ${String(cause.code)}`} after ${ran} without a final answer.`
      hint = 'See pi’s stderr below.'
      break
    case 'stopped':
      head = `The pi subagent ${who} was stopped by the user (/pi runs stop) after ${ran}.`
      hint =
        opts.continueHint !== undefined
          ? 'Its work so far is kept. Ask the user before continuing it or starting over.'
          : 'Ask the user before starting it again.'
      break
    case 'cost':
      head = `The pi bridge stopped ${who} at its cost cap: it had spent ${formatCost(tally.cost)} of the ${formatCost(cause.capUsd)} a run may cost, after ${ran}.`
      hint =
        'Split the task into smaller runs, use a cheaper model, or ask the user to raise the plugin option maxRunCostUsd. A follow-up to this agent is a new run with a cap of its own.'
      break
    case 'refused':
      head = `The pi subagent ${who} was not started. ${cause.message}`
      hint = ''
      break
    case 'spawn':
      head = `Could not run ${opts.piPath ?? 'pi'} for ${who}: ${cause.message}`
      hint = 'Check that pi is installed and on PATH, or set the plugin option piPath; /pi doctor checks the setup.'
      break
  }
  const tokens = tally.input + tally.output + tally.cacheRead + tally.cacheWrite
  const lines = [
    head,
    `Partial progress: ${tally.toolCount} tool use${tally.toolCount === 1 ? '' : 's'}, ${formatTokens(tokens)} tokens${tally.cost > 0 ? `, ${formatCost(tally.cost)}` : ''}.`,
  ]
  const step = lastStep(tally)
  lines.push(`Last tool step: ${step ?? '(none)'}`)
  // What the person stopped is theirs to read whole; other failures get a line of it.
  if (cause.kind === 'user' || cause.kind === 'stopped') {
    const said = [tally.finalText.trim(), tally.draft.trim()].filter(t => t !== '')
    if (said.length > 0) lines.push('What the agent had written so far:', clip(said.join('\n\n'), INTERRUPTED_MAX))
  } else {
    const partial = tally.finalText.trim() !== '' ? tally.finalText : tally.tail
    if (partial.trim() !== '') lines.push(`Partial answer so far: ${oneLine(partial, 600)}`)
  }
  if (opts.history !== undefined && opts.history.length > 0) {
    lines.push('Earlier attempts (each resumed in a fresh pi session):', ...opts.history.map(h => `  ${h}`))
  }
  const err = stderrTail(opts.stderr)
  if (err.length > 0) lines.push('pi stderr (last 5 lines):', ...err.map(l => `  ${l}`))
  if (opts.notes !== undefined) lines.push(...opts.notes)
  if (opts.continueHint !== undefined) lines.push(opts.continueHint)
  if (opts.resumeHint !== undefined) lines.push(opts.resumeHint)
  if (hint !== '') lines.push(hint)
  return lines.join('\n')
}

/** How much of an interrupted run's own words its message carries. */
const INTERRUPTED_MAX = 8000

function clip(text: string, max: number): string {
  return text.length > max ? `…${text.slice(text.length - max)}` : text
}

// ---------------------------------------------------------------------------
// Agents that stay reachable: follow-ups through SendMessage

/** The ids the bridge gives its agents: `pi-` and twelve characters of a UUID. */
export function isPiAgentId(to: string): boolean {
  return /^pi-[0-9a-f-]{12}$/.test(to)
}

/**
 * The agent a SendMessage recipient means: its id, or the `name` its Agent
 * call gave it (the newest one, when the name was used again).
 */
export function findThread(threads: Readonly<Record<string, PiThread>>, to: string): PiThread | undefined {
  const byId = threads[to]
  if (byId !== undefined) return byId
  return Object.values(threads)
    .filter(t => t.name !== undefined && t.name === to)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

/** How many agents that are not running keep their pi session. */
export const THREADS_KEPT = 20

/**
 * Keeps the agents that are running and the newest `keep` of the rest;
 * `dropped` are the ones whose sessions can go.
 */
export function pruneThreads(
  threads: Readonly<Record<string, PiThread>>,
  keep = THREADS_KEPT,
): { kept: Record<string, PiThread>; dropped: PiThread[] } {
  const all = Object.values(threads)
  const done = all.filter(t => t.status !== 'running').sort((a, b) => b.updatedAt - a.updatedAt)
  const dropped = done.slice(keep)
  const gone = new Set(dropped.map(t => t.agentId))
  return { kept: Object.fromEntries(all.filter(t => !gone.has(t.agentId)).map(t => [t.agentId, t])), dropped }
}

/** What the model is told on how to continue an agent whose pi session is kept. */
export function continueHintFor(agentId: string): string {
  return `This agent's pi session is kept: SendMessage with to: "${agentId}" continues it where it stopped, with everything it has read and done so far. Its answer comes back as a task notification.`
}

/**
 * What the model reads, beside the person's next prompt, about a run they
 * interrupted. The interrupted call's own result says only that the call was
 * rejected, whatever the bridge answers, so its report travels this way.
 */
export function interruptedNotice(description: string, report: string): string {
  return [
    `[pi bridge] The Agent call "${description}" had started before the user interrupted it. Its tool result says only that the call was rejected; this is what the pi subagent had done by then.`,
    report,
  ].join('\n')
}

/** Several messages that waited on a running agent, as the one prompt it gets next. */
export function joinQueued(queue: readonly string[]): string {
  return queue.length === 1 ? (queue[0] ?? '') : queue.map((m, i) => `Message ${i + 1}:\n${m}`).join('\n\n')
}

/** The message a background run or a follow-up ends with, as the session reads a finished task. */
export function taskNotification(opts: {
  /** `run`: the Agent call's own run; `reply`: a follow-up answering a SendMessage. */
  kind: 'run' | 'reply'
  agentId: string
  agentType: string
  description: string
  /** The model the run finished on. */
  model: string
  /** Tool uses, tokens and time, as one phrase. */
  meta: string
  outputFile: string
  /** The answer, with the bridge's notes; unset when the run failed. */
  report?: string
  error?: string
  /** Whether the person stopped the run (`/pi runs stop`), which is not a failure. */
  isStopped?: boolean
  /** How to continue the agent, when its pi session is kept. */
  continueHint?: string
}): string {
  const who = `${opts.agentId} (${opts.agentType}: "${opts.description}")`
  if (opts.report === undefined) {
    const how = opts.isStopped === true ? 'was stopped' : 'failed'
    const head =
      opts.kind === 'run' ? `Background pi subagent ${who} ${how}.` : `pi subagent ${who} ${how} while answering your message.`
    // A failure's own message already says whether and how the agent can be continued.
    return `<task-notification>\n${head} Output file: ${opts.outputFile}\n\n${opts.error ?? 'unknown error'}\n</task-notification>`
  }
  const head =
    opts.kind === 'run'
      ? `Background pi subagent ${who} completed on ${opts.model} (${opts.meta}).`
      : `pi subagent ${who} answered your message on ${opts.model} (${opts.meta}).`
  const tail = opts.continueHint !== undefined ? `\n\n${opts.continueHint}` : ''
  return `<task-notification>\n${head} Output file: ${opts.outputFile}\n\n${opts.kind === 'run' ? 'Final report' : 'Reply'}:\n${opts.report}${tail}\n</task-notification>`
}

// ------------------------------------------------------------------ temp folder

/**
 * The shell script that makes this user's own folder for pi's files and prints
 * it. `$1` is the temp directory. The folder is `claude-pi-<uid>`, open to its
 * owner alone. The temp directory is shared on a machine with several users,
 * so a folder of that name which is someone else's, or a link, is left alone:
 * the script makes a fresh private folder instead.
 */
const TEMP_DIR_SCRIPT = [
  'u=$(id -u) || exit 1',
  'd="$1/claude-pi-$u"',
  'mkdir -p -m 700 "$d" 2>/dev/null',
  'if [ ! -L "$d" ] && [ -d "$d" ] && [ -O "$d" ]; then',
  '  chmod 700 "$d" || exit 1',
  'else',
  '  d=$(mktemp -d "$1/claude-pi-XXXXXXXX") || exit 1',
  'fi',
  'printf \'%s\\n\' "$d"',
].join('\n')

/** The temp directory to work under: `TMPDIR` without its trailing slash, else `/tmp`. */
export function tempBase(tmpdir: string | undefined): string {
  return (tmpdir ?? '').replace(/\/+$/, '') || '/tmp'
}

/** The command that makes this user's folder under `base` and prints its path. */
export function tempDirArgv(base: string): string[] {
  return ['sh', '-c', TEMP_DIR_SCRIPT, 'sh', base]
}

/**
 * Where a run's files go, from what `tempDirArgv` answered. `run` is undefined
 * when the command could not be started at all (no `sh`): nothing was checked
 * then, and the folder is named after the user from the environment. A command
 * that ran and failed could not make a folder, which is a refusal with the
 * reason, not a run that fails later on its first write.
 */
export function tempDirOf(
  base: string,
  run: { exitCode?: number | null; stdout?: string; stderr?: string } | undefined,
  user?: string,
): { dir: string } | { deny: string } {
  const prefix = `${base}/claude-pi-`
  const printed = (run?.stdout ?? '').trim().split('\n').pop()?.trim() ?? ''
  if (run?.exitCode === 0 && printed.startsWith(prefix) && /^[\w.-]+$/.test(printed.slice(prefix.length))) return { dir: printed }
  if (run !== undefined && run.exitCode !== 0) {
    const why = (run.stderr ?? '').trim().split('\n').pop()?.trim() || `exit code ${String(run.exitCode)}`
    return {
      deny: `pi could not get a folder of its own for its files under ${base}: ${why}. Start Claude Code with TMPDIR set to a folder you can write to.`,
    }
  }
  const name = (user ?? '').replace(/[^\w.-]/g, '_')
  return { dir: name === '' ? `${base}/claude-pi` : `${prefix}${name}` }
}

/** Whether a folder is a run's own pi session folder, which is all the plugin ever removes. */
export function isSessionDir(dir: string): boolean {
  return /\/claude-pi(-[\w.-]+)?\/sessions\/pi-[\w-]+$/.test(dir)
}

/**
 * Whether the bridge draws an Agent row itself: while its pi run is going.
 * Decided from the run, not the row's `isRunning`, which the terminal reports
 * false for an Agent call a plugin answers (seen in a real session), and with
 * the call's stored result as the end.
 */
export function shouldDrawLiveRow(
  run: Pick<PiRun, 'endedAt'> | undefined,
  props: { output?: unknown; isExpanded?: boolean },
): boolean {
  if (run === undefined || props.isExpanded === true) return false
  return run.endedAt === undefined && props.output === undefined
}
