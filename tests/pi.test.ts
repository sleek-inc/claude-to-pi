import { expect, test } from 'claude-code/testing'

import {
  EMPTY_SETTINGS,
  agentRecord,
  applyEvent,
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
  hostExposesBackground,
  interruptedNotice,
  isOverCostCap,
  isPiAgentId,
  isRetryable,
  joinQueued,
  lineTotals,
  pruneThreads,
  quietMsOf,
  silenceLimit,
  taskNotification,
  isSessionDir,
  tempBase,
  tempDirArgv,
  tempDirOf,
  worktreeNote,
  isTransientError,
  lastStep,
  retryBudget,
  retryModel,
  stallLimitFor,
  readOptions,
  resolveHostExposes,
  shouldDrawLiveRow,
  stderrTail,
  watchdogCheck,
  formatModel,
  newTally,
  parseLine,
  parseModelList,
  parseModelRef,
  planRun,
  takeLines,
} from '../hooks/pi'
import type { PiThread } from '../types'
import { FIXTURE_LINES } from './fixture'

test('model references parse provider, nested ids and thinking', async () => {
  expect(parseModelRef('openai/gpt-5.5')).toEqual({ provider: 'openai', model: 'gpt-5.5' })
  expect(parseModelRef('openrouter/anthropic/claude-x:high')).toEqual({
    provider: 'openrouter',
    model: 'anthropic/claude-x',
    thinking: 'high',
  })
  expect(parseModelRef('sonnet')).toEqual({ provider: '', model: 'sonnet' })
  expect(parseModelRef('')).toBeUndefined()
  expect(formatModel(parseModelRef('openai/gpt-5.5:low'))).toBe('openai/gpt-5.5:low')
  expect(formatModel(undefined)).toBe('pi default')
})

test('pi --list-models output becomes rows and filters by words', async () => {
  const rows = parseModelList(
    [
      'provider      model             context  max-out  thinking  images',
      'openai        gpt-5.5           272K     128K     yes       yes',
      'openrouter    qwen/qwen3-coder  262K     65K      no        no',
    ].join('\n'),
  )
  expect(rows).toEqual([
    { provider: 'openai', model: 'gpt-5.5', context: '272K', thinking: true },
    { provider: 'openrouter', model: 'qwen/qwen3-coder', context: '262K', thinking: false },
  ])
  expect(filterModels(rows, 'router coder').map(r => r.model)).toEqual(['qwen/qwen3-coder'])
})

test('a built-in run is planned from the tier, then the default; effort sets thinking', async () => {
  const settings = {
    ...EMPTY_SETTINGS,
    defaultModel: { provider: 'openai', model: 'gpt-5.5' },
    tiers: { haiku: { provider: 'openai', model: 'gpt-5.4-mini' } },
  }
  expect(planRun(settings, 'agent')?.model).toEqual({ provider: 'openai', model: 'gpt-5.5' })
  expect(planRun(settings, 'agent', 'haiku')?.model?.model).toBe('gpt-5.4-mini')
  expect(planRun(settings, 'agent')?.mcp).toBe(true)
  expect(planRun(settings, 'explore')).toMatchObject({ readOnly: true, tools: ['read', 'grep', 'find', 'ls'], mcp: false })
  expect(planRun(settings, 'agent', undefined, 'high')?.model?.thinking).toBe('high')
  // Agent files plan their own runs.
  expect(planRun(settings, 'qwen')).toBeUndefined()
})

test('argv asks pi for JSON, no session, the model and read-only tools', async () => {
  const argv = buildArgv({
    piPath: 'pi',
    plan: { agentType: 'pi:explore', model: { provider: 'openai', model: 'gpt-5.5', thinking: 'low' }, readOnly: true },
    prompt: '-starts with a dash',
    isolate: true,
  })
  expect(argv.slice(0, 5)).toEqual(['pi', '--print', '--mode', 'json', '--no-session'])
  expect(argv).toContain('--no-extensions')
  expect(argv).toContain('--no-skills')
  expect(argv[argv.indexOf('--model') + 1]).toBe('openai/gpt-5.5')
  expect(argv[argv.indexOf('--thinking') + 1]).toBe('low')
  expect(argv[argv.indexOf('--tools') + 1]).toBe('read,grep,find,ls')
  expect(argv.slice(-2)).toEqual(['--', '-starts with a dash'])
})

test('the event stream tallies tools, usage and the final answer', async () => {
  const { lines, rest } = takeLines(FIXTURE_LINES.join('\n') + '\n{"type":"partial')
  expect(rest).toBe('{"type":"partial')
  const tally = newTally()
  for (const line of lines) {
    const ev = parseLine(line)
    if (ev !== undefined) applyEvent(tally, ev)
  }
  expect(tally.toolCount).toBe(1)
  expect(tally.steps).toEqual([{ tool: 'ls', summary: 'src', isDone: true, isError: false }])
  expect(tally.finalText).toBe('Found 2 files. DONE')
  expect(tally.input).toBe(150)
  expect(tally.output).toBe(30)
  expect(tally.models).toEqual(['openai/gpt-4.1-mini'])
  expect(tally.isSettled).toBe(true)
  expect(tally.error).toBeUndefined()

  const record = agentRecord({ agentId: 'pi-1', agentType: 'pi:agent', prompt: 'p', tally, durationMs: 1234 })
  expect(record.status).toBe('completed')
  expect(record.content).toEqual([{ type: 'text', text: 'Found 2 files. DONE' }])
  expect(record.resolvedModel).toBe('pi:openai/gpt-4.1-mini')
  expect(record.totalTokens).toBe(180)
  expect(record.toolStats.searchCount).toBe(1)
})

test('an errored assistant message is the run error', async () => {
  const tally = newTally()
  applyEvent(tally, {
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 Unauthorized', usage: {} },
  })
  expect(tally.error).toBe('401 Unauthorized')
})

test('plugin options default to auto background, 90 s stall, 180 s idle, 2 retries and a 30 min cap', async () => {
  expect(readOptions({})).toEqual({
    piPath: 'pi',
    isolate: true,
    background: 'auto',
    limits: { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 },
    retries: 2,
    applyDeny: true,
    shareMcp: true,
  })
  const o = readOptions({
    piPath: '/bin/pi',
    isolate: false,
    background: 'Never',
    idleTimeoutSec: 30,
    maxRunMinutes: '5',
    stallTimeoutSec: '45',
    stallRetries: 0,
    denyRules: false,
    shareMcpServers: false,
  })
  expect(o).toEqual({
    piPath: '/bin/pi',
    isolate: false,
    background: 'never',
    limits: { idleMs: 30_000, wallMs: 300_000, stallMs: 45_000 },
    retries: 0,
    applyDeny: false,
    shareMcp: false,
  })
  expect(readOptions({ background: 'sometimes', idleTimeoutSec: -1, maxRunMinutes: 'x' }).background).toBe('auto')
  expect(readOptions({ idleTimeoutSec: 0 }).limits.idleMs).toBe(180_000)
  expect(readOptions({ stallRetries: -1 }).retries).toBe(2)
  expect(readOptions({ stallRetries: 2.7 }).retries).toBe(2)
  expect(readOptions({ stallRetries: 99 }).retries).toBe(10)
})

test('auto backgrounds a run when the host Agent tool cannot ask for it', async () => {
  expect(hostExposesBackground('… using the run_in_background parameter …')).toBe(true)
  expect(hostExposesBackground('Launch a new agent')).toBe(false)
  expect(hostExposesBackground(undefined)).toBeUndefined()

  const bg = (mode: 'auto' | 'always' | 'never', flag: unknown, exposes: boolean | undefined) =>
    decideBackground(mode, flag, exposes).background
  expect(bg('auto', true, true)).toBe(true)
  expect(bg('auto', true, false)).toBe(true)
  expect(bg('auto', false, false)).toBe(false)
  expect(bg('auto', undefined, true)).toBe(false)
  expect(bg('auto', undefined, undefined)).toBe(false)
  expect(bg('auto', undefined, false)).toBe(true)
  expect(bg('always', undefined, true)).toBe(true)
  expect(bg('never', true, false)).toBe(false)
  expect(decideBackground('auto', undefined, false).reason).toContain('no run_in_background')
})

test('watchdogs: the wall-clock cap, the stall limit on the model, the idle limit on tools', async () => {
  const limits = { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 }
  // Waiting on the model: silence past the stall limit is a stall.
  expect(watchdogCheck({ now: 89_999, startedAt: 0, lastEventAt: 0, limits })).toBeUndefined()
  expect(watchdogCheck({ now: 90_000, startedAt: 0, lastEventAt: 0, limits })).toBe('stall')
  expect(watchdogCheck({ now: 150_000, startedAt: 0, lastEventAt: 0, limits, stallMs: 180_000 })).toBeUndefined()
  // A tool running: the same silence is normal until the idle limit.
  expect(watchdogCheck({ now: 179_999, startedAt: 0, lastEventAt: 0, limits, isToolRunning: true })).toBeUndefined()
  expect(watchdogCheck({ now: 180_000, startedAt: 0, lastEventAt: 0, limits, isToolRunning: true })).toBe('idle')
  expect(watchdogCheck({ now: 1_000_000, startedAt: 0, lastEventAt: 950_000, limits })).toBeUndefined()
  expect(watchdogCheck({ now: 1_800_000, startedAt: 0, lastEventAt: 1_799_000, limits })).toBe('wall')
  expect([0, 1, 2].map(n => stallLimitFor(limits, n))).toEqual([90_000, 180_000, 360_000])
})

test('the tally knows whether a tool runs, and the session it writes', async () => {
  const tally = newTally()
  applyEvent(tally, { type: 'session', version: 3, id: 'sess-1' })
  expect(tally.sessionId).toBe('sess-1')
  expect(tally.sawMessage).toBe(false)
  applyEvent(tally, { type: 'message_end', message: { role: 'user', content: 'go' } })
  expect(tally.sawMessage).toBe(true)
  applyEvent(tally, { type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'make' } })
  expect(tally.openTools).toEqual(['a'])
  applyEvent(tally, { type: 'tool_execution_start', toolCallId: 'b', toolName: 'read', args: { path: 'x' } })
  applyEvent(tally, { type: 'tool_execution_end', toolCallId: 'a', isError: false })
  expect(tally.openTools).toEqual(['b'])

  // A new attempt keeps counts but not the answer, session or open tools;
  // the step the killed attempt left running reads as failed.
  tally.finalText = 'half'
  beginAttempt(tally)
  expect(tally.openTools).toEqual([])
  expect(tally.sessionId).toBeUndefined()
  expect(tally.sawMessage).toBe(false)
  expect(tally.finalText).toBe('')
  expect(tally.toolCount).toBe(2)
  expect(tally.steps[1]).toEqual({ tool: 'read', summary: 'x', isDone: true, isError: true })
})

test('stalls and transient provider errors are retried; the rest is not', async () => {
  expect(isRetryable({ kind: 'watchdog', watchdog: 'stall' })).toBe(true)
  expect(isRetryable({ kind: 'watchdog', watchdog: 'idle' })).toBe(false)
  expect(isRetryable({ kind: 'watchdog', watchdog: 'wall' })).toBe(false)
  expect(isRetryable({ kind: 'user' })).toBe(false)
  expect(isRetryable({ kind: 'spawn', message: 'ENOENT' })).toBe(false)
  expect(isRetryable({ kind: 'exit', code: 1, signal: null })).toBe(false)
  for (const m of [
    'Request timed out',
    '504 Gateway Timeout',
    'terminated',
    'fetch failed',
    'socket hang up',
    '502 Provider returned error',
    '429 Rate limit exceeded upstream',
    'stream ended before completion',
  ]) {
    expect(isTransientError(m)).toBe(true)
  }
  for (const m of [
    '401 Unauthorized',
    'Model "nosuch/model" not found',
    'No endpoints found matching your data policy',
    '400 Invalid request: context length exceeded',
  ]) {
    expect(isTransientError(m)).toBe(false)
  }
})

test('retries keep the model first, then walk the fallbacks', async () => {
  const main = { provider: 'openrouter', model: 'qwen/qwen3-coder', thinking: 'high' }
  const fb1 = { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' }
  const fb2 = { provider: 'openai', model: 'gpt-5.4-mini', thinking: 'low' }
  expect(retryModel(1, main, [fb1, fb2])).toBe(main)
  expect(retryModel(2, main, [fb1, fb2])).toEqual({ ...fb1, thinking: 'high' })
  expect(retryModel(3, main, [fb1, fb2])).toEqual(fb2)
  expect(retryModel(4, main, [fb1, fb2])).toBe(main)
  expect(retryModel(2, undefined, [])).toBeUndefined()
  expect(retryBudget(2, [])).toBe(2)
  expect(retryBudget(2, [fb1, fb2])).toBe(3)
  expect(retryBudget(0, [fb1, fb2])).toBe(0)
})

test('argv keeps a session to resume: a named one first, then a fork', async () => {
  const plan = { agentType: 'pi:agent', readOnly: false }
  const first = buildArgv({ piPath: 'pi', plan, prompt: 'p', isolate: true, session: { dir: '/t/s', id: 'abc' } })
  expect(first).not.toContain('--no-session')
  expect(first[first.indexOf('--session-dir') + 1]).toBe('/t/s')
  expect(first[first.indexOf('--session-id') + 1]).toBe('abc')
  const retry = buildArgv({ piPath: 'pi', plan, prompt: 'p', isolate: true, session: { dir: '/t/s', fork: 'abc' } })
  expect(retry[retry.indexOf('--fork') + 1]).toBe('abc')
  expect(retry).not.toContain('--session-id')

  // The plugin's own pi extension rides along, whatever isolation leaves out.
  const bridged = buildArgv({ piPath: 'pi', plan, prompt: 'p', isolate: true, extensions: ['/plugin/pi/bridge.ts'] })
  expect(bridged).toContain('--no-extensions')
  expect(bridged[bridged.lastIndexOf('-e') + 1]).toBe('/plugin/pi/bridge.ts')
  expect(first).not.toContain('/plugin/pi/bridge.ts')
})

test('a run end is told apart: watchdog, Esc, spawn, provider, bad exit', async () => {
  const t = newTally()
  expect(classifyEnd({ watchdog: 'idle', aborted: true, tally: t })).toEqual({ kind: 'watchdog', watchdog: 'idle' })
  expect(classifyEnd({ aborted: true, tally: t })).toEqual({ kind: 'user' })
  expect(classifyEnd({ aborted: false, spawnError: 'ENOENT', tally: t })).toEqual({ kind: 'spawn', message: 'ENOENT' })
  expect(classifyEnd({ aborted: false, tally: { ...t, error: '429 rate limited' } })).toEqual({
    kind: 'provider',
    message: '429 rate limited',
  })
  expect(classifyEnd({ aborted: false, tally: t, exit: { code: 1, signal: null } })).toEqual({
    kind: 'exit',
    code: 1,
    signal: null,
  })
  expect(classifyEnd({ aborted: false, tally: t, exit: { code: 0, signal: null } })).toBeUndefined()
})

test('a failure message names the model, the time, the last step and stderr', async () => {
  const tally = newTally()
  applyEvent(tally, { type: 'tool_execution_start', toolCallId: 'a', toolName: 'grep', args: { pattern: 'TODO' } })
  expect(lastStep(tally)).toBe('grep TODO (still running)')
  const stderr = [
    'Warning: Extension package "x": noise',
    'l1',
    'l2',
    'l3',
    "Warning: No project session found with id 'abc'; creating a new session with that id.",
    'l4',
    'l5',
    'l6',
    '',
  ].join('\n')
  expect(stderrTail(stderr)).toEqual(['l2', 'l3', 'l4', 'l5', 'l6'])
  const limits = { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 }
  const base = { agentType: 'pi:explore', model: 'openrouter/deepseek/x', elapsedMs: 200_000, limits, tally, stderr }

  const idle = failureMessage({ ...base, cause: { kind: 'watchdog', watchdog: 'idle' } })
  expect(idle).toContain('watchdog')
  expect(idle).toContain('openrouter/deepseek/x')
  expect(idle).toContain('3m 20s')
  expect(idle).toContain('Last tool step: grep TODO (still running)')
  expect(idle).toContain('  l6')
  expect(idle).not.toContain('  l1')
  expect(idle).toContain('idleTimeoutSec')
  expect(idle).not.toContain('interrupted')

  const wall = failureMessage({ ...base, cause: { kind: 'watchdog', watchdog: 'wall' } })
  expect(wall).toContain('30m 0s wall-clock cap')
  expect(wall).toContain('maxRunMinutes')

  const esc = failureMessage({ ...base, cause: { kind: 'user' } })
  expect(esc).toContain('interrupted by the user (Esc)')
  expect(esc).not.toContain('watchdog')

  const provider = failureMessage({ ...base, cause: { kind: 'provider', message: '401 Unauthorized' } })
  expect(provider).toContain('provider/model error')
  expect(provider).toContain('401 Unauthorized')
  expect(provider).toContain('/pi doctor')

  const stall = failureMessage({
    ...base,
    cause: { kind: 'watchdog', watchdog: 'stall' },
    stallMs: 360_000,
    history: ['attempt 1 on a: stalled', 'attempt 2 on a: stalled'],
    resumeHint: 'pi --fork s3',
  })
  expect(stall).toContain('on attempt 3 of 3')
  expect(stall).toContain('sent nothing for 6m 0s')
  expect(stall).toContain('  attempt 2 on a: stalled')
  expect(stall).toContain('/pi fallback add')
  expect(stall).toContain('openRouterRouting')
  expect(stall).toContain('stallTimeoutSec')
  expect(stall).toContain('pi --fork s3')
})

test('a cut-off tool.list summary never proves run_in_background is missing', async () => {
  expect(resolveHostExposes(false, 'run_in_background')).toBe(false)
  expect(resolveHostExposes(true, undefined)).toBe(true)
  expect(resolveHostExposes(undefined, 'Launch a new agent to handle complex, multi-step tasks.')).toBeUndefined()
  expect(resolveHostExposes(undefined, '… run_in_background …')).toBe(true)
})

test('the live row is drawn while the run goes, whatever the row says of isRunning', async () => {
  expect(shouldDrawLiveRow({}, {})).toBe(true)
  expect(shouldDrawLiveRow({ endedAt: 5 }, {})).toBe(false)
  expect(shouldDrawLiveRow({}, { output: { status: 'completed' } })).toBe(false)
  expect(shouldDrawLiveRow({}, { isExpanded: true })).toBe(false)
  expect(shouldDrawLiveRow(undefined, {})).toBe(false)
})

// ------------------------------------------------ pi's own retries and compaction

test('pi retrying a request by itself is counted, shown, and its pause is not silence', async () => {
  const tally = newTally()
  const retry = { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 8000, errorMessage: '529 overloaded' }
  expect(quietMsOf(retry)).toBe(8000)
  expect(quietMsOf({ type: 'summarization_retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 2000 })).toBe(2000)
  expect(quietMsOf({ type: 'turn_start' })).toBe(0)
  expect(quietMsOf({ type: 'auto_retry_start', delayMs: 'soon' })).toBe(0)

  applyEvent(tally, retry)
  expect(tally.piRetries).toBe(1)
  expect(tally.activity).toBe('pi is retrying the request (1/3): 529 overloaded')
  applyEvent(tally, { type: 'auto_retry_end', success: true, attempt: 2 })
  expect(tally.activity).toBeUndefined()
  expect(tally.error).toBeUndefined()

  applyEvent(tally, { type: 'auto_retry_start', attempt: 3, maxAttempts: 3, delayMs: 8000, errorMessage: '529 overloaded' })
  applyEvent(tally, { type: 'auto_retry_end', success: false, attempt: 3, finalError: '529 overloaded' })
  expect(tally.error).toBe('529 overloaded')
  expect(isRetryable({ kind: 'provider', message: tally.error ?? '' })).toBe(true)
})

test('a compaction is one long silent request: it gets the idle limit, and its cost is counted', async () => {
  const limits = { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 }
  const tally = newTally()
  expect(silenceLimit(tally, 90_000, limits)).toBe(90_000)

  applyEvent(tally, { type: 'compaction_start', reason: 'threshold' })
  expect(tally.isCompacting).toBe(true)
  expect(tally.activity).toBe('pi is compacting its context')
  expect(silenceLimit(tally, 90_000, limits)).toBe(180_000)
  // A retry's doubled stall limit still wins once it is the longer one.
  expect(silenceLimit(tally, 360_000, limits)).toBe(360_000)
  expect(watchdogCheck({ now: 150_000, startedAt: 0, lastEventAt: 0, limits, stallMs: silenceLimit(tally, 90_000, limits) })).toBeUndefined()
  expect(watchdogCheck({ now: 180_000, startedAt: 0, lastEventAt: 0, limits, stallMs: silenceLimit(tally, 90_000, limits) })).toBe('stall')

  applyEvent(tally, { type: 'summarization_retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'terminated' })
  expect(tally.activity).toBe('pi is retrying the compaction (1/3)')
  applyEvent(tally, { type: 'summarization_retry_finished' })
  expect(tally.activity).toBe('pi is compacting its context')

  applyEvent(tally, {
    type: 'compaction_end',
    reason: 'threshold',
    result: { summary: 's', usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } } },
    aborted: false,
    willRetry: false,
  })
  expect(tally.isCompacting).toBe(false)
  expect(tally.activity).toBeUndefined()
  expect(tally.compactions).toBe(1)
  expect(tally.input).toBe(900)
  expect(tally.cost).toBe(0.02)

  // A compaction that failed leaves no result and counts for nothing.
  applyEvent(tally, { type: 'compaction_start', reason: 'overflow' })
  applyEvent(tally, { type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'boom' })
  expect(tally.compactions).toBe(1)

  // A killed attempt's compaction does not carry into the next one.
  applyEvent(tally, { type: 'compaction_start', reason: 'threshold' })
  beginAttempt(tally)
  expect(tally.isCompacting).toBe(false)
  expect(tally.activity).toBeUndefined()
})

// ------------------------------------------------ interrupted runs and follow-ups

test('an interrupted run keeps what the agent wrote, whole, and says how to continue it', async () => {
  const tally = newTally()
  applyEvent(tally, {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'First finding: the parser is in src/parse.ts.' }], usage: {}, stopReason: 'toolUse' },
  })
  applyEvent(tally, { type: 'message_start', message: { role: 'assistant', content: [] } })
  const long = `Second finding ${'x'.repeat(900)} END`
  applyEvent(tally, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: long } })
  expect(tally.draft).toBe(long)

  const limits = { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 }
  const esc = failureMessage({
    cause: { kind: 'user' },
    agentType: 'pi:agent',
    model: 'openai/gpt-5.5',
    elapsedMs: 42_000,
    limits,
    tally,
    stderr: '',
    continueHint: continueHintFor('pi-0123456789ab'),
  })
  expect(esc).toContain('interrupted by the user (Esc) after 42s')
  expect(esc).toContain('First finding: the parser is in src/parse.ts.')
  expect(esc).toContain(long)
  expect(esc).toContain('SendMessage with to: "pi-0123456789ab"')
  expect(esc).toContain('Its work so far is kept')

  // Other failures still carry one line of the answer so far.
  const idle = failureMessage({ cause: { kind: 'watchdog', watchdog: 'idle' }, agentType: 'pi:agent', model: 'm', elapsedMs: 1, limits, tally, stderr: '' })
  expect(idle).toContain('Partial answer so far: First finding')
  expect(idle).not.toContain(long)

  // A message that completes is the answer so far, and no longer a draft.
  applyEvent(tally, {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: long }], usage: {}, stopReason: 'toolUse' },
  })
  expect(tally.draft).toBe('')
  expect(tally.finalText).toBe(long)

  const notice = interruptedNotice('Find parsers', esc)
  expect(notice).toContain('The Agent call "Find parsers" had started before the user interrupted it')
  expect(notice).toContain(esc)
})

test('a record says whether its agent can be continued', async () => {
  const tally = newTally()
  const base = { agentId: 'pi-1', agentType: 'pi:agent', prompt: 'p', tally, durationMs: 1 }
  expect(agentRecord(base).canContinueAgent).toBe(false)
  expect(agentRecord({ ...base, canContinue: true }).canContinueAgent).toBe(true)
})

const thread = (agentId: string, over: Partial<PiThread> = {}): PiThread => ({
  agentId,
  agentType: 'pi:agent',
  description: 'd',
  plan: { agentType: 'pi:agent', readOnly: false },
  sessionDir: `/tmp/claude-pi/sessions/${agentId}`,
  outputFile: `/tmp/claude-pi/${agentId}.md`,
  status: 'idle',
  queue: [],
  runs: 1,
  updatedAt: 0,
  ...over,
})

test('a message finds its agent by id or by the name the Agent call gave it', async () => {
  expect(isPiAgentId('pi-ed049564-c67')).toBe(true)
  expect(isPiAgentId('pi-reviewer')).toBe(false)
  expect(isPiAgentId('main')).toBe(false)

  const threads = {
    'pi-aaaaaaaaaaaa': thread('pi-aaaaaaaaaaaa', { name: 'reviewer', updatedAt: 1 }),
    'pi-bbbbbbbbbbbb': thread('pi-bbbbbbbbbbbb', { name: 'reviewer', updatedAt: 2 }),
    'pi-cccccccccccc': thread('pi-cccccccccccc'),
  }
  expect(findThread(threads, 'pi-aaaaaaaaaaaa')?.agentId).toBe('pi-aaaaaaaaaaaa')
  expect(findThread(threads, 'reviewer')?.agentId).toBe('pi-bbbbbbbbbbbb')
  expect(findThread(threads, 'someone-else')).toBeUndefined()
})

test('only the newest finished agents keep their sessions; a running one always does', async () => {
  const threads = {
    old: thread('old', { updatedAt: 1 }),
    busy: thread('busy', { updatedAt: 0, status: 'running' }),
    mid: thread('mid', { updatedAt: 2, status: 'failed' }),
    fresh: thread('fresh', { updatedAt: 3, status: 'interrupted' }),
  }
  const { kept, dropped } = pruneThreads(threads, 2)
  expect(Object.keys(kept).sort()).toEqual(['busy', 'fresh', 'mid'])
  expect(dropped.map(t => t.agentId)).toEqual(['old'])
  expect(pruneThreads(threads).dropped).toEqual([])
})

test('messages that waited become one prompt; a run or a reply ends in a task notification', async () => {
  expect(joinQueued(['only'])).toBe('only')
  expect(joinQueued(['a', 'b'])).toBe('Message 1:\na\n\nMessage 2:\nb')

  const base = { agentId: 'pi-1', agentType: 'reviewer', description: 'Review', model: 'openai/gpt-5.5', meta: '3 tool uses', outputFile: '/tmp/o.md' }
  const done = taskNotification({ ...base, kind: 'run', report: 'All fine.', continueHint: continueHintFor('pi-1') })
  expect(done).toMatch(/^<task-notification>\nBackground pi subagent pi-1 \(reviewer: "Review"\) completed on openai\/gpt-5.5 \(3 tool uses\)\. Output file: \/tmp\/o\.md\n\nFinal report:\nAll fine\./)
  expect(done).toContain('SendMessage with to: "pi-1"')
  expect(done.endsWith('</task-notification>')).toBe(true)

  const reply = taskNotification({ ...base, kind: 'reply', report: 'Line 12.' })
  expect(reply).toContain('pi subagent pi-1 (reviewer: "Review") answered your message on openai/gpt-5.5')
  expect(reply).toContain('Reply:\nLine 12.')

  expect(taskNotification({ ...base, kind: 'run', error: 'boom' })).toContain('Background pi subagent pi-1 (reviewer: "Review") failed.')
  expect(taskNotification({ ...base, kind: 'reply', error: 'boom' })).toContain('failed while answering your message.')
  expect(taskNotification({ ...base, kind: 'run', error: 'stopped by the user', isStopped: true })).toContain(
    'Background pi subagent pi-1 (reviewer: "Review") was stopped.',
  )
})

// ------------------------------------------------ what a run changed

// The shapes pi 1.8 writes for its edit and write tools.
const editCall = (id: string, path: string, patch?: string) => [
  { type: 'tool_execution_start', toolCallId: id, toolName: 'edit', args: { path, edits: [{ oldText: 'a', newText: 'b' }] } },
  {
    type: 'tool_execution_end',
    toolCallId: id,
    toolName: 'edit',
    result: patch === undefined ? { content: [{ type: 'text', text: 'Could not edit file' }], details: {} } : { content: [], details: { patch } },
    isError: patch === undefined,
  },
]
const writeCall = (id: string, path: string, content: string) => [
  { type: 'tool_execution_start', toolCallId: id, toolName: 'write', args: { path, content } },
  { type: 'tool_execution_end', toolCallId: id, toolName: 'write', result: { content: [] }, isError: false },
]

test('the files a run changed are read off pi’s own edit and write calls, with their line counts', async () => {
  const tally = newTally()
  expect(changeSummary(tally)).toBeUndefined()
  const patch = '--- notes.txt\n+++ notes.txt\n@@ -1,2 +1,3 @@\n-hello world\n+goodbye world\n+and more\n changed\n'
  const events = [
    ...editCall('e1', 'notes.txt', patch),
    ...editCall('e2', 'notes.txt', '--- notes.txt\n+++ notes.txt\n@@ -3 +3 @@\n-changed\n+done\n'),
    ...writeCall('w1', 'docs/new.md', 'hi\nthere\n'),
    // An edit pi reports as failed changed nothing.
    ...editCall('e3', 'missing.txt'),
  ]
  for (const ev of events) applyEvent(tally, ev)
  expect(tally.files).toEqual({
    'notes.txt': { edits: 2, writes: 0, added: 3, removed: 2 },
    'docs/new.md': { edits: 0, writes: 1, added: 2, removed: 0 },
  })
  expect(lineTotals(tally)).toEqual({ added: 5, removed: 2 })
  expect(changeSummary(tally)).toBe(
    '[pi bridge: the 2 files pi changed, from its own edit and write calls: notes.txt (2 edits, +3 −2); docs/new.md (written, +2 −0).]',
  )

  // What a command changed is not in pi's events, and the line says so.
  applyEvent(tally, { type: 'tool_execution_start', toolCallId: 'b1', toolName: 'bash', args: { command: 'make fmt' } })
  expect(changeSummary(tally)).toContain('Commands it ran through bash may have changed other files: those are not listed.')

  const record = agentRecord({ agentId: 'pi-1', agentType: 'pi:agent', prompt: 'p', tally, durationMs: 1, worktree: { path: '/w', branch: 'b' } })
  expect(record.toolStats.linesAdded).toBe(5)
  expect(record.toolStats.linesRemoved).toBe(2)
  expect(record.worktreePath).toBe('/w')
  expect(record.worktreeBranch).toBe('b')

  // A call that was cut off (the attempt was killed) is not counted in the next attempt.
  applyEvent(tally, { type: 'tool_execution_start', toolCallId: 'w9', toolName: 'write', args: { path: 'half.txt', content: 'x' } })
  beginAttempt(tally)
  applyEvent(tally, { type: 'tool_execution_end', toolCallId: 'w9', toolName: 'write', result: {}, isError: false })
  expect(tally.files['half.txt']).toBeUndefined()
})

test('a worktree’s note says where it is and what it holds, or that it was removed', async () => {
  const kept = worktreeNote({
    path: '/repo/.claude/worktrees/pi-1',
    branch: 'worktree-pi-1',
    revision: 'a26da91f1298a5ed60ae2b14d9b283f0b8ceb8e0',
    changes: [
      { path: 'notes.txt', state: 'modified' },
      { path: 'added.txt', state: 'untracked' },
    ],
    unpublished: 1,
    isRemoved: false,
  })
  expect(kept).toContain('not in your checkout: /repo/.claude/worktrees/pi-1 (branch worktree-pi-1), started from commit a26da91')
  expect(kept).toContain('without any uncommitted changes of your checkout')
  expect(kept).toContain('It holds 2 changed files (M notes.txt, ?? added.txt) and 1 commit of its own.')
  expect(kept).toContain('merge worktree-pi-1')
  expect(kept).toContain('to drop it, `git worktree remove --force` that folder')
  // The folder is named once: it is long.
  expect(kept.split('/repo/.claude/worktrees/pi-1').length).toBe(2)

  expect(worktreeNote({ path: '/w', isRemoved: true })).toContain('left no changes there, so the worktree was removed')
  expect(worktreeNote({ path: '/w', isRemoved: false, unknown: 'git was refused' })).toContain(
    'What it holds could not be read (git was refused), so it is kept.',
  )

  // pi starts in the session's own folder, as the copy has it.
  expect(folderInCopy('/copy', '/repo', '/repo')).toBe('/copy')
  expect(folderInCopy('/copy', '/repo', '/repo/packages/api')).toBe('/copy/packages/api')
  expect(folderInCopy('/copy', undefined, '/elsewhere')).toBe('/copy')
})

// ------------------------------------------------ spend, the cost cap and stops

/** Dollars as whole millionths, so sums of floats compare exactly. */
const micro = (usd: number | undefined) => Math.round((usd ?? 0) * 1e6)

test('tokens and cost are counted by the model that spent them', async () => {
  const tally = newTally()
  const turn = (provider: string, model: string, cost: number) => ({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'x' }],
      provider,
      model,
      usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 0, cost: { total: cost } },
      stopReason: 'stop',
    },
  })
  applyEvent(tally, turn('openrouter', 'qwen/qwen3-coder', 0.01))
  applyEvent(tally, turn('openrouter', 'qwen/qwen3-coder', 0.02))
  // The run moved to a fallback model, which then compacted.
  applyEvent(tally, turn('openai', 'gpt-5.4-mini', 0.1))
  applyEvent(tally, { type: 'compaction_end', result: { usage: { input: 1000, output: 0, cost: { total: 0.05 } } } })
  expect(Object.keys(tally.byModel)).toEqual(['openrouter/qwen/qwen3-coder', 'openai/gpt-5.4-mini'])
  expect(tally.byModel['openrouter/qwen/qwen3-coder']?.tokens).toBe(230)
  expect(micro(tally.byModel['openrouter/qwen/qwen3-coder']?.cost)).toBe(30_000)
  expect(tally.byModel['openai/gpt-5.4-mini']?.tokens).toBe(1115)
  expect(micro(tally.byModel['openai/gpt-5.4-mini']?.cost)).toBe(150_000)
  expect(micro(tally.cost)).toBe(180_000)
})

test('the cost cap is an option, off by default; a capped or stopped run says so and what to do', async () => {
  expect(readOptions({}).costCapUsd).toBeUndefined()
  expect(readOptions({ maxRunCostUsd: 0 }).costCapUsd).toBeUndefined()
  expect(readOptions({ maxRunCostUsd: '0.5' }).costCapUsd).toBe(0.5)
  expect(isOverCostCap({ cost: 0.49 }, 0.5)).toBe(false)
  expect(isOverCostCap({ cost: 0.5 }, 0.5)).toBe(true)
  expect(isOverCostCap({ cost: 99 }, undefined)).toBe(false)

  const tally = newTally()
  tally.cost = 0.62
  tally.finalText = 'Halfway there.'
  // The cap and a stop from /pi runs are told apart from Esc, which also aborts.
  expect(classifyEnd({ aborted: true, costCapUsd: 0.5, tally })).toEqual({ kind: 'cost', capUsd: 0.5 })
  expect(classifyEnd({ aborted: true, stopped: true, tally })).toEqual({ kind: 'stopped' })
  expect(classifyEnd({ aborted: true, tally })).toEqual({ kind: 'user' })
  expect(isRetryable({ kind: 'cost', capUsd: 0.5 })).toBe(false)
  expect(isRetryable({ kind: 'stopped' })).toBe(false)

  const limits = { idleMs: 180_000, wallMs: 1_800_000, stallMs: 90_000 }
  const base = { agentType: 'pi:agent', model: 'openai/gpt-5.5', elapsedMs: 60_000, limits, tally, stderr: '' }
  const capped = failureMessage({ ...base, cause: { kind: 'cost', capUsd: 0.5 }, notes: ['[pi bridge: the file pi changed: a.ts]'] })
  expect(capped).toContain('stopped pi:agent on openai/gpt-5.5 at its cost cap: it had spent $0.62 of the $0.50 a run may cost, after 1m 0s')
  expect(capped).toContain('maxRunCostUsd')
  expect(capped).toContain('[pi bridge: the file pi changed: a.ts]')

  const stopped = failureMessage({ ...base, cause: { kind: 'stopped' }, continueHint: continueHintFor('pi-1') })
  expect(stopped).toContain('was stopped by the user (/pi runs stop) after 1m 0s')
  expect(stopped).toContain('What the agent had written so far:\nHalfway there.')
  expect(stopped).toContain('Its work so far is kept')
})

// ------------------------------------------------ Claude Code's rules inside pi

test('calls a deny rule blocked inside pi are counted by rule, and the report says so', async () => {
  const tally = newTally()
  expect(blockedSummary(tally)).toBeUndefined()
  const blocked = (id: string, rule: string) => ({
    type: 'tool_execution_end',
    toolCallId: id,
    toolName: 'bash',
    result: {
      content: [{ type: 'text', text: `Blocked by the Claude Code deny rule ${rule}: the user's permission settings forbid this call. Do not try to get the same result another way.` }],
    },
    isError: true,
  })
  applyEvent(tally, blocked('a', 'Bash(rm:*)'))
  applyEvent(tally, blocked('b', 'Bash(rm:*)'))
  applyEvent(tally, blocked('c', 'Read(./.env)'))
  // An ordinary failure is not a blocked call.
  applyEvent(tally, { type: 'tool_execution_end', toolCallId: 'd', toolName: 'bash', result: { content: [{ type: 'text', text: 'exit 1' }] }, isError: true })
  expect(tally.blocked).toEqual({ 'Bash(rm:*)': 2, 'Read(./.env)': 1 })
  expect(blockedSummary(tally)).toBe(
    "[pi bridge: 3 tool calls were blocked inside pi by the user's Claude Code deny rules: Bash(rm:*) (2 times), Read(./.env). This is the user's setting, not a fault: do not work around it.]",
  )

  const refused = failureMessage({
    cause: { kind: 'refused', message: 'The deny rules could not be read.' },
    agentType: 'pi:agent',
    model: 'm',
    elapsedMs: 0,
    limits: { idleMs: 1, wallMs: 1, stallMs: 1 },
    tally: newTally(),
    stderr: '',
  })
  expect(refused.split('\n')[0]).toBe('The pi subagent pi:agent on m was not started. The deny rules could not be read.')
  expect(isRetryable({ kind: 'refused', message: 'x' })).toBe(false)
})

test('the temp folder is the user’s own: made per user id, and checked before it is used', async () => {
  expect(tempBase(undefined)).toBe('/tmp')
  expect(tempBase('')).toBe('/tmp')
  expect(tempBase('/')).toBe('/tmp')
  expect(tempBase('/var/folders/ab/T/')).toBe('/var/folders/ab/T')

  const argv = tempDirArgv('/var/tmp')
  expect(argv.slice(0, 2)).toEqual(['sh', '-c'])
  // The temp directory is an argument of the script, never part of its text.
  expect(argv.at(-1)).toBe('/var/tmp')
  expect(argv[2]).not.toContain('/var/tmp')
  const script = argv[2] ?? ''
  expect(script).toContain('d="$1/claude-pi-$u"')
  expect(script).toContain('mkdir -p -m 700 "$d"')
  // A link, or a folder that is someone else's, is not used: a fresh private folder is.
  expect(script).toContain('[ ! -L "$d" ] && [ -d "$d" ] && [ -O "$d" ]')
  expect(script).toContain('mktemp -d "$1/claude-pi-XXXXXXXX"')
})

test('the folder a run uses is the one the check printed; a failed check refuses the run', async () => {
  const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' })
  expect(tempDirOf('/tmp', ok('/tmp/claude-pi-1002\n'))).toEqual({ dir: '/tmp/claude-pi-1002' })
  expect(tempDirOf('/tmp', ok('/tmp/claude-pi-Zk3Tq9Lw\n'))).toEqual({ dir: '/tmp/claude-pi-Zk3Tq9Lw' })
  expect(tempDirOf('/var/folders/ab/T', ok('noise\n/var/folders/ab/T/claude-pi-501\n'))).toEqual({
    dir: '/var/folders/ab/T/claude-pi-501',
  })

  // It ran and could not make a folder: said now, with the reason, not at the first write.
  const refused = tempDirOf('/tmp', { exitCode: 1, stdout: '', stderr: 'mktemp: failed to create directory: Permission denied\n' })
  expect(refused).toEqual({
    deny: 'pi could not get a folder of its own for its files under /tmp: mktemp: failed to create directory: Permission denied. Start Claude Code with TMPDIR set to a folder you can write to.',
  })
  expect(tempDirOf('/tmp', { exitCode: null, stdout: '', stderr: '' })).toEqual({
    deny: 'pi could not get a folder of its own for its files under /tmp: exit code null. Start Claude Code with TMPDIR set to a folder you can write to.',
  })

  // No shell to ask (run is undefined), or an answer that is no folder under the temp directory:
  // the folder is named after the user, with nothing in the name that could leave the temp directory.
  expect(tempDirOf('/tmp', undefined, 'tista')).toEqual({ dir: '/tmp/claude-pi-tista' })
  expect(tempDirOf('/tmp', undefined, 'CORP\\jane doe')).toEqual({ dir: '/tmp/claude-pi-CORP_jane_doe' })
  expect(tempDirOf('/tmp', undefined, '../../etc')).toEqual({ dir: '/tmp/claude-pi-.._.._etc' })
  expect(tempDirOf('/tmp', undefined)).toEqual({ dir: '/tmp/claude-pi' })
  expect(tempDirOf('/tmp', ok('/etc/claude-pi-1002\n'), 'tista')).toEqual({ dir: '/tmp/claude-pi-tista' })
  expect(tempDirOf('/tmp', ok('/tmp/claude-pi-1002/../../etc\n'), 'tista')).toEqual({ dir: '/tmp/claude-pi-tista' })
  expect(tempDirOf('/tmp', ok('1.8.0\n'))).toEqual({ dir: '/tmp/claude-pi' })
})

test('only a run’s own session folder is ever removed', async () => {
  expect(isSessionDir('/tmp/claude-pi-1002/sessions/pi-0123456789ab')).toBe(true)
  expect(isSessionDir('/tmp/claude-pi-Zk3Tq9Lw/sessions/pi-0123456789ab')).toBe(true)
  // Folders of agents started before the folder was per user.
  expect(isSessionDir('/tmp/claude-pi/sessions/pi-0123456789ab')).toBe(true)
  expect(isSessionDir('/tmp/claude-pi-1002/sessions')).toBe(false)
  expect(isSessionDir('/tmp/claude-pi-1002')).toBe(false)
  expect(isSessionDir('/tmp/claude-pi-1002/sessions/pi-0123456789ab/..')).toBe(false)
  expect(isSessionDir('/home/u/project')).toBe(false)
})
