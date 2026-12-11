import { expect, test } from 'claude-code/testing'

import {
  compareVersions,
  modelCheck,
  modelsInUse,
  parseAuthCheck,
  parseVersion,
  providersOf,
  renderDoctor,
  versionCheck,
} from '../hooks/doctor'
import type { PiAgentSummary, PiModelRow, PiSettings } from '../types'

test('pi versions parse and compare by number, not by text', async () => {
  expect(parseVersion('1.8.0\n')).toBe('1.8.0')
  expect(parseVersion('pi v1.10.2 (bun)')).toBe('1.10.2')
  expect(parseVersion('command not found')).toBeUndefined()
  expect(compareVersions('1.10.0', '1.9.3')).toBeGreaterThan(0)
  expect(compareVersions('1.4.9', '1.5.0')).toBeLessThan(0)
  expect(compareVersions('1.5', '1.5.0')).toBe(0)
})

test('the version check fails a pi that did not run, warns on an old one, notes a newer one', async () => {
  const missing = versionCheck(undefined, 'pi', 'spawn pi ENOENT')
  expect(missing.level).toBe('fail')
  expect(missing.text).toBe('pi did not run: spawn pi ENOENT')
  expect(missing.fix).toContain('piPath')

  const old = versionCheck('1.2.0', 'pi')
  expect(old.level).toBe('warn')
  expect(old.text).toContain('pi 1.2.0 is older than 1.5.0')

  expect(versionCheck('1.8.0', 'pi')).toEqual({ level: 'ok', text: 'pi 1.8.0' })
  const newer = versionCheck('2.0.1', 'pi')
  expect(newer.level).toBe('ok')
  expect(newer.text).toContain('newer than 1.8')
})

const settings: PiSettings = {
  defaultModel: { provider: 'openai', model: 'gpt-5.5', thinking: 'high' },
  tiers: { haiku: { provider: 'openrouter', model: 'qwen/qwen3-coder' }, opus: { provider: 'openai', model: 'gpt-5.5' } },
  profiles: [],
  fallbacks: [{ provider: 'openrouter', model: 'qwen/qwen3-coder', thinking: 'low' }],
}
const agents: PiAgentSummary[] = [
  { name: 'reviewer', model: { provider: 'openrouter', model: 'nosuch/model' }, scope: 'project', path: '/p/.claude/agents/reviewer.md', readOnly: true, warnings: [] },
  { name: 'loose', model: { provider: '', model: 'qwen3' }, scope: 'user', path: '/h/.claude/agents/loose.md', readOnly: false, warnings: [] },
]
const rows: PiModelRow[] = [
  { provider: 'openrouter', model: 'qwen/qwen3-coder', context: '256K', thinking: true },
  { provider: 'openrouter', model: 'qwen/qwen3-max', context: '256K', thinking: true },
]

test('every model the setup names is listed once, with all that runs on it', async () => {
  const uses = modelsInUse(settings, agents)
  expect(uses.map(u => `${u.model.provider}/${u.model.model}: ${u.usedBy.join(', ')}`)).toEqual([
    'openai/gpt-5.5: default, tier opus',
    'openrouter/qwen/qwen3-coder: tier haiku, fallback',
    'openrouter/nosuch/model: agent reviewer',
    '/qwen3: agent loose',
  ])
  expect(providersOf(uses)).toEqual(['openai', 'openrouter'])
  expect(modelsInUse({ tiers: {}, profiles: [] }, [])).toEqual([])
})

test('pi auth check answers are read as JSON, as a bare word, or as unknown', async () => {
  expect(parseAuthCheck('{"status":"ready","provider":"openrouter","authType":"oauth"}\n')).toEqual({ status: 'ready' })
  expect(parseAuthCheck('{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}')).toEqual({
    status: 'not_ready',
    reason: 'credentials_not_configured',
  })
  expect(parseAuthCheck('not_ready\n')).toEqual({ status: 'not_ready' })
  expect(parseAuthCheck('Error: unknown command')).toEqual({ status: 'unknown' })
})

test('a model is checked for its provider sign-in, then for being one pi lists', async () => {
  const [openai, qwen, nosuch, loose] = modelsInUse(settings, agents)
  const auth = { openai: { status: 'not_ready' as const, reason: 'credentials_not_configured' }, openrouter: { status: 'ready' as const } }
  if (openai === undefined || qwen === undefined || nosuch === undefined || loose === undefined) throw new Error('four models expected')

  const unsigned = modelCheck(openai, rows, auth)
  expect(unsigned.level).toBe('fail')
  expect(unsigned.text).toBe('openai/gpt-5.5 (default, tier opus): provider openai is not signed in (credentials_not_configured)')
  expect(unsigned.fix).toBe('pi auth login openai')

  expect(modelCheck(qwen, rows, auth)).toEqual({ level: 'ok', text: 'openrouter/qwen/qwen3-coder (tier haiku, fallback)' })

  const unknown = modelCheck(nosuch, rows, auth)
  expect(unknown.level).toBe('fail')
  expect(unknown.text).toContain('openrouter is signed in, but pi does not list this model')

  const pattern = modelCheck(loose, rows, auth)
  expect(pattern.level).toBe('ok')
  expect(pattern.text).toContain('2 models match, such as openrouter/qwen/qwen3-coder')
  expect(modelCheck({ model: { provider: '', model: 'gemini' }, usedBy: ['default'] }, rows, auth).level).toBe('fail')

  // Without a model list the sign-in is all that can be said.
  expect(modelCheck(qwen, undefined, auth).level).toBe('warn')
  // An older pi with no `auth check` answer falls back on the model list.
  expect(modelCheck(qwen, rows, { openrouter: { status: 'unknown' } }).level).toBe('ok')
})

test('the report marks each line, puts the fix under a problem, and sums up', async () => {
  const text = renderDoctor([
    { title: 'pi', checks: [{ level: 'ok', text: 'pi 1.8.0' }] },
    {
      title: 'Models',
      checks: [
        { level: 'fail', text: 'openai/gpt-5.5 (default): provider openai is not signed in', fix: 'pi auth login openai' },
        { level: 'warn', text: 'something odd' },
      ],
    },
    { title: 'Empty', checks: [] },
  ])
  expect(text).toBe(
    [
      'pi',
      '  ✓ pi 1.8.0',
      'Models',
      '  ✗ openai/gpt-5.5 (default): provider openai is not signed in',
      '      → pi auth login openai',
      '  ⚠ something odd',
      '1 problem, 1 warning to look at.',
    ].join('\n'),
  )
  expect(renderDoctor([{ title: 'pi', checks: [{ level: 'ok', text: 'pi 1.8.0' }] }])).toBe(
    'pi\n  ✓ pi 1.8.0\nAll good: pi subagents are ready to run.',
  )
})
