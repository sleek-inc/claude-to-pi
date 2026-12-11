// Pure logic for `/pi doctor` and the version check at session start: which
// pi the plugin needs, which models the setup names, and whether pi can run
// each of them. Nothing here touches `$`.

import type { PiAgentSummary, PiModel, PiModelRow, PiSettings } from '../types'
import { TIER_ALIASES, formatModel } from './pi'

/** The oldest pi the plugin was run against; older ones lack flags it passes. */
export const MIN_PI_VERSION = '1.5.0'
/** The newest pi release line the plugin was tested with. */
export const TESTED_PI_VERSION = '1.8'

/** The version in what `pi --version` prints, e.g. `1.8.0`. */
export function parseVersion(stdout: string): string | undefined {
  return /(\d+)\.(\d+)(?:\.(\d+))?/.exec(stdout)?.[0]
}

function parts(version: string): number[] {
  return version.split('.').map(n => Number.parseInt(n, 10) || 0)
}

/** Negative when `a` is older than `b`, positive when newer, 0 when the same. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

export type Level = 'ok' | 'warn' | 'fail'

/** One line of the doctor's report. */
export type Check = { level: Level; text: string; fix?: string }

/** How the installed pi compares with what the plugin was run against. */
export function versionCheck(version: string | undefined, piPath: string, error?: string): Check {
  if (version === undefined) {
    return {
      level: 'fail',
      text: `${piPath} did not run${error !== undefined && error !== '' ? `: ${error}` : ''}`,
      fix: 'Install pi and put it on PATH, or set the plugin option piPath (claude plugin configure pi).',
    }
  }
  if (compareVersions(version, MIN_PI_VERSION) < 0) {
    return {
      level: 'warn',
      text: `pi ${version} is older than ${MIN_PI_VERSION}, the oldest version this plugin was run against`,
      fix: 'Update pi (pi update self): older versions lack flags the plugin passes.',
    }
  }
  const [major, minor] = parts(version)
  const [testedMajor, testedMinor] = parts(TESTED_PI_VERSION)
  const isNewer = (major ?? 0) > (testedMajor ?? 0) || ((major ?? 0) === (testedMajor ?? 0) && (minor ?? 0) > (testedMinor ?? 0))
  return {
    level: 'ok',
    text: `pi ${version}${isNewer ? ` (newer than ${TESTED_PI_VERSION}, the newest this plugin was tested with)` : ''}`,
  }
}

/** A model the setup names, and everything that would run on it. */
export type ModelUse = { model: PiModel; usedBy: string[] }

/**
 * Every model the setup names: the default, the tiers, the fallbacks and the
 * agent files, one entry per provider/model (thinking levels aside).
 */
export function modelsInUse(settings: PiSettings, agents: readonly PiAgentSummary[]): ModelUse[] {
  const uses = new Map<string, ModelUse>()
  const add = (model: PiModel | undefined, by: string) => {
    if (model === undefined || model.model === '') return
    const key = formatModel(model, false)
    const use = uses.get(key) ?? { model: { provider: model.provider, model: model.model }, usedBy: [] }
    if (!use.usedBy.includes(by)) use.usedBy.push(by)
    uses.set(key, use)
  }
  add(settings.defaultModel, 'default')
  for (const alias of TIER_ALIASES) add(settings.tiers[alias], `tier ${alias}`)
  for (const m of settings.fallbacks ?? []) add(m, 'fallback')
  for (const a of agents) add(a.model, `agent ${a.name}`)
  return [...uses.values()]
}

/** The providers whose sign-in the doctor asks pi about. */
export function providersOf(uses: readonly ModelUse[]): string[] {
  return [...new Set(uses.map(u => u.model.provider).filter(p => p !== ''))]
}

/** What `pi auth check --provider <name> --json` said. */
export type AuthState = { status: 'ready' | 'not_ready' | 'invalid' | 'unknown'; reason?: string }

/** Reads `pi auth check --json`'s answer; anything else counts as unknown. */
export function parseAuthCheck(stdout: string): AuthState {
  try {
    const v = JSON.parse(stdout.trim().split('\n').pop() ?? '') as { status?: unknown; reason?: unknown }
    if (v.status === 'ready' || v.status === 'not_ready' || v.status === 'invalid') {
      return { status: v.status, ...(typeof v.reason === 'string' ? { reason: v.reason } : {}) }
    }
  } catch {
    // Not JSON: an older pi, or an error on stdout.
  }
  const word = stdout.trim()
  return word === 'ready' || word === 'not_ready' || word === 'invalid' ? { status: word } : { status: 'unknown' }
}

/**
 * Whether pi can run one model the setup names: its provider is signed in and
 * pi lists the model. `rows` is `pi --list-models`, which only covers the
 * providers pi can see; undefined when the list could not be read.
 */
export function modelCheck(
  use: ModelUse,
  rows: readonly PiModelRow[] | undefined,
  auth: Readonly<Record<string, AuthState>>,
): Check {
  const id = formatModel(use.model, false)
  const who = `${id} (${use.usedBy.join(', ')})`
  const { provider, model } = use.model
  if (provider === '') {
    // A bare name is a pattern pi resolves itself, against every model it can see.
    if (rows === undefined) return { level: 'warn', text: `${who}: could not check, pi's model list could not be read` }
    const hits = rows.filter(r => `${r.provider}/${r.model}`.toLowerCase().includes(model.toLowerCase()))
    if (hits.length === 0) {
      return {
        level: 'fail',
        text: `${who}: no model pi lists matches this name`,
        fix: 'Use a full reference, provider/model: pick one with /pi.',
      }
    }
    const first = `${hits[0]?.provider ?? ''}/${hits[0]?.model ?? ''}`
    return {
      level: 'ok',
      text: `${who}: a pattern pi resolves itself (${hits.length === 1 ? first : `${hits.length} models match, such as ${first}`})`,
    }
  }
  const state = auth[provider]
  if (state !== undefined && state.status !== 'ready' && state.status !== 'unknown') {
    return {
      level: 'fail',
      text: `${who}: provider ${provider} is not signed in${state.reason !== undefined ? ` (${state.reason})` : ''}`,
      fix: `pi auth login ${provider}`,
    }
  }
  if (rows === undefined) return { level: 'warn', text: `${who}: signed in, but pi's model list could not be read` }
  if (!rows.some(r => r.provider === provider && r.model === model)) {
    return {
      level: 'fail',
      text: `${who}: ${provider} is signed in, but pi does not list this model`,
      fix: 'Check the id against pi --list-models, or pick one with /pi.',
    }
  }
  return { level: 'ok', text: who }
}

const MARK: Record<Level, string> = { ok: '✓', warn: '⚠', fail: '✗' }

/** The report `/pi doctor` prints: one line per check, the fix under each problem. */
export function renderDoctor(sections: readonly { title: string; checks: readonly Check[] }[]): string {
  const lines: string[] = []
  let problems = 0
  let warnings = 0
  for (const section of sections) {
    if (section.checks.length === 0) continue
    lines.push(section.title)
    for (const c of section.checks) {
      if (c.level === 'fail') problems++
      if (c.level === 'warn') warnings++
      lines.push(`  ${MARK[c.level]} ${c.text}`)
      if (c.fix !== undefined && c.level !== 'ok') lines.push(`      → ${c.fix}`)
    }
  }
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  lines.push(
    problems === 0 && warnings === 0
      ? 'All good: pi subagents are ready to run.'
      : `${[problems > 0 ? count(problems, 'problem') : '', warnings > 0 ? count(warnings, 'warning') : ''].filter(x => x !== '').join(', ')} to look at.`,
  )
  return lines.join('\n')
}
