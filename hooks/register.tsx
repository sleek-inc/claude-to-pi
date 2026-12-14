import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { PiAgentSummary, PiModel, PiPicker, PiRun, PiSettings, PiSpend, PiThread, PiWorktree } from '../types'
import {
  type AgentFile,
  type AgentScope,
  type PiAgentDef,
  agentFileOf,
  agentNotes,
  bridgeNote,
  chooseAgentFile,
  isPiModelRef,
  mapTools,
  parsePiAgent,
  projectAgentDirs,
  projectDirs,
  renderAgentFile,
  setAgentModel,
  skillBody,
  thinkingOf,
} from './agents'
import {
  type AuthState,
  type Check,
  modelCheck,
  modelsInUse,
  parseAuthCheck,
  parseVersion,
  providersOf,
  renderDoctor,
  versionCheck,
} from './doctor'
import { BRIDGE_ENV, type BridgeConfig, parseRules } from '../pi/rules'
import { type McpServer, bridgeConfig, claudeServers, denyRulesIn, parseJson, serversFor } from './mcp'
import { addSpend, normalizeSpend, renderRuns, runLine, splitRuns, stopTargets } from './runs'
import {
  BUILTIN_AGENTS,
  EMPTY_SETTINGS,
  THINKING_LEVELS,
  TIER_ALIASES,
  CONTINUE_PROMPT,
  agentRecord,
  applyEvent,
  attemptSummary,
  beginAttempt,
  blockedSummary,
  buildArgv,
  changeSummary,
  classifyEnd,
  continueHintFor,
  decideBackground,
  failureMessage,
  filterModels,
  findThread,
  folderInCopy,
  formatCost,
  formatDuration,
  formatModel,
  formatTokens,
  hostExposesBackground,
  interruptedNotice,
  isOverCostCap,
  isPiAgentId,
  isRetryable,
  isSessionDir,
  THREADS_KEPT,
  joinQueued,
  isValidProfileName,
  newTally,
  parseLine,
  parseModelList,
  parseModelRef,
  planRun,
  profileDescription,
  pruneThreads,
  quietMsOf,
  readOptions,
  recoveryNote,
  resolveHostExposes,
  retryBudget,
  retryModel,
  shouldDrawLiveRow,
  silenceLimit,
  stallLimitFor,
  type FailureCause,
  type RunLimits,
  type RunPlan,
  type RunTally,
  takeLines,
  taskNotification,
  tempBase,
  tempDirArgv,
  tempDirOf,
  viewOf,
  watchdogCheck,
  withEffort,
  worktreeNote,
  type ModelSpend,
  type WatchdogKind,
} from './pi'

const STORE_KEY = 'settings'
// What pi models have spent over every session, by model.
const SPEND_KEY = 'spend'
const PANE = 'pi-models'
const RUNS_PANE = 'pi-runs'
// The live row redraws at least this often, pi output or not, so its elapsed
// time keeps ticking through a long silent model turn; the watchdogs are
// checked on the same beat.
const REDRAW_MS = 1000

// Bump a shape tag whenever that value's fields change: it declines what an
// earlier version stored, which outlives a hot reload.
const settingsAtom = atom({ plugin: 'pi', key: 'settings' } as const, EMPTY_SETTINGS, {
  shape: 'settings-2',
})
const runsAtom = atom({ plugin: 'pi', key: 'runs' } as const, {}, { shape: 'runs-4' })
// What pi models have spent in this session, by model.
const spendAtom = atom({ plugin: 'pi', key: 'spend' } as const, { session: {}, allTime: {} }, { shape: 'spend-1' })
// What the host's Agent tool offers, read off its full description.
const hostAtom = atom({ plugin: 'pi', key: 'host' } as const, {}, { shape: 'host-2' })
// The pi agents whose pi session is kept, so a SendMessage continues them.
const threadsAtom = atom({ plugin: 'pi', key: 'threads' } as const, {}, { shape: 'threads-2' })
const pickerAtom = atom(
  { plugin: 'pi', key: 'picker' } as const,
  { filter: '', thinking: 'inherit', target: 'default', models: [], isLoading: false },
  { shape: 'picker-1' },
)

// The pi agents found in agent files, for /pi status, profile list and the picker.
const agentsAtom = atom({ plugin: 'pi', key: 'agents' } as const, { list: [] }, { shape: 'agents-1' })
// Where the engine says each agent type it lists comes from (agent.offer's
// `source`), so a name defined in several places resolves the way Claude Code does.
const offersAtom = atom({ plugin: 'pi', key: 'offers' } as const, {}, { shape: 'offers-1' })

type $ = EngineInterface

function piTypeOf(subagentType: unknown): string | undefined {
  return typeof subagentType === 'string' && subagentType.startsWith('pi:')
    ? subagentType.slice(3)
    : undefined
}

// ------------------------------------------------------------- agent files

async function homeDir($: $): Promise<string | undefined> {
  try {
    const home = (await $.env.get('HOME'))?.replace(/\/+$/, '')
    return home === undefined || home === '' ? undefined : home
  } catch {
    return undefined
  }
}

async function readText($: $, path: string): Promise<string | undefined> {
  try {
    return await $.fs.read(path)
  } catch {
    return undefined
  }
}

/** The agent files in one folder and its subfolders, as Claude Code loads them. */
async function listAgentFiles($: $, dir: string, scope: AgentScope, depth = 0): Promise<AgentFile[]> {
  let entries: Awaited<ReturnType<$['fs']['list']>>
  try {
    entries = await $.fs.list(dir)
  } catch {
    return []
  }
  const files: AgentFile[] = []
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`
    if (entry.kind === 'dir' && depth < 3) files.push(...(await listAgentFiles($, path, scope, depth + 1)))
    else if (entry.kind === 'file' && entry.name.endsWith('.md')) {
      const text = await readText($, path)
      const file = text === undefined ? undefined : agentFileOf(text, path, scope)
      if (file !== undefined) files.push(file)
    }
  }
  return files
}

/** Every agent file Claude Code reads: the project's folders closest first, then the user's. */
async function scanAgentFiles($: $): Promise<AgentFile[]> {
  const cwd = await $.session.cwd()
  const home = await homeDir($)
  const files: AgentFile[] = []
  for (const dir of projectAgentDirs(cwd, home)) files.push(...(await listAgentFiles($, dir, 'project')))
  if (home !== undefined) files.push(...(await listAgentFiles($, `${home}/.claude/agents`, 'user')))
  return files
}

/**
 * The pi agent Claude Code would run for `name`: the agent file that wins for
 * that name, when its model is a pi model. `anySource` skips the engine's word
 * on where the name comes from (for `pi:<name>`, which the engine never lists).
 */
async function findPiAgent($: $, name: string, anySource = false): Promise<PiAgentDef | undefined> {
  const files = await scanAgentFiles($)
  const source = anySource ? undefined : (await read($, offersAtom))[name]
  const file = chooseAgentFile(files, name, source)
  if (file === undefined || !isPiModelRef(file.model)) return undefined
  return parsePiAgent(file.text, file.path, file.scope)
}

/** The pi agents among the agent files, the winning file per name, for listings. */
async function refreshAgents($: $): Promise<PiAgentSummary[]> {
  const files = await scanAgentFiles($)
  const list: PiAgentSummary[] = []
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.name)) continue
    seen.add(file.name)
    if (!isPiModelRef(file.model)) continue
    const def = parsePiAgent(file.text, file.path, file.scope)
    if (def === undefined) continue
    const tools = mapTools(def.tools, def.disallowedTools)
    list.push({
      name: def.name,
      model: def.model,
      scope: def.scope,
      path: def.path,
      readOnly: tools.readOnly,
      warnings: agentNotes({ def, unmapped: tools.unmapped, missingSkills: [] }),
    })
  }
  await update($, agentsAtom, () => ({ list }))
  return list
}

/**
 * The skills an agent file preloads, read from the project's and the user's
 * `.claude/skills/<name>/SKILL.md`, as text for pi's system prompt.
 */
async function loadSkills($: $, names: readonly string[]): Promise<{ blocks: string[]; missing: string[] }> {
  const blocks: string[] = []
  const missing: string[] = []
  if (names.length === 0) return { blocks, missing }
  const cwd = await $.session.cwd()
  const home = await homeDir($)
  const roots = [...projectDirs(cwd, home), ...(home !== undefined ? [home] : [])]
  for (const name of names) {
    let found = false
    if (/^[\w.-]+$/.test(name)) {
      for (const root of roots) {
        const dir = `${root}/.claude/skills/${name}`
        const text = await readText($, `${dir}/SKILL.md`)
        if (text === undefined) continue
        blocks.push(`# Skill: ${name}\n\n(The skill's files are in ${dir}.)\n\n${skillBody(text)}`)
        found = true
        break
      }
    }
    if (!found) missing.push(name)
  }
  return { blocks, missing }
}

/** Plans a run of a pi agent file: its model, tools, prompt, skills and limits. */
async function planAgentFile($: $, def: PiAgentDef, effort?: string): Promise<RunPlan> {
  const tools = mapTools(def.tools, def.disallowedTools)
  const skills = await loadSkills($, def.skills)
  const own = thinkingOf(def.effort)
  const base = def.model.thinking === undefined && own !== undefined ? { ...def.model, thinking: own } : def.model
  const model = withEffort(base, effort) ?? base
  const prompt = [def.prompt, ...skills.blocks].filter(p => p.trim() !== '').join('\n\n')
  const notes = agentNotes({ def, unmapped: tools.unmapped, missingSkills: skills.missing, isMcpOff: !tools.mcp })
  return {
    agentType: def.name,
    model,
    readOnly: tools.readOnly,
    ...(tools.tools !== undefined ? { tools: tools.tools } : {}),
    ...(tools.exclude !== undefined ? { excludeTools: tools.exclude } : {}),
    mcp: tools.mcp,
    ...(prompt !== '' ? { prompt } : {}),
    ...(def.omitClaudeMd ? { noContextFiles: true } : {}),
    ...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(def.mcpServers !== undefined ? { mcpServers: def.mcpServers } : {}),
  }
}

/** What an Agent call resolves to: a pi run, a refusal, or (undefined) not pi's. */
type Target = { plan: RunPlan; background: boolean; isWorktree?: boolean } | { deny: string }

async function targetOfDef($: $, def: PiAgentDef, effort?: string): Promise<Target> {
  if (def.isolation !== undefined && def.isolation !== 'worktree') {
    return { deny: `${def.name} runs on pi, which does not support isolation "${def.isolation}" (set in ${def.path}); "worktree" is the one it does.` }
  }
  return {
    plan: await planAgentFile($, def, effort),
    background: def.background,
    ...(def.isolation === 'worktree' ? { isWorktree: true } : {}),
  }
}

async function resolveTarget($: $, subagentType: unknown, alias?: string, effort?: string): Promise<Target | undefined> {
  if (typeof subagentType !== 'string' || subagentType === '') return undefined
  const name = piTypeOf(subagentType)
  if (name !== undefined) {
    const settings = await read($, settingsAtom)
    const builtin = planRun(settings, name, alias, effort)
    if (builtin !== undefined) return { plan: builtin, background: false }
    // `pi:<name>` from before agent files: the profile now lives in `<name>.md`.
    const def = await findPiAgent($, name, true)
    if (def !== undefined) return targetOfDef($, def, effort)
    const known = [...BUILTIN_AGENTS.map(n => `pi:${n}`), ...(await refreshAgents($)).map(a => a.name)]
    return { deny: `Unknown pi agent type "${subagentType}". Available: ${known.join(', ')}.` }
  }
  const def = await findPiAgent($, subagentType)
  return def === undefined ? undefined : targetOfDef($, def, effort)
}

/** Writes an agent file and refreshes the listing of pi agent files. */
async function writeAgentFile($: $, path: string, text: string): Promise<void> {
  await $.fs.write(path, text)
  await refreshAgents($)
}

/**
 * Profiles an earlier version kept in the plugin's store become agent files in
 * `~/.claude/agents/`, so they stay available in every project. A name that
 * already has a file there is left alone.
 */
async function migrateProfiles($: $, s: PiSettings): Promise<PiSettings> {
  if (s.profiles.length === 0) return s
  const home = await homeDir($)
  if (home === undefined) return s
  const moved: string[] = []
  const kept: string[] = []
  for (const p of s.profiles) {
    const path = `${home}/.claude/agents/${p.name}.md`
    if (await $.fs.exists(path).catch(() => true)) {
      kept.push(p.name)
      continue
    }
    await $.fs.write(
      path,
      renderAgentFile({ name: p.name, model: p.model, readOnly: p.readOnly, description: profileDescription(p) }),
    )
    moved.push(p.name)
  }
  const next = { ...s, profiles: [] }
  await saveSettings($, next)
  if (moved.length > 0 || kept.length > 0) {
    $.ui.toast(
      `pi profiles are agent files now: ${moved.length > 0 ? `moved ${moved.join(', ')} to ~/.claude/agents/` : ''}${
        kept.length > 0 ? `${moved.length > 0 ? '; ' : ''}${kept.join(', ')} already had a file there, left as is` : ''
      }. Restart Claude Code to list them under their own names.`,
    )
  }
  return next
}

function normalizeSettings(raw: unknown): PiSettings {
  const s = (raw ?? {}) as Partial<PiSettings>
  return {
    ...(s.defaultModel !== undefined ? { defaultModel: s.defaultModel } : {}),
    tiers: s.tiers ?? {},
    profiles: Array.isArray(s.profiles) ? s.profiles : [],
    ...(Array.isArray(s.fallbacks) && s.fallbacks.length > 0 ? { fallbacks: s.fallbacks } : {}),
  }
}

// ---------------------------------------------------------------- settings

function showStatus($: $, s: PiSettings): void {
  $.ui.status(`π ${formatModel(s.defaultModel)}`)
}

async function registerAgents($: $, s: PiSettings): Promise<void> {
  const placeholder = (name: string) => ({
    // The pi plugin answers every call of this type itself; this definition
    // is what Claude Code lists. If the plugin is ever bypassed, the agent
    // says so instead of doing the work on the wrong model.
    prompt: `You stand in for the pi subagent "pi:${name}", whose bridge did not run. Reply only: "The pi bridge is unavailable; check that the pi plugin is loaded and that \`pi\` is installed."`,
    tools: ['Read'],
    model: 'haiku',
    maxTurns: 1,
    omitClaudeMd: true as const,
  })
  const tierNote = TIER_ALIASES.filter(a => s.tiers[a] !== undefined)
    .map(a => `model "${a}" → ${formatModel(s.tiers[a])}`)
    .join(', ')
  const routing =
    ` Runs on the pi coding agent (${formatModel(s.defaultModel)}), not on Claude.` +
    (tierNote === '' ? '' : ` Tiers: ${tierNote}.`) +
    ' Use when the user asks for pi or for a non-Anthropic model to do the work.'
  await $.agent.register({
    name: 'agent',
    description: `General-purpose pi subagent: researches, runs commands and edits files.${routing}`,
    ...placeholder('agent'),
  })
  await $.agent.register({
    name: 'explore',
    description: `Read-only pi subagent for searching and understanding a codebase (read, grep, find, ls).${routing}`,
    ...placeholder('explore'),
  })
}

async function saveSettings($: $, s: PiSettings, agentsChanged = true): Promise<void> {
  await $.store.set(STORE_KEY, s)
  await update($, settingsAtom, () => s)
  showStatus($, s)
  if (agentsChanged) await registerAgents($, s)
}

async function loadModels($: $, piPath: string): Promise<void> {
  await update($, pickerAtom, p => ({ ...p, isLoading: true, error: undefined }))
  try {
    const out = await $.process.run([piPath, '--list-models', '--offline'], { timeoutMs: 60_000 })
    const models = parseModelList(out.stdout)
    await update($, pickerAtom, p => ({
      ...p,
      models,
      isLoading: false,
      error: models.length === 0 ? (out.stderr.trim().split('\n').pop() ?? 'pi listed no models') : undefined,
    }))
  } catch (err) {
    await update($, pickerAtom, p => ({ ...p, isLoading: false, error: `Could not run ${piPath}: ${String(err)}` }))
  }
}

async function applyPick($: $, picked: PiModel): Promise<string> {
  const p = await read($, pickerAtom)
  const s = await read($, settingsAtom)
  const model: PiModel = p.thinking === 'inherit' ? picked : { ...picked, thinking: p.thinking }
  if (p.target === 'default') {
    await saveSettings($, { ...s, defaultModel: model })
    return `pi subagents now run on ${formatModel(model)}`
  }
  if (p.target.startsWith('tier:')) {
    const alias = p.target.slice(5) as keyof PiSettings['tiers']
    await saveSettings($, { ...s, tiers: { ...s.tiers, [alias]: model } })
    return `Agent model "${alias}" now runs ${formatModel(model)} on pi`
  }
  const agent = (await read($, agentsAtom)).list.find(a => `agent:${a.path}` === p.target)
  if (agent === undefined) return 'That pi agent is gone; reopen /pi to refresh the list.'
  const text = await readText($, agent.path)
  const updated = text === undefined ? undefined : setAgentModel(text, model)
  if (updated === undefined) return `Could not update ${agent.path}.`
  await writeAgentFile($, agent.path, updated)
  return `${agent.name} now runs ${formatModel(model)} (${agent.path})`
}

function currentFor(s: PiSettings, agents: readonly PiAgentSummary[], target: string): PiModel | undefined {
  if (target === 'default') return s.defaultModel
  if (target.startsWith('tier:')) return s.tiers[target.slice(5) as keyof PiSettings['tiers']]
  return agents.find(a => `agent:${a.path}` === target)?.model
}

// ------------------------------------------------------------------ doctor

/** The version of the pi executable, or why it did not run. */
async function readPiVersion($: $, piPath: string): Promise<{ version?: string; error?: string }> {
  try {
    const out = await $.process.run([piPath, '--version'], { timeoutMs: 15_000 })
    const version = parseVersion(out.stdout) ?? parseVersion(out.stderr)
    if (version !== undefined) return { version }
    return { error: out.stderr.trim().split('\n').pop() || `exit code ${String(out.exitCode)}` }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Looks at pi once as the session starts, so a missing or old pi is said up
 * front and not by the first run that fails. Quiet when all is well.
 */
async function checkPiAtStart($: $, piPath: string): Promise<void> {
  try {
    const { version, error } = await readPiVersion($, piPath)
    const host = await read($, hostAtom)
    if (host.piVersion !== version) {
      await update($, hostAtom, h => {
        const { piVersion: _, ...rest } = h
        return version !== undefined ? { ...rest, piVersion: version } : rest
      })
    }
    const check = versionCheck(version, piPath, error)
    if (check.level !== 'ok') $.ui.toast(`pi plugin: ${check.text}. Run /pi doctor.`)
  } catch {
    // Only a heads-up: a run that fails says the same, with the reason.
  }
}

/** Checks pi, its version, and every model the setup names; the text `/pi doctor` prints. */
async function runDoctor(
  $: $,
  piPath: string,
  s: PiSettings,
  mode: string,
  bridge: { applyDeny: boolean; shareMcp: boolean },
): Promise<string> {
  const { version, error } = await readPiVersion($, piPath)
  const piCheck = versionCheck(version, piPath, error)
  const agents = await refreshAgents($).catch(() => [] as PiAgentSummary[])
  const uses = modelsInUse(s, agents)
  const models: Check[] = []
  if (version !== undefined) {
    let rows: Awaited<ReturnType<typeof parseModelList>> | undefined
    try {
      const out = await $.process.run([piPath, '--list-models', '--offline'], { timeoutMs: 60_000 })
      const listed = parseModelList(out.stdout)
      if (listed.length > 0) rows = listed
    } catch {
      rows = undefined
    }
    const auth: Record<string, AuthState> = {}
    await Promise.all(
      providersOf(uses).map(async provider => {
        try {
          const out = await $.process.run([piPath, 'auth', 'check', '--provider', provider, '--json'], { timeoutMs: 30_000 })
          auth[provider] = parseAuthCheck(out.stdout)
        } catch {
          auth[provider] = { status: 'unknown' }
        }
      }),
    )
    if (s.defaultModel === undefined) {
      models.push({ level: 'ok', text: 'pi:agent and pi:explore use pi’s own default model (set another with /pi)' })
    }
    for (const use of uses) models.push(modelCheck(use, rows, auth))
    if (rows === undefined) {
      models.push({
        level: 'warn',
        text: 'pi listed no models: no provider is signed in',
        fix: 'pi auth login <provider>',
      })
    }
  }
  const session: Check[] = []
  try {
    const tools = await $.tool.list()
    session.push(
      tools.some(t => t.name === 'SendMessage')
        ? { level: 'ok', text: 'SendMessage is here: a finished pi agent can be continued with a message to its id' }
        : { level: 'warn', text: 'No SendMessage tool in this session: pi agents run, but cannot be sent follow-ups' },
    )
  } catch {
    // The tool list is a nicety here.
  }
  const exposes = await agentExposesBackground($)
  session.push({
    level: 'ok',
    text: `background: "${mode}"${
      mode === 'auto'
        ? exposes === false
          ? ' (this session’s Agent tool has no run_in_background, so every pi run goes to the background)'
          : ' (a pi run goes to the background when the call asks for it)'
        : ''
    }`,
  })
  // What Claude Code brings into pi runs through the extension the plugin ships.
  const inside: Check[] = []
  try {
    const settings = await $.settings.read()
    const deny = denyRulesIn(settings)
    const usable = parseRules(deny).length
    inside.push(
      !bridge.applyDeny
        ? { level: 'warn', text: 'Claude Code deny rules are not applied inside pi runs (plugin option denyRules is off)' }
        : deny.length === 0
          ? { level: 'ok', text: 'No deny rules in your Claude Code settings to apply inside pi runs' }
          : {
              level: usable === deny.length ? 'ok' : 'warn',
              text: `${usable} of your ${deny.length} Claude Code deny rule${deny.length === 1 ? '' : 's'} appl${usable === 1 ? 'ies' : 'y'} inside pi runs${
                usable === deny.length ? '' : ' (the rest could not be read as rules)'
              }`,
            },
    )
    const servers = await readClaudeServers($, settings)
    if (!bridge.shareMcp && servers.length > 0) {
      inside.push({ level: 'ok', text: 'Claude Code MCP servers are not shared with pi runs (plugin option shareMcpServers is off), except the ones an agent file names' })
    } else {
      for (const server of servers) {
        inside.push(
          server.config !== undefined
            ? { level: 'ok', text: `MCP server ${server.name} (${server.scope}) is added to pi runs` }
            : { level: 'warn', text: `MCP server ${server.name} (${server.scope}) is not added to pi runs: ${server.skip ?? 'pi cannot run it'}` },
        )
      }
    }
  } catch (err) {
    inside.push({
      level: bridge.applyDeny ? 'fail' : 'warn',
      text: `Claude Code's settings could not be read: ${err instanceof Error ? err.message : String(err)}`,
      ...(bridge.applyDeny ? { fix: 'pi runs are refused until they can be: deny rules cannot be applied without them.' } : {}),
    })
  }
  return renderDoctor([
    { title: 'pi executable', checks: [piCheck] },
    { title: 'Models', checks: models },
    { title: 'Claude Code inside pi runs', checks: inside },
    { title: 'This session', checks: session },
  ])
}

/** One pi subagent run: what to run and where its live row is kept. */
type PiJob = {
  piPath: string
  isolate: boolean
  limits: RunLimits
  /** Retries after a stall or a transient provider error (0: none). */
  retries: number
  /** Models later retries move to (see retryModel). */
  fallbacks: readonly PiModel[]
  plan: RunPlan
  prompt: string
  description: string
  runKey: string
  agentId: string
  /** Where this run's pi sessions live, so a stalled attempt can be resumed. */
  sessionDir: string
  /** The pi session a follow-up continues; unset for an Agent call's own run. */
  continueSession?: string
  /** Whether the run reports back with a task notification (no Agent row shows it). */
  isBackground: boolean
  /** The folder pi runs in; unset: the session's. */
  cwd?: string
  /** The worktree the run is isolated in: looked at, and removed if left clean, once it ends. */
  worktree?: PiWorktree
  /** What the run may cost in US dollars before it is stopped. */
  costCapUsd?: number
  /** Aborts when the person stops the run from `/pi runs`. */
  stop?: AbortSignal
  /** Whether Claude Code's deny rules are applied inside the run. */
  applyDeny: boolean
  /** Whether the run gets the MCP servers configured in Claude Code. */
  shareMcp: boolean
}

type PiOutcome = {
  tally: RunTally
  /** Why the run ended without an answer; undefined when it answered. */
  cause?: FailureCause
  /** What the model or the notification reads when `cause` is set. */
  error?: string
  /** Attempts that failed and were retried, one line each. */
  history: string[]
  durationMs: number
  /** Set when the run was stopped at its agent file's maxTurns. */
  turnCapped?: number
  /** The pi session that holds the conversation now, when there is one to continue. */
  sessionId?: string
  /** What the run changed, as the bridge saw it: its worktree's state, else the files pi's own calls wrote. */
  changeNote?: string
  /** Whether the run's worktree is still there (it holds work, or could not be read). */
  isCopyKept?: boolean
  /** What the bridge has to say about the MCP servers the run asked for and did not get. */
  bridgeNotes?: string[]
}

/** The lines a finished run's report ends with: recovery, a turn cap, what it changed, fields pi did not apply. */
function reportNote(job: PiJob, out: PiOutcome): string | undefined {
  const ranOn = out.tally.models[out.tally.models.length - 1] ?? formatModel(job.plan.model)
  const lines = [
    recoveryNote(out.history, ranOn),
    out.turnCapped !== undefined
      ? `[pi bridge: stopped at the agent's maxTurns (${out.turnCapped}); the answer may be partial.]`
      : undefined,
    out.changeNote,
    blockedSummary(out.tally),
    bridgeNote([...(job.plan.notes ?? []), ...(out.bridgeNotes ?? [])]),
  ].filter((l): l is string => l !== undefined)
  return lines.length === 0 ? undefined : lines.join('\n')
}

// ------------------------------------------------- Claude Code inside pi

/** Where the pi extension the plugin ships lives: loaded into a run that has rules or servers to apply. */
function bridgeExtension($: $): string {
  return `${$.plugin.root}/pi/bridge.ts`
}

/** The MCP servers Claude Code has configured for the session's project, as pi may use them. */
async function readClaudeServers($: $, settings: unknown): Promise<McpServer[]> {
  const cwd = await $.session.cwd()
  const home = await homeDir($)
  const dirs = projectDirs(cwd, home)
  // The project's .mcp.json sits at its root: the closest one up from the session's folder.
  let mcpJson: unknown
  for (const dir of dirs) {
    const text = await readText($, `${dir}/.mcp.json`)
    if (text !== undefined) {
      mcpJson = parseJson(text)
      break
    }
  }
  const claudeJson = home !== undefined ? parseJson(await readText($, `${home}/.claude.json`)) : undefined
  return claudeServers({ mcpJson, claudeJson, settings, projectDirs: dirs })
}

/**
 * What Claude Code hands one pi run through the extension: the person's deny
 * rules and the MCP servers the run gets, with notes on servers it asked for
 * and did not get. `deny` is set when the rules could not be read: the run is
 * then refused, since running without them would quietly drop a protection.
 */
async function bridgeFor($: $, job: PiJob): Promise<{ config?: BridgeConfig; notes: string[]; deny?: string }> {
  const wantsServers = job.plan.mcp !== false && (job.shareMcp || job.plan.mcpServers !== undefined)
  if (!job.applyDeny && !wantsServers) return { notes: [] }
  let settings: unknown
  try {
    settings = await $.settings.read()
  } catch (err) {
    if (job.applyDeny) {
      return {
        notes: [],
        deny: `The pi bridge could not read Claude Code's permission settings (${err instanceof Error ? err.message : String(err)}), so it cannot apply their deny rules inside pi. The run was not started. Turn the plugin option denyRules off to run without them.`,
      }
    }
    settings = {}
  }
  let picked: ReturnType<typeof serversFor> = { mcpServers: {}, notes: [] }
  if (wantsServers) {
    try {
      // An agent file that names servers gets those; with sharing off, a run gets only what a file names.
      picked = serversFor(await readClaudeServers($, settings), job.plan.mcpServers ?? (job.shareMcp ? undefined : []))
    } catch {
      // The servers are an extra: a run goes on with pi's own.
    }
  }
  const config = bridgeConfig({
    deny: job.applyDeny ? denyRulesIn(settings) : [],
    mcpServers: picked.mcpServers,
    root: job.worktree?.path ?? (await $.session.cwd()),
  })
  return { ...(config !== undefined ? { config } : {}), notes: picked.notes }
}

// ---------------------------------------------------------------- worktrees

/**
 * Gets the agent a git worktree of its own from the engine, started from what
 * the session's folder has committed. Asked again under the same name, the
 * engine answers the same copy, so a follow-up calls this too.
 */
async function makeWorktree($: $, agentId: string): Promise<{ worktree: PiWorktree; cwd: string } | { deny: string }> {
  try {
    const from = await $.session.cwd()
    const made = await $.vcs.isolate({ name: agentId, from, for: 'agent', base: 'head' })
    if (made.path === undefined) return { deny: made.deny }
    const root = (await $.vcs.detect({ path: from }).catch(() => null))?.root
    return {
      worktree: {
        path: made.path,
        name: agentId,
        vcs: made.vcs,
        ...(made.branch !== undefined ? { branch: made.branch } : {}),
        ...(made.revision !== undefined ? { revision: made.revision } : {}),
      },
      cwd: folderInCopy(made.path, root, from),
    }
  } catch (err) {
    return { deny: err instanceof Error ? err.message : String(err) }
  }
}

/** Hands a worktree back to the engine, which removes it only when it holds no work. */
async function releaseWorktree($: $, w: PiWorktree, reason: string): Promise<boolean> {
  try {
    const out = await $.vcs.release({ path: w.path, name: w.name, vcs: w.vcs, isDiscard: false, reason })
    return out.isReleased === true
  } catch {
    return false
  }
}

/**
 * What a run's worktree holds once the run is over, as the report's line: a
 * copy left clean is removed, one with work is kept for the person to review.
 */
async function inspectWorktree($: $, w: PiWorktree): Promise<{ note: string; isKept: boolean }> {
  const base = { path: w.path, ...(w.branch !== undefined ? { branch: w.branch } : {}), ...(w.revision !== undefined ? { revision: w.revision } : {}) }
  try {
    const st = await $.vcs.status({ path: w.path, name: w.name, vcs: w.vcs, ...(w.revision !== undefined ? { since: w.revision } : {}) })
    if (st.changes === undefined) return { note: worktreeNote({ ...base, isRemoved: false, unknown: st.unknown }), isKept: true }
    if (st.changes.length === 0 && st.unpublished === 0 && (await releaseWorktree($, w, 'the pi run left it clean'))) {
      return { note: worktreeNote({ ...base, isRemoved: true }), isKept: false }
    }
    return { note: worktreeNote({ ...base, changes: st.changes, unpublished: st.unpublished, isRemoved: false }), isKept: true }
  } catch (err) {
    return {
      note: worktreeNote({ ...base, isRemoved: false, unknown: err instanceof Error ? err.message : String(err) }),
      isKept: true,
    }
  }
}

// -------------------------------------------------------------------- spend

// Writes to the stored totals, one after the other: two runs that end together both count.
let spendWrites: Promise<void> = Promise.resolve()

/** Adds a finished run's spend to this session's totals and to the stored ones (every session's). */
async function recordSpend($: $, byModel: Readonly<Record<string, ModelSpend>>): Promise<void> {
  if (Object.keys(byModel).length === 0) return
  try {
    let allTime: PiSpend | undefined
    spendWrites = spendWrites
      .then(async () => {
        // Read anew each time: another Claude Code session may have added to it.
        allTime = addSpend(normalizeSpend(await $.store.get(SPEND_KEY)), byModel)
        await $.store.set(SPEND_KEY, allTime)
      })
      .catch(() => {})
    await spendWrites
    await update($, spendAtom, spend => ({ session: addSpend(spend.session, byModel), allTime: allTime ?? addSpend(spend.allTime, byModel) }))
  } catch {
    // The totals are a convenience: a run is not failed over them.
  }
}

/** One signal for two: aborted as soon as either is. */
function eitherSignal(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const both = new AbortController()
  const fire = () => both.abort()
  if (a.aborted || b.aborted) fire()
  else {
    a.addEventListener('abort', fire, { once: true })
    b.addEventListener('abort', fire, { once: true })
  }
  return both.signal
}

type Pull = IteratorResult<{ stream: 'stdout' | 'stderr'; text: string }, { code: number | null; signal: string | null }>

type AttemptEnd = {
  exit?: { code: number | null; signal: string | null }
  spawnError?: string
  watchdog?: WatchdogKind
  /** The silence the stall watchdog allowed when it fired. */
  silenceMs?: number
  /** The run reached its maxTurns and was stopped there. */
  turnCapped?: boolean
  /** The run had spent its cost cap when its next model turn was due, and was stopped there. */
  costCapped?: boolean
}

/**
 * Runs a pi subagent job, folding pi's event stream into a tally and the live
 * row's state; `onProgress` sees the tally (and failed attempts) as it grows.
 *
 * Every REDRAW_MS the row is redrawn (so elapsed time ticks while pi is
 * silent) and the watchdogs are checked. When the provider stalls (no event
 * while pi waits on the model) or fails with a transient error, pi is killed
 * and the run resumes by forking the pi session the attempt left: the work
 * so far is kept, and the new session id gets a fresh route (on OpenRouter,
 * usually another upstream provider). Each retry doubles the stall limit;
 * later retries move to the fallback models. A hung tool, the wall clock,
 * the cost cap, Esc (`esc`), a stop from `/pi runs` (`job.stop`) and other
 * errors end the run with a named error.
 *
 * pi's own pauses are not stalls: the wait it announces ahead of a retry of
 * its own is not counted, and a compaction gets the longer of the two limits.
 *
 * The run's pi sessions are left in place: the outcome names the one that
 * holds the conversation, and the caller keeps or removes the folder.
 */
async function runPi(
  $: $,
  job: PiJob,
  esc: AbortSignal | undefined,
  onProgress?: (tally: RunTally, history: readonly string[]) => Promise<void>,
): Promise<PiOutcome> {
  const signal = eitherSignal(esc, job.stop)
  const startedAt = await $.clock.now()
  const base: PiRun = {
    agentId: job.agentId,
    isBackground: job.isBackground,
    ...(job.worktree !== undefined ? { worktree: job.worktree.path } : {}),
    ...(job.costCapUsd !== undefined ? { costCapUsd: job.costCapUsd } : {}),
    agentType: job.plan.agentType,
    description: job.description,
    model: formatModel(job.plan.model),
    startedAt,
    status: 'starting',
    steps: [],
    toolCount: 0,
    tokens: 0,
    cost: 0,
    tail: '',
  }
  await update($, runsAtom, runs => ({ ...pruneRuns(runs), [job.runKey]: base }))

  const tally = newTally()
  const history: string[] = []
  // Claude Code's deny rules and MCP servers, for the extension each attempt loads.
  const bridge = await bridgeFor($, job)
  const env: Record<string, string> = {
    PI_SUBAGENT: '1',
    ...(bridge.config !== undefined ? { [BRIDGE_ENV]: JSON.stringify(bridge.config) } : {}),
  }
  const extensions = bridge.config !== undefined ? [bridgeExtension($)] : []
  let stderr = ''
  let lastDraw = Number.NEGATIVE_INFINITY
  let hasOutput = false
  let notice: string | undefined

  const draw = async (now: number): Promise<void> => {
    lastDraw = now
    await update($, runsAtom, runs => ({
      ...runs,
      [job.runKey]: {
        ...viewOf(base, tally),
        status: hasOutput ? ('running' as const) : ('starting' as const),
        updatedAt: now,
        // What pi says it is doing now (a retry of its own, a compaction) over the bridge's last retry.
        ...((tally.activity ?? notice) !== undefined ? { notice: tally.activity ?? notice } : {}),
      },
    }))
    if (onProgress !== undefined) await onProgress(tally, history)
  }

  /** One pi process: runs until it exits, the signal aborts, or a watchdog fires. */
  const attempt = async (argv: string[], stallMs: number): Promise<AttemptEnd> => {
    const end: AttemptEnd = {}
    let lastEventAt = await $.clock.now()
    const child = $.process.spawn({ argv, env, ...(job.cwd !== undefined ? { cwd: job.cwd } : {}) })
    const iter = child[Symbol.asyncIterator]()
    let tick: Promise<'tick'> | undefined
    let pull: Promise<Pull> | undefined
    /** Ends the stream, which kills pi. Not waited on: a hung child may never answer the pull still pending. */
    const kill = () => {
      pull?.catch(() => {})
      void Promise.resolve(iter.return?.({ code: null, signal: 'SIGTERM' })).catch(() => {})
    }
    try {
      let buffer = ''
      pull = iter.next() as Promise<Pull>
      for (;;) {
        tick ??= $.clock.sleep(REDRAW_MS, signal !== undefined ? { signal } : undefined).then(() => 'tick' as const)
        const got = await Promise.race([pull, tick])
        if (got === 'tick') {
          tick = undefined
          const now = await $.clock.now()
          const silenceMs = silenceLimit(tally, stallMs, job.limits)
          end.watchdog = watchdogCheck({
            now,
            startedAt,
            lastEventAt,
            limits: job.limits,
            isToolRunning: tally.openTools.length > 0,
            stallMs: silenceMs,
          })
          if (end.watchdog !== undefined) {
            end.silenceMs = silenceMs
            kill()
            break
          }
          await draw(now)
          continue
        }
        if (got.done === true) {
          end.exit = got.value
          break
        }
        const chunk = got.value
        if (chunk.stream === 'stderr') {
          stderr = (stderr + chunk.text).slice(-4000)
          pull = iter.next() as Promise<Pull>
          continue
        }
        hasOutput = true
        const { lines, rest } = takeLines(buffer + chunk.text)
        buffer = rest
        let sawEvent = false
        let quietMs = 0
        for (const line of lines) {
          const ev = parseLine(line)
          if (ev === undefined) continue
          // A turn past the agent's maxTurns doesn't start: keep what the earlier turns found.
          if (ev.type === 'turn_start' && job.plan.maxTurns !== undefined && tally.turns >= job.plan.maxTurns) {
            end.turnCapped = true
            break
          }
          // Nor does a turn the run has no money left for. Checked here and not as the
          // cost comes in, so the turn that spends the last of it still ends as an answer.
          if (ev.type === 'turn_start' && tally.turns > 0 && isOverCostCap(tally, job.costCapUsd)) {
            end.costCapped = true
            break
          }
          applyEvent(tally, ev)
          sawEvent = true
          quietMs = quietMsOf(ev)
        }
        const now = await $.clock.now()
        // The silence clock starts once the pause pi announced is over.
        if (sawEvent) lastEventAt = now + quietMs
        if (end.turnCapped === true || end.costCapped === true) {
          kill()
          break
        }
        if (now - lastDraw >= REDRAW_MS) await draw(now)
        // Ask for more only once this piece is drawn.
        pull = iter.next() as Promise<Pull>
      }
      const ev = parseLine(buffer)
      if (ev !== undefined) applyEvent(tally, ev)
    } catch (err) {
      // Esc ends the child with the dispatch; a stop from /pi runs has only this to end it.
      if (signal?.aborted === true) kill()
      else end.spawnError = String(err)
    } finally {
      // The beat still pending rejects if the signal aborts later: nobody waits on it.
      tick?.catch(() => {})
    }
    return end
  }

  const budget = retryBudget(job.retries, job.fallbacks)
  let model = job.plan.model
  // The session the next attempt forks: the last one that holds messages.
  let resumeFrom: string | undefined
  // The session that holds the conversation once the run is over.
  let kept = job.continueSession
  let cause: FailureCause | undefined
  let turnCapped: number | undefined
  let stallMs = stallLimitFor(job.limits, 0)
  for (let n = 0; ; n++) {
    if (bridge.deny !== undefined) {
      cause = { kind: 'refused', message: bridge.deny }
      break
    }
    stallMs = stallLimitFor(job.limits, n)
    const attemptStart = await $.clock.now()
    const isResume = resumeFrom !== undefined
    const argv = buildArgv({
      piPath: job.piPath,
      plan: { ...job.plan, ...(model !== undefined ? { model } : {}) },
      prompt: isResume ? CONTINUE_PROMPT : job.prompt,
      isolate: job.isolate,
      extensions,
      session: isResume
        ? { dir: job.sessionDir, fork: resumeFrom }
        : { dir: job.sessionDir, id: job.continueSession ?? crypto.randomUUID() },
    })
    beginAttempt(tally)
    const end = await attempt(argv, stallMs)
    if (end.silenceMs !== undefined) stallMs = end.silenceMs
    // A follow-up's session held messages before this attempt; a new one only once pi wrote some.
    if (tally.sessionId !== undefined && (isResume || tally.sawMessage || tally.sessionId === job.continueSession)) {
      kept = tally.sessionId
    }
    if (end.turnCapped === true) {
      cause = undefined
      turnCapped = job.plan.maxTurns
      break
    }
    const attemptCause = classifyEnd({
      ...end,
      ...(end.costCapped === true && job.costCapUsd !== undefined ? { costCapUsd: job.costCapUsd } : {}),
      stopped: job.stop?.aborted === true,
      aborted: signal?.aborted === true,
      tally,
    })
    // A provider hiccup pi recovered from still leaves an answer worth keeping.
    const failed = attemptCause !== undefined && !(attemptCause.kind === 'provider' && tally.finalText.trim() !== '')
    if (!failed) {
      cause = undefined
      break
    }
    cause = attemptCause
    if (tally.sessionId !== undefined && (isResume || tally.sawMessage)) resumeFrom = tally.sessionId
    const now = await $.clock.now()
    if (!isRetryable(attemptCause) || n >= budget || now - startedAt >= job.limits.wallMs) break
    const ranOn = tally.models[tally.models.length - 1] ?? formatModel(model)
    history.push(attemptSummary({ n: n + 1, model: ranOn, cause: attemptCause, stallMs, elapsedMs: now - attemptStart }))
    model = retryModel(n + 1, job.plan.model, job.fallbacks)
    base.model = formatModel(model)
    notice = `${attemptCause.kind === 'watchdog' ? 'provider stalled' : 'provider error'} · retry ${n + 1}/${budget}${
      model !== job.plan.model ? ` on ${formatModel(model)}` : ''
    }`
    await draw(now)
  }

  const endedAt = await $.clock.now()
  const durationMs = endedAt - startedAt
  const lastModel = tally.models[tally.models.length - 1] ?? formatModel(model)
  // What the run changed: its worktree as it stands now (which covers what commands
  // changed too), else the files pi's own edit and write calls wrote.
  const copy = job.worktree !== undefined ? await inspectWorktree($, job.worktree) : undefined
  const changeNote = copy !== undefined ? copy.note : changeSummary(tally)
  await recordSpend($, tally.byModel)
  const error =
    cause !== undefined
      ? failureMessage({
          cause,
          agentType: job.plan.agentType,
          model: lastModel,
          elapsedMs: durationMs,
          limits: job.limits,
          tally,
          stderr,
          piPath: job.piPath,
          stallMs,
          history,
          ...(kept !== undefined ? { continueHint: continueHintFor(job.agentId) } : {}),
          ...(kept !== undefined && cause.kind !== 'user'
            ? {
                resumeHint: `By hand: inspect or continue it with \`${job.piPath} --session-dir ${job.sessionDir} --fork ${kept}\`${
                  job.cwd !== undefined ? `, run in ${job.cwd}` : ''
                }.`,
              }
            : {}),
          notes: [changeNote, blockedSummary(tally), bridgeNote(bridge.notes)].filter((l): l is string => l !== undefined),
        })
      : undefined
  const status: PiRun['status'] =
    cause?.kind === 'user' || cause?.kind === 'stopped' ? 'interrupted' : cause !== undefined ? 'failed' : 'completed'
  await update($, runsAtom, runs => ({
    ...runs,
    [job.runKey]: { ...viewOf(base, tally), status, endedAt, ...(error !== undefined ? { error } : {}) },
  }))
  return {
    tally,
    durationMs,
    history,
    ...(cause !== undefined ? { cause, error } : {}),
    ...(turnCapped !== undefined ? { turnCapped } : {}),
    ...(kept !== undefined ? { sessionId: kept } : {}),
    ...(changeNote !== undefined ? { changeNote } : {}),
    ...(copy?.isKept === true ? { isCopyKept: true } : {}),
    ...(bridge.notes.length > 0 ? { bridgeNotes: bridge.notes } : {}),
  }
}

/** Removes runs' own session folders; best effort (the OS cleans temp anyway). */
async function removeDirs($: $, dirs: readonly string[], timeoutMs = 10_000): Promise<void> {
  const own = dirs.filter(isSessionDir)
  if (own.length === 0) return
  try {
    await $.process.run(['rm', '-rf', '--', ...own], { timeoutMs })
  } catch {
    // Not fatal: the folders sit in the temp directory.
  }
}

/**
 * This user's own folder for pi's files, under the temp directory. The temp
 * directory is shared where a machine has several users, so the folder is made
 * (or checked) by `tempDirArgv` before every new agent: one process, and a
 * folder the system cleaned away mid-session comes back private.
 */
async function tempDir($: $): Promise<{ dir: string } | { deny: string }> {
  let base = tempBase(undefined)
  let user: string | undefined
  try {
    base = tempBase(await $.env.get('TMPDIR'))
    user = (await $.env.get('USER')) ?? (await $.env.get('LOGNAME')) ?? (await $.env.get('USERNAME'))
  } catch {
    // An environment that can't be read: the defaults stand.
  }
  let run: Parameters<typeof tempDirOf>[1]
  try {
    const out = await $.process.run(tempDirArgv(base), { timeoutMs: 10_000 })
    run = { exitCode: out.exitCode, stdout: out.stdout, stderr: out.stderr }
  } catch {
    // No shell to ask: the folder is named after the user instead.
  }
  return tempDirOf(base, run, user)
}

/** Whether this session's Agent tool can ask for run_in_background at all. */
async function agentExposesBackground($: $): Promise<boolean | undefined> {
  const described = (await read($, hostAtom)).agentExposesBackground
  if (described !== undefined) return described
  try {
    const agent = (await $.tool.list()).find(t => t.name === 'Agent')
    return resolveHostExposes(undefined, agent?.description)
  } catch {
    return undefined
  }
}

/** Keeps the live-row map small: finished runs past the newest 20 go. */
function pruneRuns(runs: Record<string, PiRun>): Record<string, PiRun> {
  const entries = Object.entries(runs)
  if (entries.length <= 20) return runs
  return Object.fromEntries(entries.filter(([, r]) => r.endedAt === undefined).concat(entries.slice(-20)))
}

function progressReport(job: PiJob, tally: RunTally, history: readonly string[], footer: string): string {
  const steps = tally.steps.map(s => `- ${s.isError ? '✗' : s.isDone ? '✓' : '…'} ${s.tool} ${s.summary}`)
  return [
    `# ${job.plan.agentType}: ${job.description}`,
    '',
    `Model: ${tally.models[tally.models.length - 1] ?? formatModel(job.plan.model)} (via pi)`,
    '',
    '## Tool calls',
    steps.length === 0 ? '(none yet)' : steps.join('\n'),
    '',
    ...(history.length > 0
      ? ['## Retries', ...history.map(h => `- ${h}; resumed in a fresh pi session`), '']
      : []),
    footer,
  ].join('\n')
}

/** What keeping agents reachable needs from the module that runs them. */
type Threads = {
  /**
   * This load of the module. An agent the state calls running under another
   * load's name was left behind by a reload: its pi process is gone.
   */
  instance: string
  /** What stops each agent's run going now, for `/pi runs stop`. */
  stops: Map<string, AbortController>
  /** Builds the job that continues an agent with one more message. */
  followUp: (thread: PiThread, text: string) => PiJob
}

/** A fresh stop for an agent's next run; the signal its job carries. */
function armStop(th: Threads, agentId: string): AbortSignal {
  const stop = new AbortController()
  th.stops.set(agentId, stop)
  return stop.signal
}

/** Records the agent an Agent call starts, as running. */
async function openThread(
  $: $,
  th: Threads,
  job: PiJob,
  outputFile: string,
  fallbacks: readonly PiModel[],
  name?: string,
): Promise<void> {
  const now = await $.clock.now()
  await update($, threadsAtom, threads => ({
    ...threads,
    [job.agentId]: {
      agentId: job.agentId,
      agentType: job.plan.agentType,
      ...(name !== undefined && name !== '' ? { name } : {}),
      description: job.description,
      plan: job.plan,
      ...(fallbacks.length > 0 ? { fallbacks: [...fallbacks] } : {}),
      sessionDir: job.sessionDir,
      ...(job.cwd !== undefined ? { cwd: job.cwd } : {}),
      ...(job.worktree !== undefined ? { worktree: job.worktree } : {}),
      outputFile,
      status: 'running' as const,
      runner: th.instance,
      queue: [],
      runs: 1,
      updatedAt: now,
    },
  }))
}

/** Whether a pi process of this load of the module is at work for the agent. */
function isRunning(th: Threads, thread: PiThread): boolean {
  return thread.status === 'running' && thread.runner === th.instance
}

/** Marks an agent whose run could not be seen through as failed, so it is not waited on. */
async function abandonThread($: $, th: Threads, agentId: string): Promise<void> {
  try {
    await update($, threadsAtom, threads => {
      const was = threads[agentId]
      return was === undefined || !isRunning(th, was) ? threads : { ...threads, [agentId]: { ...was, status: 'failed' as const } }
    })
  } catch {
    // Nothing more to do: a later message to it starts a run of its own.
  }
}

/**
 * Records how an agent's run ended. With a pi session to continue, the agent
 * stays reachable; without one it is forgotten and its folder removed.
 * Messages that waited on the run become its next one (`next`), and the agent
 * stays running. Agents past the newest few lose their sessions.
 */
async function settleThread(
  $: $,
  th: Threads,
  job: PiJob,
  out: PiOutcome,
): Promise<{ thread?: PiThread; next?: string }> {
  const now = await $.clock.now()
  const status: PiThread['status'] =
    out.cause === undefined ? 'idle' : out.cause.kind === 'user' || out.cause.kind === 'stopped' ? 'interrupted' : 'failed'
  // The state is written compare-and-set, so this may run again: it only fills the box.
  const box: { thread?: PiThread; next?: string; gone: string[]; copies: PiWorktree[] } = { gone: [], copies: [] }
  await update($, threadsAtom, threads => {
    box.thread = undefined
    box.next = undefined
    box.gone = []
    box.copies = []
    const { [job.agentId]: was, ...others } = threads
    let all: Record<string, PiThread> = others
    if (was === undefined || out.sessionId === undefined) {
      box.gone.push(job.sessionDir)
      if (job.worktree !== undefined) box.copies.push(job.worktree)
    } else if (was.queue.length > 0) {
      box.next = joinQueued(was.queue)
      box.thread = { ...was, sessionId: out.sessionId, status: 'running', runner: th.instance, queue: [], runs: was.runs + 1, updatedAt: now }
      all = { ...others, [job.agentId]: box.thread }
    } else {
      box.thread = {
        ...was,
        sessionId: out.sessionId,
        status,
        updatedAt: now,
        // The model reads nothing of the answer to a call Esc interrupted: it is told with the next prompt.
        ...(out.cause?.kind === 'user' && out.error !== undefined ? { untold: interruptedNotice(job.description, out.error) } : {}),
      }
      all = { ...others, [job.agentId]: box.thread }
    }
    const pruned = pruneThreads(all)
    box.gone.push(...pruned.dropped.map(t => t.sessionDir))
    for (const t of pruned.dropped) if (t.worktree !== undefined) box.copies.push(t.worktree)
    return pruned.kept
  })
  await removeDirs($, box.gone)
  // An agent that is forgotten gives its worktree back; the engine keeps one that holds work.
  for (const copy of box.copies) await releaseWorktree($, copy, 'the pi agent is no longer kept')
  return { ...(box.thread !== undefined ? { thread: box.thread } : {}), ...(box.next !== undefined ? { next: box.next } : {}) }
}

/**
 * Continues an agent's pi session with one more message, in the background.
 * The agent is already marked running (by the send, or by the run that ended).
 */
function launchFollowUp($: $, th: Threads, thread: PiThread, text: string): void {
  const job = th.followUp(thread, text)
  void (async () => {
    await $.fs
      .write(thread.outputFile, `# ${thread.agentType}: ${thread.description}\n\nContinuing the agent's pi session with a new message.\n`)
      .catch(() => {})
    // A worktree left clean was removed when the last run ended: the engine makes it again, at the same place.
    if (thread.worktree !== undefined) await makeWorktree($, thread.agentId)
    await runInBackground($, th, job, thread.outputFile, 'reply')
  })().catch(err => {
    void abandonThread($, th, thread.agentId)
    $.ui.toast(`${thread.agentType} failed to report back: ${String(err)}`)
  })
}

/**
 * A background pi subagent: progress goes to its output file, and its end
 * comes back to the session as a message, the way a background task's does.
 * `run` is an Agent call's own run; `reply` a follow-up answering a SendMessage.
 */
async function runInBackground($: $, th: Threads, job: PiJob, outputFile: string, kind: 'run' | 'reply'): Promise<void> {
  let lastWrite = 0
  const out = await runPi($, job, undefined, async (tally, history) => {
    const now = Date.now()
    if (now - lastWrite < 2000) return
    lastWrite = now
    await $.fs.write(outputFile, progressReport(job, tally, history, '## Status\nRunning…'))
  })
  th.stops.delete(job.agentId)
  const { thread, next } = await settleThread($, th, job, out)
  const ok = out.error === undefined
  const ranOn = out.tally.models[out.tally.models.length - 1] ?? formatModel(job.plan.model)
  const note = reportNote(job, out)
  const report = `${out.tally.finalText}${note !== undefined ? `\n\n${note}` : ''}`
  const final = ok
    ? `## ${kind === 'run' ? 'Final report' : 'Reply'}\n\n${report}`
    : `## ${out.cause?.kind === 'stopped' ? 'Stopped' : 'Failed'}\n\n${out.error ?? 'unknown error'}`
  await $.fs.write(outputFile, progressReport(job, out.tally, out.history, final))
  // Messages that waited on this run go to the agent now; this run's own report follows.
  if (thread !== undefined && next !== undefined) launchFollowUp($, th, thread, next)
  const meta = `${out.tally.toolCount} tool uses, ${formatTokens(out.tally.input + out.tally.output + out.tally.cacheRead + out.tally.cacheWrite)} tokens, ${formatDuration(out.durationMs)}`
  const isStopped = out.cause?.kind === 'stopped'
  $.ui.toast(`${job.plan.agentType} ${ok ? (kind === 'run' ? 'finished' : 'replied') : isStopped ? 'stopped' : 'failed'}: ${job.description}`)
  await $.prompt.submit({
    text: taskNotification({
      kind,
      agentId: job.agentId,
      agentType: job.plan.agentType,
      description: job.description,
      model: ranOn,
      meta,
      outputFile,
      ...(ok ? { report } : { error: out.error ?? 'unknown error', isStopped }),
      ...(thread !== undefined ? { continueHint: continueHintFor(job.agentId) } : {}),
    }),
  })
}

/** Stops the runs a target means, and says what became of each. */
async function stopRuns($: $, th: Threads, target: string): Promise<string> {
  const runs = await read($, runsAtom)
  const ids = stopTargets(runs, target)
  if (ids.length === 0) {
    return splitRuns(runs).active.length === 0
      ? 'No pi run is going.'
      : `No running pi agent matches "${target}". /pi runs list shows their ids.`
  }
  const stopped: string[] = []
  const gone: string[] = []
  for (const id of ids) {
    const stop = th.stops.get(id)
    if (stop === undefined) gone.push(id)
    else {
      stop.abort()
      stopped.push(id)
    }
  }
  if (gone.length > 0) {
    // Left as running by a reload that ended their pi process: put right here.
    const now = await $.clock.now()
    await update($, runsAtom, all =>
      Object.fromEntries(
        Object.entries(all).map(([key, run]) =>
          gone.includes(run.agentId) && run.endedAt === undefined
            ? [key, { ...run, status: 'failed' as const, endedAt: now, error: 'its pi process ended with a reload of the plugin' }]
            : [key, run],
        ),
      ),
    )
  }
  return [
    stopped.length > 0
      ? `Stopping ${stopped.join(', ')}. ${stopped.length === 1 ? 'It reports' : 'Each reports'} back as stopped, and the work so far is kept.`
      : '',
    gone.length > 0 ? `${gone.join(', ')}: no pi process is left to stop (the plugin was reloaded); marked as ended.` : '',
  ]
    .filter(x => x !== '')
    .join('\n')
}

export const register: Register = (on, options) => {

  // ------------------------------------------------------------- lifecycle

  // Agent calls this bridge answers, so its error handler knows them.
  const claimed = new Set<string>()

  // The agents this module has a pi process running for, and how one is continued.
  const { piPath, isolate, background, limits, retries, costCapUsd, applyDeny, shareMcp } = readOptions(options)

  const threads: Threads = {
    instance: crypto.randomUUID(),
    stops: new Map<string, AbortController>(),
    followUp: (thread, text) => ({
      piPath,
      isolate,
      limits,
      retries,
      fallbacks: thread.fallbacks ?? [],
      plan: thread.plan,
      prompt: text,
      description: thread.description,
      // No Agent row shows a follow-up; the key only keeps its tally apart.
      runKey: `${thread.agentId}#${thread.runs}`,
      agentId: thread.agentId,
      sessionDir: thread.sessionDir,
      ...(thread.sessionId !== undefined ? { continueSession: thread.sessionId } : {}),
      isBackground: true,
      ...(thread.cwd !== undefined ? { cwd: thread.cwd } : {}),
      ...(thread.worktree !== undefined ? { worktree: thread.worktree } : {}),
      ...(costCapUsd !== undefined ? { costCapUsd } : {}),
      stop: armStop(threads, thread.agentId),
      applyDeny,
      shareMcp,
    }),
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    let s = normalizeSettings(await $.store.get(STORE_KEY))
    await update($, settingsAtom, () => s)
    showStatus($, s)
    await $.command.register({
      name: 'pi',
      description: 'Choose the pi provider/model for pi subagents, map tiers, write pi agent files, check the setup, list and stop pi runs',
      argumentHint: '[status | doctor | runs [stop <id>|all] | model <provider/model[:thinking]> | tier <haiku|sonnet|opus|fable> <ref> | profile add|rm|list | fallback add|rm|clear|list | models [search]]',
      immediate: true,
    })
    await registerAgents($, s)
    try {
      s = await migrateProfiles($, s)
      await refreshAgents($)
    } catch (err) {
      $.ui.log(`pi: could not read agent files: ${String(err)}`, { to: 'debug' })
    }
    try {
      const allTime = normalizeSpend(await $.store.get(SPEND_KEY))
      await update($, spendAtom, spend => ({ ...spend, allTime }))
    } catch {
      // The totals show as they stood.
    }
    // Not waited on: the session does not start later for it.
    void checkPiAtStart($, piPath)
    return started
  })

  // ------------------------------------------------- the Agent tool, on pi

  // Where each agent type the model is offered comes from: an agent file in
  // the project or the user's folder, or somewhere the bridge can't read.
  on('agent.offer', async ($, e, next) => {
    const offered = await next(e)
    try {
      const offers = await read($, offersAtom)
      if (offers[e.agent] !== e.source) await update($, offersAtom, o => ({ ...o, [e.agent]: e.source }))
    } catch {
      // Only a hint for resolving names; never worth failing the listing over.
    }
    return offered
  })

  // Only the Agent tool reaches the bridge. A pi agent started any other way
  // (a workflow's agent(), a teammate, another plugin's spawn) would run on
  // Claude with a model the API refuses, so it is refused here with the reason.
  on('agent.spawn', async ($, e, next) => {
    if (e.fork) return next(e)
    const type = e.subagentType
    // Every subagent passes through here: a failed lookup must not block them.
    const isPi = piTypeOf(type) !== undefined || (await findPiAgent($, type).catch(() => undefined)) !== undefined
    if (!isPi) return next(e)
    return {
      deny: `${type} runs on pi, and only the Agent tool can start a pi agent. Call the Agent tool with subagent_type "${type}" instead (not a workflow agent or a teammate).`,
    }
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const target = await resolveTarget($, e.subagent_type, e.model, e.effort)
    if (target === undefined) return next(e)
    if ('deny' in target) return { deny: target.deny }
    claimed.add(e.tool_use_id)
    const { plan } = target
    if (e.isolation !== undefined && e.isolation !== 'worktree') {
      return { deny: `${plan.agentType} runs on pi, which does not support isolation "${e.isolation}"; "worktree" is the one it does.` }
    }
    const settings = await read($, settingsAtom)

    // An agent file with `background: true` always runs in the background, as in Claude Code.
    const flag = target.background ? true : (e as { run_in_background?: unknown }).run_in_background
    const mode = decideBackground(
      background,
      flag,
      background === 'auto' && flag === undefined ? await agentExposesBackground($) : undefined,
    )

    const agentId = `pi-${crypto.randomUUID().slice(0, 12)}`
    const tmp = await tempDir($)
    if ('deny' in tmp) return { deny: tmp.deny }
    // With `isolation: "worktree"` (on the call or in the agent file) pi works in a copy of its own.
    const copy = e.isolation === 'worktree' || target.isWorktree === true ? await makeWorktree($, agentId) : undefined
    if (copy !== undefined && 'deny' in copy) {
      return {
        deny: `${plan.agentType} could not get a git worktree to run in: ${copy.deny}. Call again without isolation to run it in the session's own folder.`,
      }
    }
    const job: PiJob = {
      piPath,
      isolate,
      limits,
      retries,
      fallbacks: settings.fallbacks ?? [],
      plan,
      prompt: e.prompt,
      description: e.description,
      runKey: e.tool_use_id,
      agentId,
      sessionDir: `${tmp.dir}/sessions/${agentId}`,
      isBackground: mode.background,
      ...(copy !== undefined ? { cwd: copy.cwd, worktree: copy.worktree } : {}),
      ...(costCapUsd !== undefined ? { costCapUsd } : {}),
      stop: armStop(threads, agentId),
      applyDeny,
      shareMcp,
    }

    // Where a background run, and any follow-up to this agent, writes its progress.
    const outputFile = `${tmp.dir}/${job.agentId}.md`
    await openThread($, threads, job, outputFile, settings.fallbacks ?? [], (e as { name?: string }).name)
    if (mode.background) {
      await $.fs.write(
        outputFile,
        `# ${plan.agentType}: ${e.description}\n\nStarting pi (${formatModel(plan.model)}) in the background: ${mode.reason}.${
          copy !== undefined ? `\nIt works in a git worktree of its own: ${copy.worktree.path}` : ''
        }\n`,
      )
      void runInBackground($, threads, job, outputFile, 'run').catch(err => {
        void abandonThread($, threads, job.agentId)
        $.ui.toast(`${plan.agentType} failed to report back: ${String(err)}`)
      })
      return {
        result: {
          status: 'async_launched' as const,
          isAsync: true as const,
          agentId: job.agentId,
          description: e.description,
          prompt: e.prompt,
          outputFile,
          canReadOutputFile: true,
          canContinueAgent: true,
          resolvedModel: `pi:${formatModel(plan.model)}`,
        },
      }
    }

    const out = await runPi($, job, next.signal).catch(async err => {
      // Not left as running: a message to it would wait on a run that is gone.
      await abandonThread($, threads, job.agentId)
      throw err
    })
    threads.stops.delete(job.agentId)
    const settled = await settleThread($, threads, job, out)
    if (settled.thread !== undefined && settled.next !== undefined) launchFollowUp($, threads, settled.thread, settled.next)
    if (out.error !== undefined) return { deny: out.error }
    const note = reportNote(job, out)
    return {
      result: agentRecord({
        agentId: job.agentId,
        agentType: plan.agentType,
        prompt: e.prompt,
        tally: out.tally,
        durationMs: out.durationMs,
        ...(note !== undefined ? { note } : {}),
        canContinue: settled.thread !== undefined,
        ...(out.isCopyKept === true && job.worktree !== undefined
          ? { worktree: { path: job.worktree.path, ...(job.worktree.branch !== undefined ? { branch: job.worktree.branch } : {}) } }
          : {}),
      }),
    }
  }).catch(($, e, next) =>
    next.called
      ? next(e)
      : piTypeOf((e as { subagent_type?: unknown }).subagent_type) !== undefined || claimed.has(e.tool_use_id)
        ? { deny: `The pi bridge failed: ${next.error?.message ?? 'unknown error'}` }
        : next(e),
  )

  // ------------------------------------------- follow-ups through SendMessage

  // A message to a pi agent (by its id, or the name its Agent call gave it)
  // continues that agent's pi session in the background; the answer comes
  // back as a task notification. Everything else is the engine's to deliver.
  on('session.send', async ($, e, next) => {
    const now = await $.clock.now()
    // The state is written compare-and-set, so this may run again: it only fills the box.
    const box: { thread?: PiThread; verdict?: 'queued' | 'start' | 'gone'; text?: string } = {}
    await update($, threadsAtom, all => {
      box.thread = undefined
      box.verdict = undefined
      const thread = findThread(all, e.to)
      if (thread === undefined) return all
      box.thread = thread
      if (isRunning(threads, thread)) {
        box.verdict = 'queued'
        return { ...all, [thread.agentId]: { ...thread, queue: [...thread.queue, e.text] } }
      }
      if (thread.sessionId === undefined) {
        box.verdict = 'gone'
        return all
      }
      box.verdict = 'start'
      // Messages a run lost to a reload left waiting go along with this one.
      box.thread = { ...thread, status: 'running', runner: threads.instance, queue: [], runs: thread.runs + 1, updatedAt: now }
      box.text = joinQueued([...thread.queue, e.text])
      return { ...all, [thread.agentId]: box.thread }
    })
    if (box.thread === undefined) {
      if (!isPiAgentId(e.to)) return next(e)
      return {
        isDelivered: false as const,
        reason: `No pi agent ${e.to} can be continued in this session: its pi session is no longer kept (the newest ${THREADS_KEPT} are, until the session ends). Start a new one with the Agent tool.`,
      }
    }
    if (box.verdict === 'gone') {
      return {
        isDelivered: false as const,
        reason: `The pi agent ${box.thread.agentId} was stopped before it wrote a pi session, so there is nothing to continue. Start a new one with the Agent tool.`,
      }
    }
    if (box.verdict === 'start') launchFollowUp($, threads, box.thread, box.text ?? e.text)
    return { isDelivered: true as const }
  }).catch(($, e, next) =>
    next.called
      ? next(e)
      : isPiAgentId(e.to)
        ? { isDelivered: false as const, reason: `The pi bridge failed: ${next.error?.message ?? 'unknown error'}` }
        : next(e),
  )

  // What a run the person interrupted had done reaches the model with their
  // next prompt, as context they don't see: the interrupted call's own result
  // carries none of it.
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || e.isMeta === true) return next(e)
    let untold: string[] = []
    try {
      const pending = Object.values(await read($, threadsAtom)).filter(t => t.untold !== undefined)
      if (pending.length > 0) {
        const ids = new Set(pending.map(t => t.agentId))
        await update($, threadsAtom, all =>
          Object.fromEntries(
            Object.entries(all).map(([id, t]) => {
              if (!ids.has(id)) return [id, t]
              const { untold: _, ...told } = t
              return [id, told]
            }),
          ),
        )
        untold = pending.map(t => t.untold ?? '').filter(t => t !== '')
      }
    } catch {
      // A note that could not be read is not worth holding the prompt for.
    }
    return untold.length === 0 ? next(e) : next({ ...e, context: [...(e.context ?? []), ...untold] })
  })

  // A finished agent's pi session is of no use once the session is over. One
  // the person interrupted, or that failed, stays for them to pick up by hand.
  on('session.end', async ($, e, next) => {
    try {
      const idle = Object.values(await read($, threadsAtom)).filter(t => t.status === 'idle')
      await removeDirs($, idle.map(t => t.sessionDir), 2_000)
      // Their worktrees go back to the engine, which keeps any that holds work.
      await Promise.all(idle.map(t => (t.worktree !== undefined ? releaseWorktree($, t.worktree, 'the session ended') : undefined)))
    } catch {
      // The folders sit in the temp directory; the exit is not held up for them.
    }
    return next(e)
  })

  // The engine computes the Agent tool's description (with or without the
  // run_in_background paragraph) before the model sees it: note which.
  on('tool.describe', { tool: 'Agent' }, async ($, e, next) => {
    const described = await next(e)
    const exposes = hostExposesBackground(described.description)
    const host = await read($, hostAtom)
    if (host.agentExposesBackground !== exposes) await update($, hostAtom, () => ({ agentExposesBackground: exposes }))
    return described
  })

  // ---------------------------------------------------- the live Agent row

  on('ui.render', { component: 'ToolUse', props: { tool: 'Agent' } }, async ($, e, next) => {
    // Rows of pi runs only: the bridge keeps a run for each Agent call it answers.
    const run = (await read($, runsAtom))[e.requestId]
    if (run === undefined || !shouldDrawLiveRow(run, e.props)) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const elapsed = formatDuration((await $.clock.now()) - run.startedAt)
    const meta = [
      `${run.toolCount} tool use${run.toolCount === 1 ? '' : 's'}`,
      `${formatTokens(run.tokens)} tokens`,
      formatCost(run.cost),
      elapsed,
    ]
      .filter(x => x !== '')
      .join(' · ')
    return (
      <Box flexDirection="column">
        <Text>
          <Text bold>{run.agentType}</Text>({run.description}) <Text dimColor>π {run.model}</Text>
        </Text>
        {run.steps.map((s, i) => (
          <Text dimColor={s.isDone}>
            {i === 0 ? '  ⎿  ' : '     '}
            <Text color={s.isError ? 'red' : undefined}>{s.tool}</Text> {s.summary}
          </Text>
        ))}
        {run.tail !== '' && <Text dimColor>{`     ${run.tail}`}</Text>}
        {run.notice !== undefined && <Text color="yellow">{`     ⟳ ${run.notice}`}</Text>}
        <Text dimColor>{`     ${run.status === 'starting' ? 'Starting pi… · ' : ''}${meta}`}</Text>
      </Box>
    )
  })

  // --------------------------------------------------------------- /pi runs

  on('ui.render', { component: 'Pane', requestId: RUNS_PANE }, async ($, e) => {
    const runs = await read($, runsAtom)
    const spend = await read($, spendAtom)
    const now = await $.clock.now()
    const text = renderRuns({
      runs,
      now,
      session: spend.session,
      allTime: spend.allTime,
      ...(costCapUsd !== undefined ? { capUsd: costCapUsd } : {}),
    })
    if (e.surface === 'mobile') {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          <Text>{text}</Text>
          <Text dimColor>Stop a run with /pi runs stop &lt;agent id&gt;.</Text>
        </Box>
      )
    }
    const { Box, Text, Button } = $.ui.resolve(e)
    const { active } = splitRuns(runs)
    // The list as text, less its first lines: the running ones are drawn here, each with its Stop.
    const rest = text.split('\n').slice(1 + active.length)
    return (
      <Box flexDirection="column">
        <Text bold>{active.length === 0 ? 'No pi run is going.' : `Running (${active.length})`}</Text>
        {active.map(run => (
          <Box key={`run:${run.agentId}`}>
            <Button key={`stop:${run.agentId}`} label="Stop" onPress={() => void stopRuns($, threads, run.agentId).then(msg => $.ui.toast(msg))} />
            <Text>{` ${runLine(run, now)}`}</Text>
          </Box>
        ))}
        {rest.map(line => (
          <Text dimColor={line.startsWith('  ')}>{line}</Text>
        ))}
        <Box>
          {active.length > 1 && (
            <Button key="stop-all" label="Stop all" onPress={() => void stopRuns($, threads, 'all').then(msg => $.ui.toast(msg))} />
          )}
          <Button key="close" label="Close" role="dismiss" onPress={() => void $.ui.close({ id: RUNS_PANE })} />
        </Box>
      </Box>
    )
  })

  // ---------------------------------------------------------- /pi command

  on('command.run', { command: 'pi' }, async ($, e) => {
    const args = e.args.trim().split(/\s+/).filter(a => a !== '')
    const [sub, ...rest] = args
    const s = await read($, settingsAtom)

    if (sub === undefined || sub === 'models' || sub === 'pick') {
      await update($, pickerAtom, p => ({ ...p, filter: rest.join(' ') }))
      await refreshAgents($)
      await $.ui.open({ id: PANE, title: 'pi models', focus: true, closeOnEscape: true })
      await loadModels($, piPath)
      return { text: 'Opened the pi model picker.' }
    }

    if (sub === 'status') {
      const agents = await refreshAgents($)
      return { text: describe(s, agents, await $.session.cwd(), await homeDir($)) }
    }
    if (sub === 'help') return { text: HELP }
    if (sub === 'doctor' || sub === 'check') return { text: await runDoctor($, piPath, s, background, { applyDeny, shareMcp }) }

    if (sub === 'runs' || sub === 'run') {
      const [action, target] = rest
      if (action === 'stop') {
        if (target === undefined) return { text: 'Usage: /pi runs stop <agent id>|all' }
        return { text: await stopRuns($, threads, target) }
      }
      if (action === 'reset') {
        await $.store.set(SPEND_KEY, {})
        await update($, spendAtom, () => ({ session: {}, allTime: {} }))
        return { text: 'The spend totals are back at zero.' }
      }
      if (action !== undefined && action !== 'list') return { text: 'Usage: /pi runs [list | stop <agent id>|all | reset]' }
      const spend = await read($, spendAtom)
      const text = renderRuns({
        runs: await read($, runsAtom),
        now: await $.clock.now(),
        session: spend.session,
        allTime: spend.allTime,
        ...(costCapUsd !== undefined ? { capUsd: costCapUsd } : {}),
      })
      if (action === 'list') return { text }
      // Where a pane can be placed it stays open and current, with a Stop on each run; elsewhere the list is the answer.
      try {
        const { isPlaced } = await $.ui.open({ id: RUNS_PANE, title: 'pi runs', focus: true, closeOnEscape: true })
        if (isPlaced) return { text: 'Opened the pi runs view.' }
      } catch {
        // No pane here.
      }
      return { text }
    }

    if (sub === 'model') {
      const ref = rest[0]
      if (ref === undefined) return { text: `Default pi model: ${formatModel(s.defaultModel)}` }
      if (ref === 'reset') {
        const { defaultModel: _, ...without } = s
        await saveSettings($, without)
        return { text: 'pi subagents now use pi’s own default model.' }
      }
      const model = parseModelRef(ref)
      if (model === undefined) return { text: `Not a model reference: ${ref}` }
      await saveSettings($, { ...s, defaultModel: model })
      return { text: `pi subagents now run on ${formatModel(model)}.` }
    }

    if (sub === 'tier') {
      const [alias, ref] = rest
      if (alias === undefined || !(TIER_ALIASES as readonly string[]).includes(alias)) {
        return { text: `Usage: /pi tier <${TIER_ALIASES.join('|')}> <provider/model[:thinking]|reset>` }
      }
      const tiers = { ...s.tiers }
      if (ref === undefined || ref === 'reset') delete tiers[alias as keyof typeof tiers]
      else {
        const model = parseModelRef(ref)
        if (model === undefined) return { text: `Not a model reference: ${ref}` }
        tiers[alias as keyof typeof tiers] = model
      }
      await saveSettings($, { ...s, tiers })
      const now = tiers[alias as keyof typeof tiers]
      return {
        text:
          now === undefined
            ? `Agent model "${alias}" no longer maps to a pi model.`
            : `Agent calls on pi types with model "${alias}" now run ${formatModel(now)}.`,
      }
    }

    if (sub === 'profile' || sub === 'profiles') {
      const flags = rest.filter(w => w.startsWith('--'))
      const [action, name, ref, ...more] = rest.filter(w => !w.startsWith('--'))
      const isUser = flags.includes('--user')
      const readOnly = flags.includes('--read-only')
      const cwd = await $.session.cwd()
      const home = await homeDir($)
      if (action === 'list' || action === undefined) {
        const agents = await refreshAgents($)
        return {
          text:
            agents.length === 0
              ? `No pi agents yet. Add one: ${PROFILE_USAGE}`
              : agents.map(a => agentLine(a, cwd, home)).join('\n'),
        }
      }
      if (action === 'rm' || action === 'remove') {
        if (name === undefined) return { text: 'Usage: /pi profile rm <name> [--user]' }
        const files = await scanAgentFiles($)
        const file = files.find(f => f.name === name && (isUser ? f.scope === 'user' : true))
        if (file === undefined) return { text: `No agent file named ${name}${isUser ? ' in ~/.claude/agents' : ''}.` }
        if (!isPiModelRef(file.model)) {
          return { text: `${shortPath(file.path, cwd, home)} is not a pi agent (its model is not pi:…); edit or delete it yourself.` }
        }
        await $.process.run(['rm', '-f', '--', file.path], { timeoutMs: 10_000 })
        await refreshAgents($)
        return { text: `Removed ${shortPath(file.path, cwd, home)}. ${name} leaves the agent list once Claude Code reloads its agents (restart the session if it is still listed).` }
      }
      if (action === 'add') {
        if (name === undefined || ref === undefined) return { text: `Usage: ${PROFILE_USAGE}` }
        if (!isValidProfileName(name)) {
          return { text: `Agent names here use letters, digits, _ and - and cannot be ${BUILTIN_AGENTS.join(' or ')}.` }
        }
        const model = parseModelRef(ref.replace(/^pi:/, ''))
        if (model === undefined) return { text: `Not a model reference: ${ref}` }
        if (isUser && home === undefined) return { text: 'Could not find your home folder for --user.' }
        const dir = isUser ? `${home}/.claude/agents` : `${cwd}/.claude/agents`
        const path = `${dir}/${name}.md`
        if (await $.fs.exists(path).catch(() => false)) {
          return { text: `${shortPath(path, cwd, home)} already exists. Edit it, or remove it first with /pi profile rm ${name}${isUser ? ' --user' : ''}.` }
        }
        const words = more.join(' ').trim()
        const description =
          words !== ''
            ? `${words}${/[.!?]$/.test(words) ? '' : '.'} Runs on pi (${formatModel(model)}).`
            : profileDescription({ name, model, readOnly })
        await writeAgentFile($, path, renderAgentFile({ name, model, readOnly, description }))
        const others = (await scanAgentFiles($)).filter(f => f.name === name && f.path !== path)
        const shadow =
          others.length > 0 ? ` Another agent file also defines ${name} (${others.map(f => shortPath(f.path, cwd, home)).join(', ')}); Claude Code uses the project's over the user's.` : ''
        return {
          text: `Wrote ${shortPath(path, cwd, home)}: the subagent type ${name} runs on pi (${formatModel(model)})${readOnly ? ', read-only' : ''}. Claude Code lists it once it reloads its agents (restart the session if it doesn't show yet).${shadow}`,
        }
      }
      return { text: `Usage: ${PROFILE_USAGE} | /pi profile rm <name> [--user] | /pi profile list` }
    }

    if (sub === 'fallback' || sub === 'fallbacks') {
      const [action, ...refs] = rest
      const list = s.fallbacks ?? []
      const save = async (next: PiModel[]) => {
        const { fallbacks: _, ...without } = s
        await saveSettings($, next.length > 0 ? { ...without, fallbacks: next } : without, false)
      }
      if (action === undefined || action === 'list') {
        return {
          text:
            list.length === 0
              ? 'No fallback models. A stalled pi run is retried on its own model; add fallbacks with /pi fallback add <provider/model[:thinking]> …'
              : `When a pi run stalls, retry 1 keeps its model, then: ${list.map(m => formatModel(m)).join(' → ')}`,
        }
      }
      if (action === 'clear') {
        await save([])
        return { text: 'Fallback models cleared.' }
      }
      if (action === 'add' || action === 'rm' || action === 'remove') {
        if (refs.length === 0) return { text: `Usage: /pi fallback ${action} <provider/model[:thinking]> …` }
        const models: PiModel[] = []
        for (const ref of refs) {
          const m = parseModelRef(ref)
          if (m === undefined) return { text: `Not a model reference: ${ref}` }
          models.push(m)
        }
        const same = (a: PiModel, b: PiModel) => formatModel(a) === formatModel(b)
        const next =
          action === 'add'
            ? [...list.filter(f => !models.some(m => same(f, m))), ...models]
            : list.filter(f => !models.some(m => same(f, m)))
        await save(next)
        return {
          text:
            next.length === 0
              ? 'No fallback models left.'
              : `Fallback models: ${next.map(m => formatModel(m)).join(' → ')}`,
        }
      }
      return { text: 'Usage: /pi fallback <add|rm|clear|list> [provider/model[:thinking] …]' }
    }

    // `/pi openai/gpt-5.5` is shorthand for `/pi model openai/gpt-5.5`.
    const model = parseModelRef(sub)
    if (model !== undefined && rest.length === 0 && sub.includes('/')) {
      await saveSettings($, { ...s, defaultModel: model })
      return { text: `pi subagents now run on ${formatModel(model)}.` }
    }
    return { text: HELP }
  })

  // ------------------------------------------------------ the model picker

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const p: PiPicker = await read($, pickerAtom)
    const s = await read($, settingsAtom)
    const agents = (await read($, agentsAtom)).list
    if (e.surface === 'mobile') {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          <Text>{describe(s, agents, await $.session.cwd(), await homeDir($))}</Text>
          <Text dimColor>Set models with /pi model provider/model[:thinking].</Text>
        </Box>
      )
    }
    const { Box, Text, Button, Select, Input } = $.ui.resolve(e)
    const targets = [
      { value: 'default', label: `Default (pi:agent, pi:explore) — ${formatModel(s.defaultModel)}` },
      ...TIER_ALIASES.map(a => ({ value: `tier:${a}`, label: `Agent model "${a}" — ${formatModel(s.tiers[a])}` })),
      ...agents.map(a => ({ value: `agent:${a.path}`, label: `${a.name} (${a.scope} agent file) — ${formatModel(a.model)}` })),
    ]
    const matches = filterModels(p.models, p.filter)
    const room = Math.max(5, Math.min(60, e.props.scroll.bodyRows - 8))
    const shown = matches.slice(0, room)
    const current = currentFor(s, agents, p.target)
    const currentValue = current === undefined ? undefined : `${current.provider}/${current.model}`
    return (
      <Box flexDirection="column">
        <Select
          key="target"
          label="Set model for "
          value={p.target}
          options={targets}
          onSelect={(v: string) => void update($, pickerAtom, x => ({ ...x, target: v }))}
        />
        <Select
          key="thinking"
          label="Thinking "
          value={p.thinking}
          options={[{ value: 'inherit', label: 'pi default' }, ...THINKING_LEVELS.map(t => ({ value: t }))]}
          onSelect={(v: string) => void update($, pickerAtom, x => ({ ...x, thinking: v }))}
        />
        <Input
          key="filter"
          label="Filter "
          placeholder="provider or model, e.g. openai 5.5"
          value={p.filter}
          autoFocus
          submitLabel="filter"
          onInput={(v: string) => void update($, pickerAtom, x => ({ ...x, filter: v }))}
          onSubmit={(v: string) => void update($, pickerAtom, x => ({ ...x, filter: v }))}
        />
        {p.isLoading && <Text dimColor>Loading models from pi…</Text>}
        {p.error !== undefined && <Text color="red">{p.error}</Text>}
        {!p.isLoading && p.error === undefined && (
          <Text dimColor>
            {matches.length} model{matches.length === 1 ? '' : 's'}
            {matches.length > shown.length ? `, first ${shown.length} shown — type to narrow` : ''}
            {' — Tab to a model, Enter to use it'}
          </Text>
        )}
        {shown.length > 0 && (
          <Box flexDirection="column">
            {shown.map(m => {
              const id = `${m.provider}/${m.model}`
              const isCurrent = id === currentValue
              return (
                <Button
                  key={`m:${id}`}
                  plain
                  onPress={() => {
                    const picked = parseModelRef(id)
                    if (picked === undefined) return
                    void applyPick($, picked).then(msg => $.ui.toast(msg))
                  }}
                >
                  {isCurrent ? '● ' : '  '}
                  {id} <Text dimColor>{`${m.context}${m.thinking ? ' · thinking' : ''}`}</Text>
                </Button>
              )
            })}
          </Box>
        )}
        <Box>
          <Button key="refresh" label="Refresh" onPress={() => void loadModels($, piPath)} />
          <Button key="close" label="Close" role="dismiss" onPress={() => void $.ui.close({ id: PANE })} />
        </Box>
      </Box>
    )
  })
}

/** A path as the person reads it: relative to the project, or under `~`. */
function shortPath(path: string, cwd: string, home?: string): string {
  if (path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1)
  if (home !== undefined && path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`
  return path
}

function agentLine(a: PiAgentSummary, cwd: string, home?: string): string {
  const head = `${a.name} → ${formatModel(a.model)}${a.readOnly ? ' (read-only)' : ''} · ${shortPath(a.path, cwd, home)}`
  return [head, ...a.warnings.map(w => `    ⚠ ${w}`)].join('\n')
}

function describe(s: PiSettings, agents: readonly PiAgentSummary[], cwd: string, home?: string): string {
  const lines = [
    `pi:agent, pi:explore → ${formatModel(s.defaultModel)}`,
    ...TIER_ALIASES.filter(a => s.tiers[a] !== undefined).map(a => `Agent model "${a}" → ${formatModel(s.tiers[a])}`),
    ...(agents.length > 0 ? ['Agent files on pi:', ...agents.map(a => `  ${agentLine(a, cwd, home)}`)] : []),
    ...(s.fallbacks !== undefined && s.fallbacks.length > 0
      ? [`Fallbacks when a run stalls: ${s.fallbacks.map(m => formatModel(m)).join(' → ')}`]
      : []),
  ]
  return lines.join('\n')
}

const PROFILE_USAGE = '/pi profile add <name> <provider/model[:thinking]> [--read-only] [--user] [description]'

const HELP = [
  '/pi                         open the model picker',
  '/pi status                  show which pi models the pi subagents and pi agent files use',
  '/pi doctor                  check pi, its version, and the sign-in and id of every model set here',
  '/pi runs                    list pi runs with their cost, and what each model has spent (list: as text)',
  '/pi runs stop <id>|all      stop a running pi agent; its work so far is kept (reset: zero the spend totals)',
  '/pi model <ref>|reset       set the default model (ref: provider/model[:thinking])',
  '/pi <provider/model>        shorthand for /pi model',
  '/pi tier <alias> <ref>|reset  map the Agent tool’s model alias (haiku, sonnet, opus, fable) to a pi model',
  `${PROFILE_USAGE}`,
  '                            write .claude/agents/<name>.md (--user: ~/.claude/agents/) with model: pi:<ref>',
  '/pi profile rm <name> [--user] | list   remove or list pi agent files',
  '/pi fallback add <ref> …    models a stalled run moves to from its 2nd retry (rm <ref>, clear, list)',
  '/pi models [search]         open the picker filtered',
  'Any agent file in .claude/agents/ or ~/.claude/agents/ with model: pi:<provider>/<model> runs on pi.',
].join('\n')
