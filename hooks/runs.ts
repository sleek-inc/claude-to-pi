// Pure logic for `/pi runs`: the list of runs, what each model has spent, and
// which runs a stop means. Nothing here touches `$`.

import type { PiRun, PiSpend } from '../types'
import { type ModelSpend, formatCost, formatDuration, formatTokens } from './pi'

/** Adds one finished run's spend to the totals: each model it ran on counts one run. */
export function addSpend(spend: PiSpend, byModel: Readonly<Record<string, ModelSpend>>): PiSpend {
  const next: PiSpend = { ...spend }
  for (const [model, spent] of Object.entries(byModel)) {
    const was = next[model] ?? { runs: 0, tokens: 0, cost: 0 }
    next[model] = { runs: was.runs + 1, tokens: was.tokens + spent.tokens, cost: was.cost + spent.cost }
  }
  return next
}

/** What a stored value holds of the spend totals; anything odd is dropped. */
export function normalizeSpend(raw: unknown): PiSpend {
  const spend: PiSpend = {}
  if (typeof raw !== 'object' || raw === null) return spend
  for (const [model, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = (v ?? {}) as { runs?: unknown; tokens?: unknown; cost?: unknown }
    const [runs, tokens, cost] = [Number(e.runs), Number(e.tokens), Number(e.cost)]
    if ([runs, tokens, cost].every(n => Number.isFinite(n) && n >= 0)) spend[model] = { runs, tokens, cost }
  }
  return spend
}

function isActive(run: PiRun): boolean {
  return run.endedAt === undefined
}

/** One run as a line: its agent, state, model, time, tools, tokens and cost. */
export function runLine(run: PiRun, now: number): string {
  const state = isActive(run) ? (run.notice ?? (run.status === 'starting' ? 'starting' : 'running')) : run.status
  const took = formatDuration((run.endedAt ?? now) - run.startedAt)
  const cost = formatCost(run.cost)
  const cap = run.costCapUsd !== undefined && isActive(run) ? ` of ${formatCost(run.costCapUsd)}` : ''
  const facts = [
    run.model,
    took,
    `${run.toolCount} tool use${run.toolCount === 1 ? '' : 's'}`,
    `${formatTokens(run.tokens)} tokens`,
    cost === '' ? '' : `${cost}${cap}`,
    run.isBackground ? 'background' : 'foreground',
    run.worktree !== undefined ? 'worktree' : '',
  ].filter(x => x !== '')
  return `${run.agentId}  ${run.agentType}: ${run.description}  [${state}]  ${facts.join(' · ')}`
}

/** The totals by model as lines, the costliest first, with a sum when there are several. */
export function spendLines(spend: PiSpend): string[] {
  const rows = Object.entries(spend).sort((a, b) => b[1].cost - a[1].cost || b[1].tokens - a[1].tokens)
  const line = (name: string, s: { runs: number; tokens: number; cost: number }) =>
    `  ${name}: ${s.runs} run${s.runs === 1 ? '' : 's'}, ${formatTokens(s.tokens)} tokens, ${formatCost(s.cost) || '$0'}`
  const lines = rows.map(([model, s]) => line(model, s))
  if (rows.length > 1) {
    const sum = rows.reduce((t, [, s]) => ({ runs: t.runs + s.runs, tokens: t.tokens + s.tokens, cost: t.cost + s.cost }), {
      runs: 0,
      tokens: 0,
      cost: 0,
    })
    // A run that changed models counts under each, so the runs are not summed.
    lines.push(`  total: ${formatTokens(sum.tokens)} tokens, ${formatCost(sum.cost) || '$0'}`)
  }
  return lines
}

/** The runs still going and the ones that ended, each newest first. */
export function splitRuns(runs: Readonly<Record<string, PiRun>>): { active: PiRun[]; ended: PiRun[] } {
  const all = Object.values(runs).sort((a, b) => b.startedAt - a.startedAt)
  return { active: all.filter(isActive), ended: all.filter(r => !isActive(r)) }
}

/** What `/pi runs` prints: the runs going, the last ones that ended, and the spend by model. */
export function renderRuns(opts: {
  runs: Readonly<Record<string, PiRun>>
  now: number
  session: PiSpend
  allTime: PiSpend
  /** The cost cap a run gets, in US dollars; undefined when there is none. */
  capUsd?: number
}): string {
  const { active, ended } = splitRuns(opts.runs)
  const lines: string[] = []
  lines.push(active.length === 0 ? 'No pi run is going.' : `Running (${active.length}):`)
  for (const run of active) lines.push(`  ${runLine(run, opts.now)}`)
  if (ended.length > 0) {
    lines.push(`Ended (newest ${Math.min(ended.length, 10)}):`)
    for (const run of ended.slice(0, 10)) lines.push(`  ${runLine(run, opts.now)}`)
  }
  if (Object.keys(opts.session).length > 0) lines.push('Spent this session, by model:', ...spendLines(opts.session))
  if (Object.keys(opts.allTime).length > 0) lines.push('Spent in all, by model:', ...spendLines(opts.allTime))
  lines.push(
    opts.capUsd !== undefined
      ? `Cost cap: a run is stopped once it has spent ${formatCost(opts.capUsd)} (plugin option maxRunCostUsd).`
      : 'No cost cap: set the plugin option maxRunCostUsd to stop a run at a dollar amount.',
  )
  if (active.length > 0) lines.push('Stop one with /pi runs stop <agent id>, or all of them with /pi runs stop all.')
  return lines.join('\n')
}

/**
 * The agents a `/pi runs stop <target>` means, among those running: `all`,
 * an agent id, or the start of one when it is the only match.
 */
export function stopTargets(runs: Readonly<Record<string, PiRun>>, target: string): string[] {
  const ids = [...new Set(splitRuns(runs).active.map(r => r.agentId))]
  if (target === 'all') return ids
  if (ids.includes(target)) return [target]
  const starts = target.length >= 4 ? ids.filter(id => id.startsWith(target) || id.startsWith(`pi-${target}`)) : []
  return starts.length === 1 ? starts : []
}
