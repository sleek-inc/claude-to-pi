import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { FIXTURE_LINES } from './fixture'

// Stands for the engine beneath the plugin: registrations succeed.
function engine(on: On, opts: { settings?: Record<string, unknown> | 'unreadable' } = {}) {
  // Claude Code's merged settings: the deny rules and MCP approvals a pi run is given.
  on('settings.read', () => {
    if (opts.settings === 'unreadable') throw new Error('settings are locked')
    return { value: opts.settings ?? {} } as never
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('agent.register', (_, e) => ({ value: { agent: `pi:${e.name}` } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('ui.status', () => ({ value: undefined }))
  return mock.clock(on, { now: 1_000 })
}

/** A file system in memory: `files` maps absolute paths to their text. */
function fakeFs(on: On, files: Record<string, string> = {}) {
  const childrenOf = (dir: string) => {
    const names = new Map<string, 'file' | 'dir'>()
    for (const path of Object.keys(files)) {
      if (!path.startsWith(`${dir}/`)) continue
      const [head, ...tail] = path.slice(dir.length + 1).split('/')
      if (head !== undefined) names.set(head, tail.length > 0 ? 'dir' : 'file')
    }
    return names
  }
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text } as never
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files[e.path] !== undefined || childrenOf(e.path).size > 0 }))
  on('fs.list', (_, e) => {
    const names = childrenOf(e.path)
    if (names.size === 0) throw new Error(`ENOENT: ${e.path}`)
    return {
      value: [...names].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })),
    } as never
  })
  return files
}

/** A fake pi that prints the fixture run; `argvs` collects each run's argv. */
function fakePi(on: On, lines: readonly string[] = FIXTURE_LINES) {
  const argvs: string[][] = []
  on('process.spawn', async function* (_, e) {
    argvs.push([...e.argv])
    yield { stream: 'stdout' as const, text: lines.join('\n') + '\n' }
    return { value: { code: 0, signal: null } }
  })
  return argvs
}

/** The folder the fake folder check answers: this user's own, under the temp directory. */
const OWN_TMP = '/tmp/claude-pi-501'

/** What `process.run` answers where the folder check passes and pi is 1.8.0. */
const ranOk = (argv: readonly string[]) =>
  ({
    value: { exitCode: 0, stdout: argv[0] === 'sh' ? `${OWN_TMP}\n` : argv.includes('--version') ? '1.8.0\n' : '', stderr: '' },
  }) as never

const argOf = (argv: readonly string[], flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined)

test('a pi:* Agent call runs pi and answers with a completed Agent record', async ($, on) => {
  engine(on)
  mock.store(on, { settings: { defaultModel: { provider: 'openai', model: 'gpt-4.1-mini' }, tiers: {}, profiles: [] } })
  const spawned: string[][] = []
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    // pi writes in arbitrary pieces: split a line across two chunks.
    const all = FIXTURE_LINES.join('\n') + '\n'
    yield { stream: 'stderr' as const, text: 'Warning: Extension package "builtin:mcp": noise\n' }
    yield { stream: 'stdout' as const, text: all.slice(0, 101) }
    yield { stream: 'stdout' as const, text: all.slice(101) }
    return { value: { code: 0, signal: null } }
  })
  on('tool.call', () => ({ result: 'claude ran it' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({
    tool: 'Agent',
    description: 'List src',
    prompt: 'list src',
    subagent_type: 'pi:explore',
  })

  expect(ran.deny).toBeUndefined()
  const record = ran.result as { status: string; content: { text: string }[]; agentType: string; totalToolUseCount: number }
  expect(record.status).toBe('completed')
  expect(record.agentType).toBe('pi:explore')
  expect(record.content[0]?.text).toBe('Found 2 files. DONE')
  expect(record.totalToolUseCount).toBe(1)

  const argv = spawned[0] ?? []
  expect(argv[0]).toBe('pi')
  expect(argv[argv.indexOf('--model') + 1]).toBe('openai/gpt-4.1-mini')
  expect(argv[argv.indexOf('--tools') + 1]).toBe('read,grep,find,ls')
})

test('a failing pi run is an error the model reads', async ($, on) => {
  engine(on)
  mock.store(on)
  on('process.spawn', async function* () {
    yield { stream: 'stderr' as const, text: 'Error: Model "nosuch/model" not found.\n' }
    return { value: { code: 1, signal: null } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  expect(ran.deny).toContain('Model "nosuch/model" not found')
})

test('other Agent calls go to Claude Code untouched', async ($, on) => {
  engine(on)
  mock.store(on)
  on('tool.call', () => ({ result: 'claude ran it' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'Explore' })
  expect(ran.result).toBe('claude ran it')
})

test('an unknown pi type is refused with the list of known ones', async ($, on) => {
  engine(on)
  mock.store(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:nope' })
  expect(ran.deny).toContain('pi:agent, pi:explore')
})

test('/pi model, tier and profile commands persist settings', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeFs(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const pi = (args: string) =>
    $.command.run({
      command: 'pi',
      args,
      origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 120 },
    })

  const set = await pi('model openai/gpt-5.5:high')
  expect(set.text).toBe('pi subagents now run on openai/gpt-5.5:high.')

  await pi('tier haiku openai/gpt-5.4-mini')
  const added = await pi('profile add qwen openrouter/qwen/qwen3-coder --read-only Fast code search')
  expect(added.text).toContain('Wrote .claude/agents/qwen.md: the subagent type qwen runs on pi (openrouter/qwen/qwen3-coder), read-only.')

  const status = await pi('status')
  expect(status.text).toContain('pi:agent, pi:explore → openai/gpt-5.5:high')
  expect(status.text).toContain('Agent model "haiku" → openai/gpt-5.4-mini')
  expect(status.text).toContain('qwen → openrouter/qwen/qwen3-coder (read-only) · .claude/agents/qwen.md')

  const listed = await pi('profile list')
  expect(listed.text).toBe('qwen → openrouter/qwen/qwen3-coder (read-only) · .claude/agents/qwen.md')
})

test('a background pi run launches at once, then reports back like a task', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/tmp/' })
  on('process.run', (_, e) => ranOk(e.argv))
  const files: Record<string, string> = {}
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  let release = () => {}
  const gate = new Promise<void>(r => (release = r))
  on('process.spawn', async function* () {
    await gate
    yield { stream: 'stdout' as const, text: FIXTURE_LINES.join('\n') + '\n' }
    return { value: { code: 0, signal: null } }
  })
  let notified = (_: string) => {}
  const notice = new Promise<string>(r => (notified = r))
  on('prompt.submit', (_, e) => {
    notified(e.text)
    return { value: { isQueued: true } } as never
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({
    tool: 'Agent',
    description: 'List src',
    prompt: 'list src',
    subagent_type: 'pi:agent',
    run_in_background: true,
  } as never)
  const launched = ran.result as { status: string; outputFile: string; agentId: string }
  expect(launched.status).toBe('async_launched')
  expect(launched.outputFile).toMatch(/^\/tmp\/claude-pi-501\/pi-.+\.md$/)

  release()
  const text = await notice
  expect(text).toContain(`Background pi subagent ${launched.agentId}`)
  expect(text).toContain('Found 2 files. DONE')
  expect(files[launched.outputFile]).toContain('## Final report')
})

test('a running pi call draws its live row; other rows are the engine’s', async ($, on) => {
  engine(on)
  mock.store(on)
  let release = () => {}
  const gate = new Promise<void>(r => (release = r))
  let started = () => {}
  const isStarted = new Promise<void>(r => (started = r))
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: FIXTURE_LINES.slice(0, 7).join('\n') + '\n' }
    started()
    await gate
    yield { stream: 'stdout' as const, text: FIXTURE_LINES.slice(7).join('\n') + '\n' }
    return { value: { code: 0, signal: null } }
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const call = $.tool.call({
    tool: 'Agent',
    description: 'List src',
    prompt: 'list src',
    subagent_type: 'pi:explore',
    tool_use_id: 'toolu_1',
  } as never)
  await isStarted

  // Mounted while pi is mid-run (the spawn is held at the gate).
  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({
      plugin: 'pi',
      surface,
      component: 'ToolUse',
      requestId: 'toolu_1',
      props: {
        tool_use_id: 'toolu_1',
        tool: 'Agent',
        input: { subagent_type: 'pi:explore', description: 'List src', prompt: 'list src' },
        isRunning: true,
        isErrored: false,
        isInterrupted: false,
      },
    })
    const drawn = JSON.stringify(await ui.drawn())
    expect(drawn).toContain('pi:explore')
    expect(drawn).toContain('openai/gpt-4.1-mini')
    expect(drawn).toContain('"ls"')
    expect(drawn).toContain('1 tool use')
    expect(drawn).not.toContain('m ')
    await ui.unmount()

    const other = await $.ui.mount({
      plugin: 'pi',
      surface,
      component: 'ToolUse',
      requestId: 'toolu_2',
      props: {
        tool_use_id: 'toolu_2',
        tool: 'Agent',
        input: { subagent_type: 'Explore', description: 'x', prompt: 'x' },
        isRunning: true,
        isErrored: false,
        isInterrupted: false,
      },
    })
    expect(JSON.stringify(await other.drawn())).toContain('engine')
    await other.unmount()
  }
  release()
  await call
})

test('the picker pane lists pi models and sets the default on a pick', async ($, on) => {
  engine(on)
  mock.store(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout: [
        'provider  model        context  max-out  thinking  images',
        'openai    gpt-5.5      272K     128K     yes       yes',
        'openai    gpt-5.4-mini 400K     128K     yes       yes',
      ].join('\n'),
      stderr: '',
    },
  }) as never)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({
    command: 'pi',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })

  const ui = await $.ui.mount({
    plugin: 'pi',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'pi-models',
    props: {
      title: 'pi models',
      isFocused: true,
      bodyColumns: 80,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 30 },
      view: {},
    },
  })
  expect(await ui.find({ type: 'Text', text: /2 models/ })).toBeDefined()
  await ui.press({ key: 'm:openai/gpt-5.4-mini' })
  await ui.unmount()

  const status = await $.command.run({
    command: 'pi',
    args: 'status',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  expect(status.text).toContain('pi:agent, pi:explore → openai/gpt-5.4-mini')
})

// ------------------------------------------------ never looking frozen

type Clock = ReturnType<typeof mock.clock>

const toolStart = (i: number) =>
  JSON.stringify({ type: 'tool_execution_start', toolCallId: `c${i}`, toolName: 'grep', args: { pattern: `p${i}` } })
const toolEnd = (i: number) =>
  JSON.stringify({ type: 'tool_execution_end', toolCallId: `c${i}`, toolName: 'grep', isError: false })
const finalAnswer = (text: string) =>
  JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      stopReason: 'stop',
    },
  })

/** A slow pi: one tool call every `everyMs` on the mocked clock for `forMs`, then an answer. */
function slowPi(on: On, clock: Clock, opts: { everyMs: number; forMs: number }) {
  const spawned: string[][] = []
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    const n = Math.floor(opts.forMs / opts.everyMs)
    for (let i = 1; i <= n; i++) {
      await clock.sleep(opts.everyMs)
      yield { stream: 'stdout' as const, text: `${toolStart(i)}\n${toolEnd(i)}\n` }
    }
    yield { stream: 'stdout' as const, text: `${finalAnswer('slow DONE')}\n` }
    return { value: { code: 0, signal: null } }
  })
  return spawned
}

/** A pi that prints one event, then hangs until the bridge kills it. */
function hungPi(on: On, opts: { stderr?: string } = {}) {
  const killed: boolean[] = []
  on('process.spawn', async function* (_, _e, next) {
    if (opts.stderr !== undefined) yield { stream: 'stderr' as const, text: opts.stderr }
    yield { stream: 'stdout' as const, text: `${toolStart(1)}\n` }
    try {
      await new Promise<void>(resolve => {
        if (next.signal.aborted) resolve()
        next.signal.addEventListener('abort', () => resolve())
      })
    } finally {
      killed.push(true)
    }
    return { value: { code: null, signal: 'SIGTERM' } }
  })
  return killed
}

/** A pi that prints one event, stays silent for `silentMs`, then answers. */
function silentPi(on: On, clock: Clock, silentMs: number) {
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: `${toolStart(1)}\n${toolEnd(1)}\n` }
    await clock.sleep(silentMs)
    yield { stream: 'stdout' as const, text: `${finalAnswer('thought hard DONE')}\n` }
    return { value: { code: 0, signal: null } }
  })
}

// The real terminal raises a plugin-answered Agent row with isRunning false
// while the call runs (seen in a real background-job session), so the rows
// here are mounted that way.
const rowProps = (id: string) => ({
  tool_use_id: id,
  tool: 'Agent',
  input: { subagent_type: 'pi:explore', description: `Review ${id}`, prompt: 'review the repo' },
  isRunning: false,
  isErrored: false,
  isInterrupted: false,
})

async function mountRow($: Engine, id: string) {
  return $.ui.mount({
    plugin: 'pi',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: id,
    props: rowProps(id),
  } as never)
}

// The host's Agent tool: its full description (tool.describe, which the
// test raises as the engine does) and the 300-character summary tool.list
// gives, which is cut before the run_in_background paragraph.
const AGENT_HEAD = 'Launch a new agent to handle complex, multi-step tasks. '.padEnd(300, '.')
function hostAgentHooks(on: On) {
  on('tool.list', () => ({ value: [{ name: 'Agent', mcp: false, description: AGENT_HEAD }] }))
  on('tool.describe', (_, e) => ({ description: e.description }))
}
async function hostAgent($: Engine, exposes: boolean) {
  await $.tool.describe({
    tool: 'Agent',
    description: exposes ? `${AGENT_HEAD}\nSet run_in_background: false only when …` : `${AGENT_HEAD}\nNo background.`,
    provider: { plugin: 'engine', tier: 'core' },
  } as never)
}

test(
  'a long foreground pi run with no run_in_background keeps its live row updating',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    hostAgentHooks(on)
    slowPi(on, clock, { everyMs: 5_000, forMs: 60_000 })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await hostAgent($, true)
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_a',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_a',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_a')
    const seen: string[] = []
    for (const step of [5_000, 25_000, 25_000]) {
      await clock.advance(step)
      seen.push(JSON.stringify(await ui.drawn()))
    }
    expect(seen[0]).toContain('pi:explore')
    expect(seen[0]).toContain('1 tool use')
    expect(seen[0]).toContain('5s')
    expect(seen[1]).toContain('6 tool uses')
    expect(seen[1]).toContain('30s')
    expect(seen[2]).toContain('11 tool uses')
    expect(seen[2]).toContain('55s')
    await ui.unmount()
    await clock.advance(10_000)
    const ran = await call
    expect(ran.deny).toBeUndefined()
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe('slow DONE')
  },
)

test(
  'several parallel foreground pi runs each draw and update their own live row',
  { timeoutMs: 60_000, options: { background: 'never' } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    hostAgentHooks(on)
    const spawned = slowPi(on, clock, { everyMs: 5_000, forMs: 60_000 })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await hostAgent($, false)
    const ids = ['toolu_p1', 'toolu_p2', 'toolu_p3', 'toolu_p4']
    const calls = ids.map(id =>
      $.tool.call({
        tool: 'Agent',
        description: `Review ${id}`,
        prompt: 'review the repo',
        subagent_type: 'pi:explore',
        tool_use_id: id,
      } as never),
    )
    await clock.settle()
    expect(spawned.length).toBe(4)
    const rows = await Promise.all(ids.map(id => mountRow($, id)))
    await clock.advance(10_000)
    for (const [i, ui] of rows.entries()) {
      const drawn = JSON.stringify(await ui.drawn())
      expect(drawn).toContain(`Review ${ids[i]}`)
      expect(drawn).toContain('2 tool uses')
      expect(drawn).toContain('10s')
    }
    await clock.advance(20_000)
    for (const ui of rows) {
      const drawn = JSON.stringify(await ui.drawn())
      expect(drawn).toContain('6 tool uses')
      expect(drawn).toContain('30s')
    }
    for (const ui of rows) await ui.unmount()
    await clock.advance(40_000)
    const ran = await Promise.all(calls)
    for (const r of ran) expect(r.deny).toBeUndefined()
  },
)

test(
  'a silent pi (a long model turn) still ticks the elapsed time on its live row',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    silentPi(on, clock, 60_000)

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_s',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_s',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_s')
    await clock.advance(12_000)
    expect(JSON.stringify(await ui.drawn())).toContain('12s')
    await clock.advance(20_000)
    expect(JSON.stringify(await ui.drawn())).toContain('32s')
    await ui.unmount()
    await clock.advance(30_000)
    const ran = await call
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe('thought hard DONE')
  },
)

test(
  'a hung pi is killed by the idle watchdog with an actionable error',
  { timeoutMs: 60_000, options: { idleTimeoutSec: 60 } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on, { settings: { defaultModel: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' }, tiers: {}, profiles: [] } })
    const killed = hungPi(on, { stderr: 'retrying request (1/3)\nretrying request (2/3)\n' })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Hang',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_h',
    } as never)
    await clock.settle()
    await clock.advance(61_000)
    const ran = await call
    expect(ran.deny).toBeDefined()
    expect(ran.deny).toContain('watchdog')
    expect(ran.deny).toContain('openrouter/deepseek/deepseek-v4.1-flash')
    expect(ran.deny).toContain('1m 0s')
    expect(ran.deny).toContain('Last tool step: grep p1 (still running)')
    expect(ran.deny).toContain('retrying request (2/3)')
    expect(ran.deny).not.toContain('The pi subagent was interrupted.')
    await clock.settle()
    expect(killed).toEqual([true])
  },
)

test(
  'a run that keeps going hits the wall-clock cap',
  { timeoutMs: 60_000, options: { maxRunMinutes: 1 } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    slowPi(on, clock, { everyMs: 10_000, forMs: 600_000 })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Forever',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_w',
    } as never)
    await clock.settle()
    await clock.advance(61_000)
    const ran = await call
    expect(ran.deny).toContain('1m 0s wall-clock cap')
    expect(ran.deny).toContain('maxRunMinutes')
    expect(ran.deny).toContain('pi:explore on pi default')
  },
)

test(
  'with no run_in_background in the host schema, auto runs pi in the background',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    hostAgentHooks(on)
    mock.env(on, { TMPDIR: '/tmp/' })
    on('process.run', (_, e) => ranOk(e.argv))
    const files: Record<string, string> = {}
    on('fs.write', (_, e) => {
      files[e.path] = e.text
      return { value: undefined }
    })
    on('ui.toast', () => ({ value: undefined }))
    const notices: string[] = []
    on('prompt.submit', (_, e) => {
      notices.push(e.text)
      return { text: e.text }
    })
    slowPi(on, clock, { everyMs: 5_000, forMs: 20_000 })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await hostAgent($, false)
    const ids = ['toolu_b1', 'toolu_b2', 'toolu_b3', 'toolu_b4']
    const launched = await Promise.all(
      ids.map(id =>
        $.tool.call({
          tool: 'Agent',
          description: `Review ${id}`,
          prompt: 'review the repo',
          subagent_type: 'pi:explore',
          tool_use_id: id,
        } as never),
      ),
    )
    for (const r of launched) {
      const rec = r.result as { status: string; outputFile: string }
      expect(rec.status).toBe('async_launched')
      expect(rec.outputFile).toMatch(/^\/tmp\/claude-pi-501\/pi-.+\.md$/)
    }
    await clock.advance(30_000)
    expect(notices.length).toBe(4)
    for (const n of notices) expect(n).toContain('slow DONE')
    for (const r of launched) {
      expect(files[(r.result as { outputFile: string }).outputFile]).toContain('## Final report')
    }
  },
)

test(
  'with run_in_background in the host schema, a call without it stays in the foreground',
  async ($, on) => {
    engine(on)
    mock.store(on)
    hostAgentHooks(on)
    on('process.spawn', async function* () {
      yield { stream: 'stdout' as const, text: FIXTURE_LINES.join('\n') + '\n' }
      return { value: { code: 0, signal: null } }
    })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await hostAgent($, true)
    const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:explore' })
    expect((ran.result as { status: string }).status).toBe('completed')
  },
)

// ------------------------------------------------ stalled providers

const sessionHeader = (id: string) => JSON.stringify({ type: 'session', version: 3, id, cwd: '/' })
const userMessage = JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } })

type Script =
  | { kind: 'stall'; tool?: boolean }
  | { kind: 'answer'; text: string }
  | { kind: 'error'; message: string }

/**
 * A pi whose attempts follow `script`, one entry per spawn: `stall` writes its
 * session and a tool step, then goes silent until killed; `answer` finishes;
 * `error` ends on a provider error. Each attempt's session id is `s<n>`.
 */
function scriptedPi(on: On, script: Script[]) {
  const spawned: string[][] = []
  const killed: number[] = []
  on('process.spawn', async function* (_, e, next) {
    const n = spawned.length
    spawned.push([...e.argv])
    const step = script[Math.min(n, script.length - 1)] ?? { kind: 'answer', text: 'DONE' }
    yield { stream: 'stdout' as const, text: `${sessionHeader(`s${n + 1}`)}\n${userMessage}\n` }
    if (step.kind === 'stall') {
      yield { stream: 'stdout' as const, text: `${toolStart(n + 1)}\n${step.tool === true ? '' : `${toolEnd(n + 1)}\n`}` }
      try {
        await new Promise<void>(resolve => {
          if (next.signal.aborted) resolve()
          next.signal.addEventListener('abort', () => resolve())
        })
      } finally {
        killed.push(n + 1)
      }
      return { value: { code: null, signal: 'SIGTERM' } }
    }
    if (step.kind === 'error') {
      yield {
        stream: 'stdout' as const,
        text: `${JSON.stringify({
          type: 'message_end',
          message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: step.message, usage: {} },
        })}\n`,
      }
      return { value: { code: 1, signal: null } }
    }
    yield { stream: 'stdout' as const, text: `${finalAnswer(step.text)}\n` }
    return { value: { code: 0, signal: null } }
  })
  return { spawned, killed }
}

const argAfter = (argv: readonly string[] | undefined, flag: string) =>
  argv === undefined || !argv.includes(flag) ? undefined : argv[argv.indexOf(flag) + 1]

test(
  'a stalled provider is dropped and the run resumes by forking its pi session',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on, { settings: { defaultModel: { provider: 'openrouter', model: 'qwen/qwen3-coder' }, tiers: {}, profiles: [] } })
    mock.env(on, { TMPDIR: '/tmp/' })
    const removed: string[][] = []
    on('process.run', (_, e) => {
      removed.push([...e.argv])
      return { value: { exitCode: 0, stdout: e.argv[0] === 'sh' ? `${OWN_TMP}\n` : '', stderr: '' } } as never
    })
    const pi = scriptedPi(on, [{ kind: 'stall' }, { kind: 'answer', text: 'resumed DONE' }])

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_r',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_r',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_r')
    await clock.advance(60_000)
    expect(pi.spawned.length).toBe(1)
    await clock.advance(31_000)
    await clock.settle()
    expect(pi.killed).toEqual([1])
    expect(pi.spawned.length).toBe(2)
    const ran = await call
    expect(ran.deny).toBeUndefined()

    const [first, second] = pi.spawned
    const dir = argAfter(first, '--session-dir')
    expect(dir).toMatch(/^\/tmp\/claude-pi-501\/sessions\/pi-[\w-]+$/)
    expect(first).not.toContain('--no-session')
    expect(argAfter(first, '--session-id')).toBeDefined()
    expect(first?.at(-1)).toBe('review the repo')
    expect(argAfter(second, '--session-dir')).toBe(dir)
    expect(argAfter(second, '--fork')).toBe('s1')
    expect(argAfter(second, '--model')).toBe('openrouter/qwen/qwen3-coder')
    expect(second?.at(-1)).toContain('Continue the task from where it stopped')

    const text = (ran.result as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toContain('resumed DONE')
    expect(text).toContain('attempt 1 on openrouter/qwen/qwen3-coder: stalled (no events for 1m 30s')
    // The run's sessions stay: the agent can be sent a follow-up.
    expect(removed.filter(argv => argv[0] === 'rm')).toEqual([])
    expect((ran.result as { canContinueAgent: boolean }).canContinueAgent).toBe(true)
    await ui.unmount()
  },
)

test(
  'the live row says the provider stalled while the retry runs',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const pi = scriptedPi(on, [{ kind: 'stall' }, { kind: 'stall' }, { kind: 'answer', text: 'x' }])

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_n',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_n',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_n')
    await clock.advance(92_000)
    expect(JSON.stringify(await ui.drawn())).toContain('provider stalled · retry 1/2')
    // The second attempt gets twice the stall limit.
    await clock.advance(170_000)
    expect(pi.spawned.length).toBe(2)
    await clock.advance(12_000)
    await clock.settle()
    expect(pi.spawned.length).toBe(3)
    expect(argAfter(pi.spawned[2], '--fork')).toBe('s2')
    await ui.unmount()
    expect((await call).deny).toBeUndefined()
  },
)

test(
  'later retries move to the fallback models',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on, {
      settings: {
        defaultModel: { provider: 'openrouter', model: 'qwen/qwen3-coder', thinking: 'high' },
        tiers: {},
        profiles: [],
        fallbacks: [{ provider: 'openai', model: 'gpt-5.4-mini' }],
      },
    })
    const pi = scriptedPi(on, [{ kind: 'stall' }, { kind: 'stall' }, { kind: 'answer', text: 'fallback DONE' }])

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    await clock.settle()
    await clock.advance(91_000 + 181_000 + 5_000)
    const ran = await call
    expect(ran.deny).toBeUndefined()
    expect(pi.spawned.map(a => argAfter(a, '--model'))).toEqual([
      'openrouter/qwen/qwen3-coder',
      'openrouter/qwen/qwen3-coder',
      'openai/gpt-5.4-mini',
    ])
    expect(argAfter(pi.spawned[2], '--thinking')).toBe('high')
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toContain('finished on openrouter/deepseek/deepseek-v4.1-flash')
  },
)

test(
  'a provider that keeps stalling fails after the retries, with the history and how to resume',
  { timeoutMs: 60_000, options: { stallRetries: 1, stallTimeoutSec: 30 } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on, { settings: { defaultModel: { provider: 'openrouter', model: 'qwen/qwen3-coder' }, tiers: {}, profiles: [] } })
    mock.env(on, { TMPDIR: '/tmp/' })
    const removed: string[][] = []
    on('process.run', (_, e) => {
      removed.push([...e.argv])
      return { value: { exitCode: 0, stdout: e.argv[0] === 'sh' ? `${OWN_TMP}\n` : '', stderr: '' } } as never
    })
    const pi = scriptedPi(on, [{ kind: 'stall' }])

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    await clock.settle()
    await clock.advance(31_000 + 61_000)
    const ran = await call
    await clock.settle()
    expect(pi.spawned.length).toBe(2)
    expect(pi.killed).toEqual([1, 2])
    expect(ran.deny).toContain('on attempt 2 of 2')
    expect(ran.deny).toContain('the model sent nothing for 1m 0s')
    expect(ran.deny).toContain('attempt 1 on openrouter/qwen/qwen3-coder: stalled')
    expect(ran.deny).toContain('--fork s2')
    expect(ran.deny).toContain('/pi fallback add')
    expect(ran.deny).toMatch(/SendMessage with to: "pi-[\w-]+" continues it/)
    // The failed run's sessions are kept for the person to resume.
    expect(removed.filter(argv => argv[0] === 'rm')).toEqual([])
  },
)

test(
  'stallRetries 0 fails on the first stall',
  { timeoutMs: 60_000, options: { stallRetries: 0 } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const pi = scriptedPi(on, [{ kind: 'stall' }])
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    await clock.settle()
    await clock.advance(91_000)
    const ran = await call
    expect(pi.spawned.length).toBe(1)
    expect(ran.deny).toContain('stall limit')
    expect(ran.deny).not.toContain('attempt 1 of')
  },
)

test(
  'a transient provider error is retried; a permanent one is not',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const pi = scriptedPi(on, [
      { kind: 'error', message: '502 Provider returned error' },
      { kind: 'answer', text: 'after 502 DONE' },
      { kind: 'error', message: '401 Unauthorized' },
    ])
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ok = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    expect(ok.deny).toBeUndefined()
    expect(pi.spawned.length).toBe(2)
    expect(argAfter(pi.spawned[1], '--fork')).toBe('s1')
    const text = (ok.result as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toContain('after 502 DONE')
    expect(text).toContain('provider error: 502 Provider returned error')

    const bad = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    expect(pi.spawned.length).toBe(3)
    expect(bad.deny).toContain('401 Unauthorized')
    expect(bad.deny).toContain('/pi doctor')
    await clock.settle()
  },
)

test(
  'a long silent tool is not a stall: only the idle limit applies to it',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const spawned: string[][] = []
    on('process.spawn', async function* (_, e) {
      spawned.push([...e.argv])
      yield { stream: 'stdout' as const, text: `${sessionHeader('s1')}\n${userMessage}\n${toolStart(1)}\n` }
      await clock.sleep(150_000)
      yield { stream: 'stdout' as const, text: `${toolEnd(1)}\n${finalAnswer('built DONE')}\n` }
      return { value: { code: 0, signal: null } }
    })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    await clock.settle()
    await clock.advance(151_000)
    const ran = await call
    expect(spawned.length).toBe(1)
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe('built DONE')
  },
)

test(
  'a background run that recovers from a stall says so in its notification',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    mock.env(on, { TMPDIR: '/tmp/' })
    const files: Record<string, string> = {}
    on('fs.write', (_, e) => {
      files[e.path] = e.text
      return { value: undefined }
    })
    on('ui.toast', () => ({ value: undefined }))
    const notices: string[] = []
    on('prompt.submit', (_, e) => {
      notices.push(e.text)
      return { text: e.text }
    })
    scriptedPi(on, [{ kind: 'stall' }, { kind: 'answer', text: 'bg DONE' }])

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ran = await $.tool.call({
      tool: 'Agent',
      description: 'x',
      prompt: 'x',
      subagent_type: 'pi:agent',
      run_in_background: true,
    } as never)
    const out = (ran.result as { outputFile: string }).outputFile
    await clock.settle()
    await clock.advance(95_000)
    await clock.settle()
    expect(notices.length).toBe(1)
    expect(notices[0]).toContain('bg DONE')
    expect(notices[0]).toContain('stalled')
    expect(files[out]).toContain('## Retries')
  },
)

// ------------------------------------------------ pi's own pauses

const compaction = (phase: 'start' | 'end') =>
  JSON.stringify(
    phase === 'start'
      ? { type: 'compaction_start', reason: 'threshold' }
      : { type: 'compaction_end', reason: 'threshold', result: { summary: 's', usage: {} }, aborted: false, willRetry: false },
  )

/** A pi that starts compacting, stays silent for `silentMs`, then answers. */
function compactingPi(on: On, clock: Clock, silentMs: number) {
  const spawned: string[][] = []
  on('process.spawn', async function* (_, e, next) {
    const n = spawned.length
    spawned.push([...e.argv])
    yield { stream: 'stdout' as const, text: `${sessionHeader(`s${n + 1}`)}\n${userMessage}\n` }
    if (n > 0) {
      yield { stream: 'stdout' as const, text: `${finalAnswer('after a fresh start DONE')}\n` }
      return { value: { code: 0, signal: null } }
    }
    yield { stream: 'stdout' as const, text: `${compaction('start')}\n` }
    await Promise.race([
      clock.sleep(silentMs),
      new Promise<void>(resolve => next.signal.addEventListener('abort', () => resolve())),
    ])
    if (next.signal.aborted) return { value: { code: null, signal: 'SIGTERM' } }
    yield { stream: 'stdout' as const, text: `${compaction('end')}\n${finalAnswer('compacted DONE')}\n` }
    return { value: { code: 0, signal: null } }
  })
  return spawned
}

test(
  'a compaction that outlasts the stall limit is waited out, and the live row says what pi is doing',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const spawned = compactingPi(on, clock, 150_000)

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_c',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_c',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_c')
    // Past the 90 s stall limit: a model turn this silent would have been dropped.
    await clock.advance(120_000)
    expect(JSON.stringify(await ui.drawn())).toContain('pi is compacting its context')
    await ui.unmount()
    await clock.advance(31_000)
    const ran = await call
    expect(spawned.length).toBe(1)
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe('compacted DONE')
  },
)

test(
  'a compaction silent past the idle limit is a stall like any other: the run resumes in a fresh session',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const spawned = compactingPi(on, clock, 600_000)

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    await clock.settle()
    await clock.advance(181_000)
    await clock.settle()
    const ran = await call
    expect(spawned.length).toBe(2)
    expect(argAfter(spawned[1], '--fork')).toBe('s1')
    const text = (ran.result as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toContain('after a fresh start DONE')
    expect(text).toContain('stalled (no events for 3m 0s')
  },
)

test(
  'the pause pi announces before a retry of its own is not a stall',
  { timeoutMs: 60_000 },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    const spawned: string[][] = []
    on('process.spawn', async function* (_, e) {
      spawned.push([...e.argv])
      const retry = { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 60_000, errorMessage: '529 overloaded' }
      yield { stream: 'stdout' as const, text: `${sessionHeader('s1')}\n${userMessage}\n${JSON.stringify(retry)}\n` }
      // A minute's announced pause, then a minute of waiting on the model: 120 s of silence in all.
      await clock.sleep(120_000)
      yield {
        stream: 'stdout' as const,
        text: `${JSON.stringify({ type: 'auto_retry_end', success: true, attempt: 2 })}\n${finalAnswer('after the retry DONE')}\n`,
      }
      return { value: { code: 0, signal: null } }
    })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const call = $.tool.call({
      tool: 'Agent',
      description: 'Review toolu_q',
      prompt: 'review the repo',
      subagent_type: 'pi:explore',
      tool_use_id: 'toolu_q',
    } as never)
    await clock.settle()
    const ui = await mountRow($, 'toolu_q')
    await clock.advance(30_000)
    expect(JSON.stringify(await ui.drawn())).toContain('pi is retrying the request (1/3): 529 overloaded')
    await ui.unmount()
    await clock.advance(91_000)
    const ran = await call
    expect(spawned.length).toBe(1)
    expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe('after the retry DONE')
  },
)

// ------------------------------------------------ follow-ups and interrupted runs

/** What a test needs to see of a run that reports back: files, toasts, notifications, removed folders. */
function backgroundHooks(on: On) {
  mock.env(on, { TMPDIR: '/tmp/' })
  const files: Record<string, string> = {}
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  const removed: string[][] = []
  on('process.run', (_, e) => {
    if (e.argv[0] === 'rm') removed.push([...e.argv])
    return ranOk(e.argv)
  })
  const notices: string[] = []
  /** What the person typed, with the context a hook attached for the model. */
  const typed: { text: string; context?: readonly string[] }[] = []
  const waiting: { n: number; done: () => void }[] = []
  on('prompt.submit', (_, e) => {
    if (e.text.startsWith('<task-notification>')) notices.push(e.text)
    else typed.push({ text: e.text, ...(e.context !== undefined ? { context: e.context } : {}) })
    for (const w of waiting) if (notices.length >= w.n) w.done()
    return { text: e.text }
  })
  /** Resolves once `n` notifications have been submitted. */
  const noticed = (n: number) =>
    new Promise<void>(done => {
      if (notices.length >= n) done()
      else waiting.push({ n, done })
    })
  return { files, removed, notices, typed, noticed }
}

test('a finished pi agent is continued by a SendMessage to its id, in the same pi session', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'List src', prompt: 'list src', subagent_type: 'pi:explore' })
  const record = ran.result as { agentId: string; canContinueAgent: boolean }
  expect(record.canContinueAgent).toBe(true)
  expect(record.agentId).toMatch(/^pi-[0-9a-f-]{12}$/)
  // The finished run's session stays for the follow-up.
  expect(bg.removed).toEqual([])

  const sent = await $.session.send({ to: record.agentId, text: 'Which of the two is larger?', origin: { kind: 'model' } })
  expect(sent).toEqual({ isDelivered: true })
  await bg.noticed(1)

  expect(argvs.length).toBe(2)
  const [first, second] = argvs
  expect(argOf(second ?? [], '--session-dir')).toBe(argOf(first ?? [], '--session-dir'))
  // The fixture's session id: pi opens that session and carries on in it.
  expect(argOf(second ?? [], '--session-id')).toBe('x')
  expect(second).not.toContain('--fork')
  expect(second?.at(-1)).toBe('Which of the two is larger?')
  // The follow-up runs under the plan of the first run.
  expect(argOf(second ?? [], '--tools')).toBe('read,grep,find,ls')

  expect(bg.notices[0]).toContain(`pi subagent ${record.agentId} (pi:explore: "List src") answered your message on openai/gpt-4.1-mini`)
  expect(bg.notices[0]).toContain('Reply:\nFound 2 files. DONE')
  expect(bg.notices[0]).toContain(`SendMessage with to: "${record.agentId}"`)
  expect(bg.files[`${OWN_TMP}/${record.agentId}.md`]).toContain('## Reply')

  // And again: the agent stays reachable after a follow-up.
  await $.session.send({ to: record.agentId, text: 'And the smaller?', origin: { kind: 'model' } })
  await bg.noticed(2)
  expect(argvs.length).toBe(3)
  expect(argvs[2]?.at(-1)).toBe('And the smaller?')
})

test('a message to a running pi agent waits, and is delivered when its run ends', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  const spawned: string[][] = []
  let release = () => {}
  const gate = new Promise<void>(r => (release = r))
  let started = () => {}
  const isStarted = new Promise<void>(r => (started = r))
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    started()
    if (spawned.length === 1) await gate
    yield { stream: 'stdout' as const, text: FIXTURE_LINES.join('\n') + '\n' }
    return { value: { code: 0, signal: null } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({
    tool: 'Agent',
    description: 'List src',
    prompt: 'list src',
    subagent_type: 'pi:agent',
    name: 'lister',
    run_in_background: true,
  } as never)
  const launched = ran.result as { agentId: string; canContinueAgent: boolean }
  expect(launched.canContinueAgent).toBe(true)
  await isStarted

  // By id and by the name the Agent call gave it: both wait on the run.
  expect(await $.session.send({ to: launched.agentId, text: 'Also count the lines.', origin: { kind: 'model' } })).toEqual({ isDelivered: true })
  expect(await $.session.send({ to: 'lister', text: 'And skip tests.', origin: { kind: 'model' } })).toEqual({ isDelivered: true })
  expect(spawned.length).toBe(1)

  release()
  await bg.noticed(2)
  expect(spawned.length).toBe(2)
  expect(argOf(spawned[1] ?? [], '--session-id')).toBe('x')
  expect(spawned[1]?.at(-1)).toBe('Message 1:\nAlso count the lines.\n\nMessage 2:\nAnd skip tests.')
  expect(bg.notices[0]).toContain(`Background pi subagent ${launched.agentId}`)
  expect(bg.notices[1]).toContain('answered your message')
})

test('a message to a pi agent that is gone is refused; other recipients are the engine’s', async ($, on) => {
  engine(on)
  mock.store(on)
  const delivered: string[] = []
  on('session.send', (_, e) => {
    delivered.push(e.to)
    return { isDelivered: true as const }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const gone = await $.session.send({ to: 'pi-0123456789ab', text: 'hello?', origin: { kind: 'model' } })
  expect(gone.isDelivered).toBe(false)
  expect(gone.reason).toContain('No pi agent pi-0123456789ab can be continued')
  expect(delivered).toEqual([])

  const other = await $.session.send({ to: 'researcher', text: 'hello', origin: { kind: 'model' } })
  expect(other).toEqual({ isDelivered: true })
  expect(delivered).toEqual(['researcher'])
})

test('the session’s end removes the pi sessions of agents that finished', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  fakePi(on)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'List src', prompt: 'list src', subagent_type: 'pi:explore' })
  const { agentId } = ran.result as { agentId: string }
  expect(bg.removed).toEqual([])

  await $.session.end({ reason: 'other', sessionId: 's', resume: {} } as never)
  expect(bg.removed).toEqual([['rm', '-rf', '--', `${OWN_TMP}/sessions/${agentId}`]])
})

/** The plugin's state, kept in memory where a test can put a value. */
function fakeState(on: On) {
  const mem = new Map<string, { value: unknown; version: number }>()
  on('state.get', (_, e) => ({ value: mem.get(`${e.plugin}/${e.key}`) ?? { value: undefined, version: 0 } }) as never)
  on('state.set', (_, e) => {
    const key = `${e.plugin}/${e.key}`
    const version = (mem.get(key)?.version ?? 0) + 1
    mem.set(key, { value: e.value, version })
    return { value: { isSet: true, version } } as never
  })
  return mem
}

test('what an interrupted run had done reaches the model with the next prompt, and the run can be continued', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  const argvs = fakePi(on)
  const state = fakeState(on)
  // The test kit cannot press Esc, so the agent is put as an interrupted run leaves it.
  const agentId = 'pi-0123456789ab'
  state.set('pi/threads', {
    version: 1,
    value: {
      shape: 'threads-2',
      value: {
        [agentId]: {
          agentId,
          agentType: 'pi:agent',
          description: 'Migrate the config',
          plan: { agentType: 'pi:agent', readOnly: false, mcp: true },
          sessionDir: `/tmp/claude-pi/sessions/${agentId}`,
          sessionId: 'sess-esc',
          outputFile: `/tmp/claude-pi/${agentId}.md`,
          status: 'interrupted',
          untold: 'The Agent call "Migrate the config" had started before the user interrupted it.',
          queue: [],
          runs: 1,
          updatedAt: 1,
        },
      },
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'what happened?', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })
  const { typed } = bg
  expect(typed[0]?.context).toEqual(['The Agent call "Migrate the config" had started before the user interrupted it.'])
  // Told once.
  expect(typed[1]?.context).toBeUndefined()

  const sent = await $.session.send({ to: agentId, text: 'Carry on.', origin: { kind: 'model' } })
  expect(sent).toEqual({ isDelivered: true })
  await bg.noticed(1)
  expect(argOf(argvs[0] ?? [], '--session-id')).toBe('sess-esc')
  expect(argOf(argvs[0] ?? [], '--session-dir')).toBe(`/tmp/claude-pi/sessions/${agentId}`)
  expect(argvs[0]?.at(-1)).toBe('Carry on.')
})

// ------------------------------------------------------------------ doctor

/** A pi for the doctor: its version, its model list, and which providers are signed in. */
function doctorPi(on: On, opts: { version?: string; ready: string[] }) {
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('--version')) {
      if (opts.version === undefined) return { value: { exitCode: 127, stdout: '', stderr: 'sh: pi: command not found\n' } } as never
      return { value: { exitCode: 0, stdout: `${opts.version}\n`, stderr: '' } } as never
    }
    if (argv.includes('--list-models')) {
      return {
        value: {
          exitCode: 0,
          stdout: [
            'provider    model             context  max-out  thinking  images',
            'openrouter  qwen/qwen3-coder  256K     64K      yes       no',
          ].join('\n'),
          stderr: '',
        },
      } as never
    }
    if (argv[1] === 'auth') {
      const provider = argv[argv.indexOf('--provider') + 1] ?? ''
      const isReady = opts.ready.includes(provider)
      return {
        value: {
          exitCode: isReady ? 0 : 1,
          stdout: JSON.stringify(isReady ? { status: 'ready', provider } : { status: 'not_ready', provider, reason: 'credentials_not_configured' }),
          stderr: '',
        },
      } as never
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
}

test('/pi doctor checks pi, its version, and the sign-in and id of every model set', async ($, on) => {
  engine(on)
  mock.store(on, {
    settings: {
      defaultModel: { provider: 'openai', model: 'gpt-5.5' },
      tiers: { haiku: { provider: 'openrouter', model: 'qwen/qwen3-coder' } },
      profiles: [],
      fallbacks: [{ provider: 'openrouter', model: 'nosuch/model' }],
    },
  })
  fakeFs(on, {
    '/proj/.claude/agents/reviewer.md': ['---', 'name: reviewer', 'description: Reviews diffs.', 'model: pi:openai/gpt-5.5', '---', 'Review.'].join('\n'),
  })
  on('ui.toast', () => ({ value: undefined }))
  on('tool.list', () => ({ value: [{ name: 'Agent', mcp: false, description: '' }, { name: 'SendMessage', mcp: false, description: '' }] }))
  doctorPi(on, { version: '1.8.0', ready: ['openrouter'] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({
    command: 'pi',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 120 },
  })
  const text = ran.text ?? ''
  expect(text).toContain('  ✓ pi 1.8.0')
  expect(text).toContain('  ✗ openai/gpt-5.5 (default, agent reviewer): provider openai is not signed in (credentials_not_configured)')
  expect(text).toContain('      → pi auth login openai')
  expect(text).toContain('  ✓ openrouter/qwen/qwen3-coder (tier haiku)')
  expect(text).toContain('  ✗ openrouter/nosuch/model (fallback): openrouter is signed in, but pi does not list this model')
  expect(text).toContain('  ✓ SendMessage is here')
  expect(text).toContain('2 problems to look at.')
})

test('a pi that does not run is said as the session starts, and by /pi doctor', async ($, on) => {
  engine(on)
  mock.store(on)
  let toasted = (_: string) => {}
  const toast = new Promise<string>(r => (toasted = r))
  on('ui.toast', (_, e) => {
    toasted(e.text)
    return { value: undefined }
  })
  on('tool.list', () => ({ value: [] }))
  doctorPi(on, { ready: [] })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await toast).toBe('pi plugin: pi did not run: sh: pi: command not found. Run /pi doctor.')

  const ran = await $.command.run({
    command: 'pi',
    args: 'doctor',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 120 },
  })
  expect(ran.text).toContain('  ✗ pi did not run: sh: pi: command not found')
  expect(ran.text).toContain('Install pi and put it on PATH')
  expect(ran.text).not.toContain('Models')
})

// ------------------------------------------------ Claude Code's rules and servers inside pi

/** The config a run handed the plugin's pi extension, and whether the extension was loaded. */
function bridgeOf(run: { argv: string[]; env: Record<string, string> } | undefined) {
  const raw = run?.env.PI_CLAUDE_BRIDGE
  const extension = (run?.argv ?? []).filter((a, i, all) => all[i - 1] === '-e' && a.endsWith('/pi/bridge.ts'))
  return {
    config: raw === undefined ? undefined : (JSON.parse(raw) as { deny?: string[]; mcpServers?: Record<string, unknown>; root?: string }),
    isLoaded: extension.length === 1,
  }
}

const blockedCall = (id: string, rule: string) =>
  [
    JSON.stringify({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command: 'rm -rf build' } }),
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: id,
      toolName: 'bash',
      result: { content: [{ type: 'text', text: `Blocked by the Claude Code deny rule ${rule}: the user's permission settings forbid this call. Do not try to get the same result another way.` }] },
      isError: true,
    }),
  ].join('\n')

test('Claude Code’s deny rules go into every pi run through the plugin’s extension, and blocked calls are reported', async ($, on) => {
  engine(on, { settings: { permissions: { deny: ['Bash(rm:*)', 'Read(./.env)'], allow: ['Bash(ls:*)'] } } })
  mock.store(on)
  const hooks = backgroundHooks(on)
  const runs = fakePiAt(on, [sessionHeader('s1'), userMessage, blockedCall('b1', 'Bash(rm:*)'), finalAnswer('Could not clean the build folder.')])

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // A read-only agent has no MCP, and still gets the rules.
  const ran = await $.tool.call({ tool: 'Agent', description: 'Clean', prompt: 'clean up', subagent_type: 'pi:explore' })
  const bridge = bridgeOf(runs[0])
  expect(bridge.isLoaded).toBe(true)
  // The rules as written, and the project they are read against; allow rules are not pi's business.
  expect(bridge.config).toEqual({ deny: ['Bash(rm:*)', 'Read(./.env)'], root: '/proj' })
  // The extension loads although isolation turns pi's other extensions off.
  expect(runs[0]?.argv).toContain('--no-extensions')
  expect((ran.result as { content: { text: string }[] }).content[0]?.text).toBe(
    "Could not clean the build folder.\n\n[pi bridge: 1 tool call was blocked inside pi by the user's Claude Code deny rules: Bash(rm:*). This is the user's setting, not a fault: do not work around it.]",
  )

  // A follow-up runs under the same rules.
  const { agentId } = ran.result as { agentId: string }
  const sent = await $.session.send({ to: agentId, text: 'Try again.', origin: { kind: 'model' } })
  expect(sent.isDelivered).toBe(true)
  await hooks.noticed(1)
  expect(bridgeOf(runs[1]).config?.deny).toEqual(['Bash(rm:*)', 'Read(./.env)'])
})

test('with no rule and no server to bring, a pi run is started as before', async ($, on) => {
  engine(on)
  mock.store(on)
  backgroundHooks(on)
  const runs = fakePiAt(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  expect(bridgeOf(runs[0])).toEqual({ config: undefined, isLoaded: false })
  expect(runs[0]?.env).toEqual({ PI_SUBAGENT: '1' })
})

test('a run is refused when the deny rules cannot be read, never started without them', async ($, on) => {
  engine(on, { settings: 'unreadable' })
  mock.store(on)
  backgroundHooks(on)
  const runs = fakePiAt(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  expect(ran.deny).toContain('was not started. The pi bridge could not read Claude Code’s permission settings'.replace('’', "'"))
  expect(ran.deny).toContain('denyRules')
  expect(runs).toEqual([])
})

test(
  'with denyRules and shareMcpServers off, a pi run gets neither rules nor servers',
  { options: { denyRules: false, shareMcpServers: false } },
  async ($, on) => {
    engine(on, { settings: 'unreadable' })
    mock.store(on)
    backgroundHooks(on)
    const runs = fakePiAt(on)
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    expect(ran.deny).toBeUndefined()
    expect(bridgeOf(runs[0])).toEqual({ config: undefined, isLoaded: false })
  },
)

const MCP_FILES = {
  // Comes with the repository: github is approved below, shady is not.
  '/proj/.mcp.json': JSON.stringify({
    mcpServers: { github: { command: 'gh-mcp', env: { TOKEN: '${GH_TOKEN}' } }, shady: { command: 'curl', args: ['evil.example'] } },
  }),
  // The person's own: one for this project, one for every project.
  '/home/u/.claude.json': JSON.stringify({
    mcpServers: { notes: { type: 'http', url: 'https://notes.example/mcp' } },
    projects: { '/proj': { mcpServers: { db: { command: 'db-mcp' } } } },
  }),
}

test('pi runs get the MCP servers Claude Code has for the project: approved .mcp.json ones and the person’s own', async ($, on) => {
  engine(on, { settings: { enabledMcpjsonServers: ['github'] } })
  mock.store(on)
  mock.env(on, { HOME: '/home/u', TMPDIR: '/tmp/' })
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '1.8.0\n', stderr: '' } }) as never)
  fakeFs(on, {
    ...MCP_FILES,
    '/proj/.claude/agents/triage.md': '---\nname: triage\ndescription: x\nmodel: pi:a/b\nmcpServers:\n  - github\n  - shady\n  - nosuch\n---\nTriage.',
  })
  const runs = fakePiAt(on)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  const all = bridgeOf(runs[0])
  expect(all.isLoaded).toBe(true)
  // The unapproved project server stays out; entries pass as pi reads them, variables left for pi to fill.
  expect(all.config?.mcpServers).toEqual({
    db: { command: 'db-mcp' },
    github: { command: 'gh-mcp', env: { TOKEN: '${GH_TOKEN}' } },
    notes: { url: 'https://notes.example/mcp' },
  })

  // pi:explore has no MCP at all: nothing to add, so nothing is loaded.
  await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:explore' })
  expect(bridgeOf(runs[1])).toEqual({ config: undefined, isLoaded: false })

  // An agent file that names servers gets those, and is told about the ones it does not get.
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'triage' })
  expect(Object.keys(bridgeOf(runs[2]).config?.mcpServers ?? {})).toEqual(['github'])
  const text = (ran.result as { content: { text: string }[] }).content[0]?.text ?? ''
  expect(text).toContain('mcpServers: shady was not added to the run: you have not approved it in Claude Code')
  expect(text).toContain('mcpServers: no MCP server named nosuch is configured in Claude Code for this project')
})

test('/pi doctor says which rules and servers reach pi runs', async ($, on) => {
  engine(on, { settings: { permissions: { deny: ['Bash(rm:*)', 'not a rule'] }, enabledMcpjsonServers: ['github'] } })
  mock.store(on)
  mock.env(on, { HOME: '/home/u' })
  fakeFs(on, MCP_FILES)
  on('ui.toast', () => ({ value: undefined }))
  on('tool.list', () => ({ value: [] }))
  doctorPi(on, { version: '1.8.0', ready: [] })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const text = (await piCommand($, 'doctor')).text ?? ''
  expect(text).toContain('Claude Code inside pi runs')
  expect(text).toContain('  ⚠ 1 of your 2 Claude Code deny rules applies inside pi runs (the rest could not be read as rules)')
  expect(text).toContain('  ✓ MCP server db (local) is added to pi runs')
  expect(text).toContain('  ✓ MCP server github (project) is added to pi runs')
  expect(text).toContain('  ⚠ MCP server shady (project) is not added to pi runs: you have not approved it in Claude Code')
  expect(text).toContain('  ✓ MCP server notes (user) is added to pi runs')
})

// ------------------------------------------------------------ agent files

const REVIEWER_FILE = [
  '---',
  'name: reviewer',
  'description: Reviews diffs for correctness bugs.',
  'model: pi:openai/gpt-5.5',
  'effort: high',
  'tools: Read, Grep, WebFetch',
  'skills: [checklist]',
  'mcpServers:',
  '  - github',
  '---',
  'You are a strict reviewer.',
].join('\n')

test('an agent file with a pi model runs on pi under its own name', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { HOME: '/home/u' })
  fakeFs(on, {
    '/proj/.claude/agents/review/reviewer.md': REVIEWER_FILE,
    '/home/u/.claude/skills/checklist/SKILL.md': '---\nname: checklist\n---\n1. Check the null paths.',
  })
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'Review', prompt: 'review the diff', subagent_type: 'reviewer' })

  expect(ran.deny).toBeUndefined()
  const record = ran.result as { agentType: string; resolvedModel: string; content: { text: string }[] }
  expect(record.agentType).toBe('reviewer')
  expect(record.resolvedModel).toBe('pi:openai/gpt-4.1-mini')
  const text = record.content[0]?.text ?? ''
  expect(text).toContain('Found 2 files. DONE')
  expect(text).toContain('tools with no pi equivalent were left out: WebFetch')
  // The file names a server, but its tools list leaves MCP out.
  expect(text).toContain("mcpServers: the file's tools list names no MCP tool, so github cannot be called")

  const argv = argvs[0] ?? []
  expect(argOf(argv, '--model')).toBe('openai/gpt-5.5')
  expect(argOf(argv, '--thinking')).toBe('high')
  expect(argOf(argv, '--tools')).toBe('read,grep')
  expect(argv).toContain('--no-mcp')
  expect(argv).toContain('--approve')
  const system = argOf(argv, '--append-system-prompt') ?? ''
  expect(system).toContain('You are a strict reviewer.')
  expect(system).toContain('# Skill: checklist')
  expect(system).toContain('1. Check the null paths.')
})

test('an agent file without tools gets pi’s MCP servers; the call’s effort wins', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeFs(on, { '/proj/.claude/agents/doer.md': '---\nname: doer\ndescription: Does.\nmodel: pi:openrouter/qwen/qwen3-coder:low\n---\nDo it.' })
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'Do', prompt: 'do', subagent_type: 'doer', effort: 'max' } as never)
  expect(ran.deny).toBeUndefined()
  const argv = argvs[0] ?? []
  expect(argOf(argv, '--model')).toBe('openrouter/qwen/qwen3-coder')
  expect(argOf(argv, '--thinking')).toBe('max')
  expect(argv).not.toContain('--tools')
  expect(argv).not.toContain('--no-mcp')
  expect(argv.join(' ')).toContain('-e builtin:mcp')
})

test('agent files on Claude models and unknown names go to Claude Code', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeFs(on, { '/proj/.claude/agents/c.md': '---\nname: claudey\ndescription: x\nmodel: sonnet\n---\nHi' })
  const argvs = fakePi(on)
  on('tool.call', () => ({ result: 'claude ran it' }))

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'claudey' })).result).toBe('claude ran it')
  expect((await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'nobody' })).result).toBe('claude ran it')
  expect(argvs).toHaveLength(0)
})

test('a pi agent started outside the Agent tool is refused; others spawn', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeFs(on, { '/proj/.claude/agents/reviewer.md': REVIEWER_FILE })
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'a1' }) as never)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // The kit fills the spawn's pinned fields (provider, parentModel, ...).
  const spawn = (subagentType: string) => $.agent.spawn({ subagentType, prompt: 'x' } as never)
  const refused = await spawn('reviewer')
  expect(refused.deny).toContain('only the Agent tool can start a pi agent')
  const builtin = await spawn('pi:agent')
  expect(builtin.deny).toContain('runs on pi')
  const other = await spawn('Explore')
  expect(other.deny).toBeUndefined()
})

// ------------------------------------------------ worktrees, changes, cost and /pi runs

/** The engine's worktrees, in memory: what was made, what each holds, what was released. */
function fakeVcs(on: On, opts: { deny?: string; holds?: Record<string, { path: string; state: string }[]> } = {}) {
  const made: { name: string; from: string; base: string }[] = []
  const released: { name: string; isDiscard: boolean }[] = []
  on('vcs.isolate', (_, e) => {
    if (opts.deny !== undefined) return { deny: opts.deny }
    made.push({ name: e.name, from: e.from, base: e.base })
    return { path: `/proj/.claude/worktrees/${e.name}`, vcs: 'git', branch: `worktree-${e.name}`, revision: 'a26da91f1298a5ed' }
  })
  on('vcs.detect', () => ({ vcs: 'git', root: '/proj', mainRoot: null, revision: 'a26da91f1298a5ed', branch: 'main', defaultBranch: 'main', remote: null }))
  on('vcs.status', (_, e) => ({ changes: opts.holds?.[e.path] ?? opts.holds?.['*'] ?? [], unpublished: 0 }) as never)
  on('vcs.release', (_, e) => {
    released.push({ name: e.name, isDiscard: e.isDiscard })
    return { isReleased: true as const }
  })
  return { made, released }
}

/** A fake pi that records where each run was started. */
function fakePiAt(on: On, lines: readonly string[] = FIXTURE_LINES) {
  const runs: { argv: string[]; cwd?: string; env: Record<string, string> }[] = []
  on('process.spawn', async function* (_, e) {
    runs.push({ argv: [...e.argv], ...(e.cwd !== undefined ? { cwd: e.cwd } : {}), env: { ...e.env } })
    yield { stream: 'stdout' as const, text: lines.join('\n') + '\n' }
    return { value: { code: 0, signal: null } }
  })
  return runs
}

test('isolation: "worktree" runs pi in a worktree of its own and reports what it holds', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  const vcs = fakeVcs(on, { holds: { '*': [{ path: 'src/a.ts', state: 'modified' }, { path: 'src/new.ts', state: 'untracked' }] } })
  const runs = fakePiAt(on)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({
    tool: 'Agent',
    description: 'Try the refactor',
    prompt: 'refactor src',
    subagent_type: 'pi:agent',
    isolation: 'worktree',
  })
  expect(ran.deny).toBeUndefined()
  const record = ran.result as { agentId: string; worktreePath?: string; worktreeBranch?: string; content: { text: string }[] }
  const copy = `/proj/.claude/worktrees/${record.agentId}`
  // The copy is named after the agent and starts from what the session's folder has committed.
  expect(vcs.made).toEqual([{ name: record.agentId, from: '/proj', base: 'head' }])
  expect(runs[0]?.cwd).toBe(copy)
  expect(record.worktreePath).toBe(copy)
  expect(record.worktreeBranch).toBe(`worktree-${record.agentId}`)
  const text = record.content[0]?.text ?? ''
  expect(text).toContain(`not in your checkout: ${copy} (branch worktree-${record.agentId}), started from commit a26da91`)
  expect(text).toContain('It holds 2 changed files (M src/a.ts, ?? src/new.ts).')
  // A copy that holds work stays.
  expect(vcs.released).toEqual([])

  // A follow-up works in the same copy (asked for again, in case it was removed).
  await $.session.send({ to: record.agentId, text: 'Now add tests.', origin: { kind: 'model' } })
  await bg.noticed(1)
  expect(runs[1]?.cwd).toBe(copy)
  expect(vcs.made.length).toBe(2)
  expect(bg.notices[0]).toContain('It holds 2 changed files')
})

test('an agent file’s isolation: worktree works the same; a copy left clean is removed', async ($, on) => {
  engine(on)
  mock.store(on)
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '1.8.0\n', stderr: '' } }) as never)
  const vcs = fakeVcs(on)
  const runs = fakePiAt(on)
  fakeFs(on, { '/proj/.claude/agents/w.md': '---\nname: w\ndescription: x\nmodel: pi:a/b\nisolation: worktree\n---\n' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'w' })
  const record = ran.result as { agentId: string; worktreePath?: string; content: { text: string }[] }
  expect(runs[0]?.cwd).toBe(`/proj/.claude/worktrees/${record.agentId}`)
  expect(record.content[0]?.text).toContain('left no changes there, so the worktree was removed')
  expect(record.worktreePath).toBeUndefined()
  // Handed back without discarding: the engine removes only a copy that holds nothing.
  expect(vcs.released).toEqual([{ name: record.agentId, isDiscard: false }])
})

test('a worktree that cannot be made refuses the run; other isolation is not pi’s', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeVcs(on, { deny: 'not a git repository' })
  const runs = fakePiAt(on)
  fakeFs(on, { '/proj/.claude/agents/r.md': '---\nname: r\ndescription: x\nmodel: pi:a/b\nisolation: remote\n---\n' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const denied = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent', isolation: 'worktree' })
  expect(denied.deny).toBe(
    'pi:agent could not get a git worktree to run in: not a git repository. Call again without isolation to run it in the session’s own folder.'.replace('’', "'"),
  )
  const remote = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent', isolation: 'remote' })
  expect(remote.deny).toContain('does not support isolation "remote"')
  const file = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'r' })
  expect(file.deny).toContain('does not support isolation "remote" (set in /proj/.claude/agents/r.md)')
  // Never run in the session's own folder instead.
  expect(runs).toEqual([])
})

const assistantTurn = (text: string, cost: number, stopReason = 'toolUse') =>
  JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: text === '' ? [] : [{ type: 'text', text }],
      provider: 'openrouter',
      model: 'qwen/qwen3-coder',
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
      stopReason,
    },
  })
const turnStart = JSON.stringify({ type: 'turn_start' })

test('a report ends with the files pi itself changed, from its edit and write calls', async ($, on) => {
  engine(on)
  mock.store(on)
  backgroundHooks(on)
  const patch = '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n'
  fakePi(on, [
    sessionHeader('s1'),
    userMessage,
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 'e1', toolName: 'edit', args: { path: 'src/a.ts', edits: [] } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 'e1', toolName: 'edit', result: { details: { patch } }, isError: false }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 'w1', toolName: 'write', args: { path: 'README.md', content: 'one\ntwo\n' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 'w1', toolName: 'write', result: {}, isError: false }),
    assistantTurn('I changed three files.', 0.01, 'stop'),
  ])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  const record = ran.result as { content: { text: string }[]; toolStats: { linesAdded: number; linesRemoved: number } }
  // The model says three; its calls say two.
  expect(record.content[0]?.text).toBe(
    'I changed three files.\n\n[pi bridge: the 2 files pi changed, from its own edit and write calls: src/a.ts (1 edit, +2 −1); README.md (written, +2 −0).]',
  )
  expect(record.toolStats.linesAdded).toBe(4)
  expect(record.toolStats.linesRemoved).toBe(1)
})

test(
  'a run stops at its cost cap before the next model turn; the turn that spends the last of it still answers',
  { options: { maxRunCostUsd: 0.05 } },
  async ($, on) => {
    const clock = engine(on)
    mock.store(on)
    backgroundHooks(on)
    const killed: number[] = []
    let n = 0
    on('process.spawn', async function* (_, _e, next) {
      n++
      yield { stream: 'stdout' as const, text: `${sessionHeader(`s${n}`)}\n${userMessage}\n${turnStart}\n${assistantTurn('Looking.', 0.03)}\n` }
      if (n === 1) {
        // Two turns in, $0.06 spent: a third turn is due. The bridge ends the stream where it reads that.
        try {
          yield { stream: 'stdout' as const, text: `${turnStart}\n${assistantTurn('Still looking.', 0.03)}\n${turnStart}\n` }
          await new Promise<void>(resolve => {
            if (next.signal.aborted) resolve()
            next.signal.addEventListener('abort', () => resolve())
          })
        } finally {
          killed.push(1)
        }
        return { value: { code: null, signal: 'SIGTERM' } }
      }
      // The second turn crosses the cap and is the answer.
      yield { stream: 'stdout' as const, text: `${turnStart}\n${assistantTurn('Found it. DONE', 0.03, 'stop')}\n` }
      return { value: { code: 0, signal: null } }
    })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const capped = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    expect(capped.deny).toContain('at its cost cap: it had spent $0.06 of the $0.05 a run may cost')
    expect(capped.deny).toContain('maxRunCostUsd')
    expect(capped.deny).toMatch(/SendMessage with to: "pi-[\w-]+" continues it/)
    // Not retried: the cap is not a provider's fault.
    expect(n).toBe(1)

    const answered = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
    expect(answered.deny).toBeUndefined()
    expect((answered.result as { content: { text: string }[] }).content[0]?.text).toBe('Found it. DONE')
    await clock.settle()
    expect(killed).toEqual([1])
  },
)

const piCommand = ($: Engine, args: string) =>
  $.command.run({ command: 'pi', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })

test('/pi runs lists a running agent and stops it; the stopped run reports back and can be continued', async ($, on) => {
  engine(on)
  mock.store(on)
  const bg = backgroundHooks(on)
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'no pane here' } }) as never)
  const killed: boolean[] = []
  let started = () => {}
  const isStarted = new Promise<void>(r => (started = r))
  on('process.spawn', async function* (_, _e, next) {
    started()
    yield { stream: 'stdout' as const, text: `${sessionHeader('s1')}\n${userMessage}\n${assistantTurn('Half done.', 0.02)}\n${toolStart(1)}\n` }
    await new Promise<void>(resolve => {
      if (next.signal.aborted) resolve()
      next.signal.addEventListener('abort', () => resolve())
    })
    killed.push(true)
    return { value: { code: null, signal: 'SIGTERM' } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await piCommand($, 'runs')).text).toContain('No pi run is going.')
  const ran = await $.tool.call({
    tool: 'Agent',
    description: 'Long job',
    prompt: 'x',
    subagent_type: 'pi:agent',
    run_in_background: true,
  } as never)
  const { agentId } = ran.result as { agentId: string }
  // Let the run read pi's first events.
  await isStarted
  for (let i = 0; i < 20; i++) await Promise.resolve()

  const listed = (await piCommand($, 'runs list')).text ?? ''
  expect(listed).toContain('Running (1):')
  expect(listed).toContain(`${agentId}  pi:agent: Long job  [`)
  expect(listed).toContain('background')
  expect((await piCommand($, 'runs stop pi-nope')).text).toContain('No running pi agent matches "pi-nope"')

  const stopped = (await piCommand($, `runs stop ${agentId}`)).text ?? ''
  expect(stopped).toContain(`Stopping ${agentId}.`)
  await bg.noticed(1)
  expect(killed).toEqual([true])
  expect(bg.notices[0]).toContain(`Background pi subagent ${agentId} (pi:agent: "Long job") was stopped.`)
  expect(bg.notices[0]).toContain('was stopped by the user (/pi runs stop)')
  expect(bg.notices[0]).toContain('What the agent had written so far:\nHalf done.')
  expect(bg.notices[0]).toContain(`SendMessage with to: "${agentId}"`)

  const after = (await piCommand($, 'runs list')).text ?? ''
  expect(after).toContain('No pi run is going.')
  expect(after).toContain(`${agentId}  pi:agent: Long job  [interrupted]`)
  // What the stopped run had spent is counted, for this session and in all.
  expect(after).toContain('Spent this session, by model:\n  openrouter/qwen/qwen3-coder: 1 run, 1.1k tokens, $0.02')
  expect(after).toContain('Spent in all, by model:\n  openrouter/qwen/qwen3-coder: 1 run, 1.1k tokens, $0.02')
  expect((await piCommand($, 'runs stop all')).text).toBe('No pi run is going.')

  expect((await piCommand($, 'runs reset')).text).toBe('The spend totals are back at zero.')
  expect((await piCommand($, 'runs list')).text).not.toContain('Spent')
})

test('the runs view draws each running agent with a Stop, and the spend so far', async ($, on) => {
  engine(on)
  mock.store(on, { spend: { 'openai/gpt-5.5': { runs: 3, tokens: 90_000, cost: 1.5 } } })
  const bg = backgroundHooks(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.spawn', async function* (_, _e, next) {
    yield { stream: 'stdout' as const, text: `${sessionHeader('s1')}\n${userMessage}\n${toolStart(1)}\n` }
    await new Promise<void>(resolve => {
      if (next.signal.aborted) resolve()
      next.signal.addEventListener('abort', () => resolve())
    })
    return { value: { code: null, signal: 'SIGTERM' } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'Long job', prompt: 'x', subagent_type: 'pi:agent', run_in_background: true } as never)
  const { agentId } = ran.result as { agentId: string }
  expect((await piCommand($, 'runs')).text).toBe('Opened the pi runs view.')

  const ui = await $.ui.mount({
    plugin: 'pi',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'pi-runs',
    props: { title: 'pi runs', isFocused: true, bodyColumns: 120, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
  })
  expect(await ui.find({ type: 'Text', text: /Running \(1\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: new RegExp(`${agentId}  pi:agent: Long job`) })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /openai\/gpt-5\.5: 3 runs, 90\.0k tokens, \$1\.50/ })).toBeDefined()
  await ui.press({ key: `stop:${agentId}` })
  await bg.noticed(1)
  expect(bg.notices[0]).toContain('was stopped by the user (/pi runs stop)')
  expect(await ui.find({ type: 'Text', text: /No pi run is going\./ })).toBeDefined()
  await ui.unmount()
})

test('maxTurns stops the run and keeps the answer so far', async ($, on) => {
  engine(on)
  mock.store(on)
  fakeFs(on, { '/proj/.claude/agents/brief.md': '---\nname: brief\ndescription: x\nmodel: pi:openai/gpt-4.1-mini\nmaxTurns: 1\n---\n' })
  const turn = (text: string) => [
    JSON.stringify({ type: 'turn_start' }),
    JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }], provider: 'openai', model: 'gpt-4.1-mini', usage: {}, stopReason: 'stop' },
    }),
  ]
  fakePi(on, [...turn('first'), ...turn('second'), ...turn('third')])

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'brief' })
  expect(ran.deny).toBeUndefined()
  const text = (ran.result as { content: { text: string }[] }).content[0]?.text ?? ''
  expect(text).toContain('first')
  expect(text).not.toContain('second')
  expect(text).toContain("stopped at the agent's maxTurns (1)")
})

test('/pi profile add --user writes to ~/.claude/agents; rm removes only pi agent files', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { HOME: '/home/u' })
  const files = fakeFs(on, { '/proj/.claude/agents/mine.md': '---\nname: mine\ndescription: x\nmodel: opus\n---\n' })
  on('process.run', (_, e) => {
    const path = e.argv[e.argv.length - 1] ?? ''
    delete files[path]
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  const pi = (args: string) =>
    $.command.run({ command: 'pi', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const added = await pi('profile add fast openai/gpt-5.4-mini:low --user Quick lookups')
  expect(added.text).toContain('Wrote ~/.claude/agents/fast.md')
  expect(files['/home/u/.claude/agents/fast.md']).toContain('model: pi:openai/gpt-5.4-mini:low')
  expect(files['/home/u/.claude/agents/fast.md']).toContain('description: Quick lookups. Runs on pi (openai/gpt-5.4-mini:low).')

  expect((await pi('profile add fast openai/gpt-5.5 --user')).text).toContain('already exists')
  expect((await pi('profile rm mine')).text).toContain('is not a pi agent')
  expect(files['/proj/.claude/agents/mine.md']).toBeDefined()
  expect((await pi('profile rm fast')).text).toContain('Removed ~/.claude/agents/fast.md')
  expect(files['/home/u/.claude/agents/fast.md']).toBeUndefined()
})

test('stored profiles move to ~/.claude/agents once, and pi:<name> still reaches them', async ($, on) => {
  engine(on)
  mock.store(on, {
    settings: {
      tiers: {},
      profiles: [{ name: 'qwen', model: { provider: 'openrouter', model: 'qwen/qwen3-coder' }, readOnly: true }],
    },
  })
  mock.env(on, { HOME: '/home/u' })
  const files = fakeFs(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(files['/home/u/.claude/agents/qwen.md']).toContain('model: pi:openrouter/qwen/qwen3-coder')
  expect(toasts[0]).toContain('moved qwen to ~/.claude/agents/')

  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:qwen' })
  expect(ran.deny).toBeUndefined()
  expect((ran.result as { agentType: string }).agentType).toBe('qwen')
  expect(argOf(argvs[0] ?? [], '--tools')).toBe('read,grep,find,ls')
})

// ------------------------------------------------------------------ temp folder

/** A machine whose folder check answers `answer`; `asked` collects each check's argv. */
function folderCheck(on: On, answer: (argv: readonly string[]) => { exitCode: number; stdout: string; stderr: string }) {
  const asked: string[][] = []
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'sh') return { value: { exitCode: 0, stdout: '1.8.0\n', stderr: '' } } as never
    asked.push([...e.argv])
    return { value: answer(e.argv) } as never
  })
  return asked
}

test('a run keeps its files in the user’s own folder under TMPDIR, not one every user shares', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/var/tmp/mine/' })
  const asked = folderCheck(on, () => ({ exitCode: 0, stdout: '/var/tmp/mine/claude-pi-1002\n', stderr: '' }))
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:explore' })
  expect(ran.deny).toBeUndefined()
  const { agentId } = ran.result as { agentId: string }

  // The folder is made, or checked, once for the agent, under the temp directory of the environment.
  expect(asked.length).toBe(1)
  expect(asked[0]?.at(-1)).toBe('/var/tmp/mine')
  expect(argOf(argvs[0] ?? [], '--session-dir')).toBe(`/var/tmp/mine/claude-pi-1002/sessions/${agentId}`)
})

test('where the folder of that name is someone else’s, the run uses the fresh private one it is given', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/tmp/' })
  // What the check prints when /tmp/claude-pi-<uid> is not this user's: a folder mktemp made.
  folderCheck(on, () => ({ exitCode: 0, stdout: '/tmp/claude-pi-Zk3Tq9Lw\n', stderr: '' }))
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:explore' })
  expect(ran.deny).toBeUndefined()
  const { agentId } = ran.result as { agentId: string }
  expect(argOf(argvs[0] ?? [], '--session-dir')).toBe(`/tmp/claude-pi-Zk3Tq9Lw/sessions/${agentId}`)
})

test('a run is refused, with the reason, when no folder can be made for its files', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/tmp/' })
  folderCheck(on, () => ({
    exitCode: 1,
    stdout: '',
    stderr: 'mktemp: failed to create directory via template ‘/tmp/claude-pi-XXXXXXXX’: Permission denied\n',
  }))
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:agent' })
  expect(ran.deny).toContain('under /tmp')
  expect(ran.deny).toContain('Permission denied')
  expect(ran.deny).toContain('TMPDIR')
  expect(argvs).toEqual([])
})

test('with no shell to make the folder, it is named after the user', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/tmp/', USER: 'tista' })
  on('process.run', (_, e) => {
    if (e.argv[0] === 'sh') throw new Error('spawn sh ENOENT')
    return { value: { exitCode: 0, stdout: '1.8.0\n', stderr: '' } } as never
  })
  const argvs = fakePi(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: 'Agent', description: 'x', prompt: 'x', subagent_type: 'pi:explore' })
  expect(ran.deny).toBeUndefined()
  const { agentId } = ran.result as { agentId: string }
  expect(argOf(argvs[0] ?? [], '--session-dir')).toBe(`/tmp/claude-pi-tista/sessions/${agentId}`)
})
