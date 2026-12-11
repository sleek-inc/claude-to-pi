// Claude Code's permission deny rules, applied to pi's tool calls. This file
// is loaded twice: by the pi extension next to it (inside pi, which runs on
// Node), and by the plugin's hooks and tests (inside Claude Code, which does
// not). So it imports nothing and touches no global.
//
// What is matched, and how it differs from Claude Code:
// - `Bash(...)` rules are matched on each part of a compound command, split on
//   shell operators without parsing quotes. A deny rule may so block a command
//   that only quotes the forbidden text; it never lets a forbidden one through
//   for that reason.
// - `Read(...)` rules cover pi's read, grep, find and ls by the path the call
//   names; `Edit(...)` and `Write(...)` rules cover edit and write. As in
//   Claude Code, they do not cover what a bash command reads or writes, and a
//   search of a folder can still return lines of a denied file inside it.
// - `mcp__server`, `mcp__server__*` and `mcp__server__tool` cover pi's MCP tools.

/** One permission rule: a tool name, and for some tools what it applies to. */
export type Rule = { raw: string; tool: string; spec?: string }

/** A pi tool call, as pi's `tool_call` event carries it. */
export type Call = { tool: string; input: Readonly<Record<string, unknown>> }

/** The folders a path rule is read against. */
export type Where = {
  /** The folder pi runs in: what `./path` and bare paths are relative to. */
  cwd: string
  /** The person's home folder, for `~/path`. */
  home?: string
  /** The project's folder, for `/path`; the run's folder when unset. */
  root?: string
}

/** Parses `Tool` or `Tool(spec)`; undefined for anything else. */
export function parseRule(raw: string): Rule | undefined {
  const text = raw.trim()
  const m = /^([A-Za-z_][\w.*-]*)(?:\((.*)\))?$/s.exec(text)
  if (m === null) return undefined
  const tool = m[1] ?? ''
  const spec = m[2]?.trim()
  return spec === undefined || spec === '' || spec === '*' ? { raw: text, tool } : { raw: text, tool, spec }
}

/** The rules among a settings list that parse. */
export function parseRules(raws: readonly unknown[]): Rule[] {
  const rules: Rule[] = []
  for (const raw of raws) {
    const rule = typeof raw === 'string' ? parseRule(raw) : undefined
    if (rule !== undefined) rules.push(rule)
  }
  return rules
}

// pi's tools, and the Claude Code tool names whose bare rule (`Bash`, `Read`) covers each:
// the tool pi's stands in for, and the wider rule Claude Code applies to its kind
// (`Read` to every tool that reads files, `Edit` to every tool that changes them).
const BARE: Record<string, string[]> = {
  bash: ['Bash'],
  read: ['Read'],
  grep: ['Grep', 'Read'],
  find: ['Glob', 'Read'],
  ls: ['LS', 'Glob', 'Read'],
  edit: ['Edit', 'MultiEdit'],
  write: ['Write', 'Edit'],
}

// The Claude Code tools whose path rules cover each of pi's file tools.
const PATH_RULES: Record<string, string[]> = {
  read: ['Read'],
  grep: ['Read', 'Grep'],
  find: ['Read', 'Glob'],
  ls: ['Read', 'LS', 'Glob'],
  edit: ['Edit', 'MultiEdit', 'Write'],
  write: ['Edit', 'MultiEdit', 'Write'],
}

function text(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

// ------------------------------------------------------------------- bash

// What may stand before a command without being part of it: `VAR=value`
// assignments, and the words that open a loop's or a condition's body.
const LEAD = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|do|then|else|elif|if|while|until|time|!|\{)\s+/

/**
 * The commands a shell line runs, as far as splitting on operators tells:
 * the line itself, and each part between `;`, `&`, `|`, newlines, `$(`, `(`,
 * `)` and backticks, without leading `VAR=value` assignments or the keyword
 * that opens a loop's or a condition's body. Claude Code likewise applies a
 * deny rule when any subcommand matches it.
 */
export function commandParts(command: string): string[] {
  const parts = [command, ...command.split(/[;&|\n`()]|\$\(/)]
  const seen = new Set<string>()
  for (const part of parts) {
    let p = part.trim()
    while (LEAD.test(p)) p = p.replace(LEAD, '')
    if (p !== '') seen.add(p)
  }
  return [...seen]
}

/**
 * Whether one command matches a `Bash(...)` spec: `cmd:*` and `cmd *` mean the
 * command `cmd` with any arguments (or none), `*` elsewhere stands for any
 * text, and a spec with no `*` is the whole command.
 */
export function matchesCommand(spec: string, command: string): boolean {
  const cmd = command.trim()
  let pattern = spec.trim()
  if (pattern.endsWith(':*')) pattern = `${pattern.slice(0, -2)} *`
  if (pattern.endsWith(' *')) {
    const head = pattern.slice(0, -2)
    if (!head.includes('*')) return cmd === head || cmd.startsWith(`${head} `)
    return new RegExp(`^${head.split('*').map(escapeRegex).join('.*')}(?: .*)?$`, 's').test(cmd)
  }
  if (!pattern.includes('*')) return cmd === pattern
  return new RegExp(`^${pattern.split('*').map(escapeRegex).join('.*')}$`, 's').test(cmd)
}

// ------------------------------------------------------------------ paths

/** A path with `.` and `..` resolved and no trailing slash; `base` is used when it is relative. */
export function resolvePath(path: string, base: string, home?: string): string {
  let p = path.trim()
  if (home !== undefined && (p === '~' || p.startsWith('~/'))) p = `${home}${p.slice(1)}`
  if (!p.startsWith('/')) p = `${base}/${p}`
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return `/${out.join('/')}`
}

/**
 * The absolute pattern a path spec stands for: `//x` is `/x`, `~/x` is under
 * home, `/x` is under the project, and `./x` or `x` is under the run's folder.
 */
export function anchorSpec(spec: string, where: Where): string {
  const s = spec.trim()
  if (s.startsWith('//')) return resolvePath(s.slice(1), '/')
  if (s === '~' || s.startsWith('~/')) return where.home === undefined ? s : resolvePath(s, where.cwd, where.home)
  if (s.startsWith('/')) return resolvePath(s.slice(1), where.root ?? where.cwd)
  return resolvePath(s, where.cwd)
}

/**
 * A path pattern as a regular expression: `**` crosses folders, `*` and `?`
 * do not. A folder covers what is in it, and `folder/**` the folder as well,
 * so a search of the folder itself is covered.
 */
function pathRegex(whole: string): RegExp {
  const pattern = whole.endsWith('/**') ? whole.slice(0, -3) : whole
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? ''
    if (c === '*' && pattern[i + 1] === '*') {
      i++
      if (pattern[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += escapeRegex(c)
  }
  return new RegExp(`^${re}(?:/.*)?$`, 's')
}

/** Whether a path a call names falls under a path spec. */
export function matchesPath(spec: string, path: string, where: Where): boolean {
  if (path.trim() === '') return false
  return pathRegex(anchorSpec(spec, where)).test(resolvePath(path, where.cwd, where.home))
}

// -------------------------------------------------------------------- mcp

/** A name as pi spells it inside an MCP tool's name: anything but letters, digits and `_` is `_`. */
function piSpelling(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, '_')
}

/** Whether an `mcp__…` rule covers one of pi's MCP tools. */
function matchesMcp(rule: string, tool: string): boolean {
  const [, server = '', ...rest] = rule.split('__')
  const name = rest.join('__')
  const prefix = `mcp__${piSpelling(server)}`
  if (name === '' || name === '*') return tool === prefix || tool.startsWith(`${prefix}__`)
  return tool === `${prefix}__${piSpelling(name)}`
}

// ------------------------------------------------------------------ calls

/** The first deny rule a pi tool call breaks; undefined when none does. */
export function deniedBy(rules: readonly Rule[], call: Call, where: Where): Rule | undefined {
  const tool = call.tool
  if (tool.startsWith('mcp__')) return rules.find(r => r.tool.startsWith('mcp__') && r.spec === undefined && matchesMcp(r.tool, tool))
  const bare = BARE[tool] ?? []
  for (const rule of rules) {
    if (rule.spec === undefined) {
      if (bare.includes(rule.tool)) return rule
      continue
    }
    if (tool === 'bash') {
      if (rule.tool === 'Bash' && commandParts(text(call.input.command)).some(part => matchesCommand(rule.spec ?? '', part))) return rule
      continue
    }
    if (!(PATH_RULES[tool] ?? []).includes(rule.tool)) continue
    // read, edit and write name a file; grep, find and ls a folder, the run's own when they name none.
    const path = text(call.input.path) || text(call.input.file_path) || (tool === 'read' || tool === 'edit' || tool === 'write' ? '' : '.')
    if (matchesPath(rule.spec, path, where)) return rule
  }
  return undefined
}

// ---------------------------------------------------------------- wording

const BLOCKED = 'Blocked by the Claude Code deny rule '

/** What the model in pi reads in place of a blocked call's result. */
export function blockedReason(rule: Rule): string {
  return `${BLOCKED}${rule.raw}: the user's permission settings forbid this call. Do not try to get the same result another way. Carry on with the rest of the task, and say in your report that this was blocked.`
}

/** The rule named in a blocked call's result; undefined for any other text. */
export function blockedRuleOf(result: string): string | undefined {
  if (!result.startsWith(BLOCKED)) return undefined
  const end = result.indexOf(": the user's permission settings")
  return end < 0 ? undefined : result.slice(BLOCKED.length, end)
}

// ----------------------------------------------------------------- config

/** What the plugin hands the extension for one run, as JSON in `PI_CLAUDE_BRIDGE`. */
export type BridgeConfig = {
  /** Claude Code's deny rules, as written in settings. */
  deny?: string[]
  /** MCP servers to add for this run, by name, in the shape of pi's `mcp.json` entries. */
  mcpServers?: Record<string, Record<string, unknown>>
  /** The project's folder, for rules written as `/path`. */
  root?: string
}

/** The environment variable the config travels in. */
export const BRIDGE_ENV = 'PI_CLAUDE_BRIDGE'

/** Reads the config from the variable's value; anything unreadable is no config. */
export function readBridgeConfig(raw: string | undefined): BridgeConfig {
  if (raw === undefined || raw.trim() === '') return {}
  try {
    const v = JSON.parse(raw) as BridgeConfig | null
    if (typeof v !== 'object' || v === null) return {}
    return {
      ...(Array.isArray(v.deny) ? { deny: v.deny.filter((r): r is string => typeof r === 'string') } : {}),
      ...(typeof v.mcpServers === 'object' && v.mcpServers !== null ? { mcpServers: v.mcpServers } : {}),
      ...(typeof v.root === 'string' ? { root: v.root } : {}),
    }
  } catch {
    return {}
  }
}
