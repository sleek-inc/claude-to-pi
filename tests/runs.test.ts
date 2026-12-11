import { expect, test } from 'claude-code/testing'

import { addSpend, normalizeSpend, renderRuns, runLine, spendLines, splitRuns, stopTargets } from '../hooks/runs'
import type { PiRun } from '../types'

const run = (agentId: string, over: Partial<PiRun> = {}): PiRun => ({
  agentId,
  isBackground: true,
  agentType: 'pi:agent',
  description: 'Fix the parser',
  model: 'openrouter/qwen/qwen3-coder',
  startedAt: 1_000,
  status: 'running',
  steps: [],
  toolCount: 3,
  tokens: 12_345,
  cost: 0.0421,
  tail: '',
  ...over,
})

test('a finished run adds to each model it ran on; odd stored values are dropped', async () => {
  let spend = addSpend({}, { 'a/x': { tokens: 100, cost: 0.01 } })
  spend = addSpend(spend, { 'a/x': { tokens: 50, cost: 0.02 }, 'b/y': { tokens: 7, cost: 0 } })
  expect(spend['a/x']?.runs).toBe(2)
  expect(spend['a/x']?.tokens).toBe(150)
  expect(Math.round((spend['a/x']?.cost ?? 0) * 1e6)).toBe(30_000)
  expect(spend['b/y']).toEqual({ runs: 1, tokens: 7, cost: 0 })

  expect(normalizeSpend(undefined)).toEqual({})
  expect(normalizeSpend('nope')).toEqual({})
  expect(normalizeSpend({ 'a/x': { runs: 2, tokens: 150, cost: 0.03 }, bad: { runs: 'many' }, worse: null })).toEqual({
    'a/x': { runs: 2, tokens: 150, cost: 0.03 },
  })
})

test('a run reads as one line: its agent, state, model, time, tools, tokens and cost', async () => {
  expect(runLine(run('pi-0123456789ab', { costCapUsd: 0.5, worktree: '/w' }), 61_000)).toBe(
    'pi-0123456789ab  pi:agent: Fix the parser  [running]  openrouter/qwen/qwen3-coder · 1m 0s · 3 tool uses · 12.3k tokens · $0.04 of $0.50 · background · worktree',
  )
  expect(runLine(run('pi-1', { notice: 'pi is compacting its context' }), 2_000)).toContain('[pi is compacting its context]')
  const ended = runLine(run('pi-2', { isBackground: false, status: 'interrupted', endedAt: 31_000, cost: 0, toolCount: 1 }), 999_000)
  expect(ended).toBe('pi-2  pi:agent: Fix the parser  [interrupted]  openrouter/qwen/qwen3-coder · 30s · 1 tool use · 12.3k tokens · foreground')
})

test('spend is listed by model, the costliest first, with a sum when there are several', async () => {
  expect(spendLines({ 'a/x': { runs: 1, tokens: 900, cost: 0 } })).toEqual(['  a/x: 1 run, 900 tokens, $0'])
  expect(
    spendLines({
      'a/cheap': { runs: 4, tokens: 40_000, cost: 0.004 },
      'b/dear': { runs: 1, tokens: 20_000, cost: 1.25 },
    }),
  ).toEqual(['  b/dear: 1 run, 20.0k tokens, $1.25', '  a/cheap: 4 runs, 40.0k tokens, $0.0040', '  total: 60.0k tokens, $1.25'])
})

test('/pi runs lists what is going, what ended, the spend, and how to stop a run', async () => {
  const runs = {
    a: run('pi-aaaaaaaaaaaa', { startedAt: 1_000 }),
    b: run('pi-bbbbbbbbbbbb', { startedAt: 5_000, description: 'Review the diff' }),
    c: run('pi-cccccccccccc', { startedAt: 500, status: 'completed', endedAt: 900 }),
  }
  expect(splitRuns(runs).active.map(r => r.agentId)).toEqual(['pi-bbbbbbbbbbbb', 'pi-aaaaaaaaaaaa'])
  const text = renderRuns({
    runs,
    now: 10_000,
    session: { 'a/x': { runs: 1, tokens: 100, cost: 0.01 } },
    allTime: { 'a/x': { runs: 9, tokens: 900, cost: 0.09 } },
    capUsd: 0.5,
  })
  const lines = text.split('\n')
  expect(lines[0]).toBe('Running (2):')
  expect(lines[1]).toContain('pi-bbbbbbbbbbbb  pi:agent: Review the diff  [running]')
  expect(lines[3]).toBe('Ended (newest 1):')
  expect(text).toContain('Spent this session, by model:\n  a/x: 1 run, 100 tokens, $0.01')
  expect(text).toContain('Spent in all, by model:\n  a/x: 9 runs, 900 tokens, $0.09')
  expect(text).toContain('Cost cap: a run is stopped once it has spent $0.50')
  expect(text).toContain('/pi runs stop <agent id>')

  const idle = renderRuns({ runs: {}, now: 0, session: {}, allTime: {} })
  expect(idle).toBe('No pi run is going.\nNo cost cap: set the plugin option maxRunCostUsd to stop a run at a dollar amount.')
})

test('a stop means all running agents, one by its id, or one by the start of its id', async () => {
  const runs = {
    a: run('pi-aaaa11112222'),
    a2: run('pi-aaaa11112222', { startedAt: 2_000 }),
    b: run('pi-bbbb33334444'),
    done: run('pi-cccc55556666', { status: 'completed', endedAt: 5 }),
  }
  expect(stopTargets(runs, 'all').sort()).toEqual(['pi-aaaa11112222', 'pi-bbbb33334444'])
  expect(stopTargets(runs, 'pi-bbbb33334444')).toEqual(['pi-bbbb33334444'])
  expect(stopTargets(runs, 'pi-aaaa')).toEqual(['pi-aaaa11112222'])
  expect(stopTargets(runs, 'bbbb')).toEqual(['pi-bbbb33334444'])
  // Too short to mean one agent, an agent that ended, and one that never was.
  expect(stopTargets(runs, 'pi-')).toEqual([])
  expect(stopTargets(runs, 'pi-cccc55556666')).toEqual([])
  expect(stopTargets(runs, 'pi-zzzz')).toEqual([])
})
