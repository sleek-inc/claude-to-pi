// Pure logic for bringing Claude Code's MCP servers and deny rules into a pi
// run: which servers Claude Code has configured and approved, how each reads
// as a pi server, which ones an agent gets, and the config handed to the pi
// extension (pi/bridge.ts). Nothing here touches `$`.

import type { BridgeConfig } from '../pi/rules'

/** One MCP server as a client's config file writes it. */
export type McpEntry = Record<string, unknown>

/** Where Claude Code keeps a server: `.mcp.json`, the project's entry in `~/.claude.json`, or its top level. */
export type McpScope = 'project' | 'local' | 'user'

/** A server Claude Code has configured, and whether a pi run may use it. */
export type McpServer = {
  name: string
  scope: McpScope
  /** The server as pi takes it; unset when pi cannot run it. */
  config?: McpEntry
  /** Why pi does not get it: not approved, or a transport pi lacks. */
  skip?: string
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** Parses a config file's text; undefined when it is not JSON. */
export function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The `mcpServers` of a config object (`.mcp.json`, or a part of `~/.claude.json`). */
export function serversIn(json: unknown): Record<string, McpEntry> {
  const servers = isObject(json) ? json.mcpServers : undefined
  const out: Record<string, McpEntry> = {}
  if (!isObject(servers)) return out
  for (const [name, entry] of Object.entries(servers)) if (isObject(entry)) out[name] = entry
  return out
}

const PI_FIELDS = ['command', 'args', 'env', 'cwd', 'url', 'headers', 'timeout', 'description'] as const

/**
 * A Claude Code server entry as pi takes it, or why pi cannot run it. pi
 * speaks stdio and streamable HTTP, not the older SSE transport, and names
 * servers with letters, digits, `_` and `-` only.
 */
export function toPiServer(name: string, entry: McpEntry): { config?: McpEntry; skip?: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return { skip: 'pi takes only letters, digits, _ and - in a server name' }
  const type = typeof entry.type === 'string' ? entry.type : undefined
  if (type === 'sse') return { skip: 'pi does not speak the SSE transport' }
  if (type !== undefined && !['stdio', 'http', 'streamable-http'].includes(type)) return { skip: `pi does not know the "${type}" transport` }
  if (typeof entry.command !== 'string' && typeof entry.url !== 'string') return { skip: 'it names neither a command nor a url' }
  const config: McpEntry = {}
  for (const field of PI_FIELDS) if (entry[field] !== undefined) config[field] = entry[field]
  return { config }
}

/**
 * The servers Claude Code has configured for a project, as pi may use them.
 * A project's `.mcp.json` comes with the repository, so its servers count only
 * once the person approved them in Claude Code; the ones they added
 * themselves (local and user scope) need no approval. A name configured in
 * several scopes resolves as Claude Code does: local, then project, then user.
 */
export function claudeServers(opts: {
  /** The project's `.mcp.json`, parsed. */
  mcpJson: unknown
  /** `~/.claude.json`, parsed. */
  claudeJson: unknown
  /** The merged settings (`enableAllProjectMcpServers`, `enabledMcpjsonServers`, `disabledMcpjsonServers`). */
  settings: unknown
  /** The folders whose entry in `~/.claude.json` holds this project's servers and approvals. */
  projectDirs: readonly string[]
}): McpServer[] {
  const settings = isObject(opts.settings) ? opts.settings : {}
  const projects = isObject(opts.claudeJson) && isObject(opts.claudeJson.projects) ? opts.claudeJson.projects : {}
  const own = opts.projectDirs.map(dir => projects[dir]).filter(isObject)
  const enabled = new Set([...strings(settings.enabledMcpjsonServers), ...own.flatMap(p => strings(p.enabledMcpjsonServers))])
  const disabled = new Set([...strings(settings.disabledMcpjsonServers), ...own.flatMap(p => strings(p.disabledMcpjsonServers))])
  const isAll = settings.enableAllProjectMcpServers === true

  const found = new Map<string, McpServer>()
  const add = (scope: McpScope, servers: Record<string, McpEntry>) => {
    for (const [name, entry] of Object.entries(servers)) {
      if (found.has(name)) continue
      if (scope === 'project' && (disabled.has(name) || !(isAll || enabled.has(name)))) {
        found.set(name, { name, scope, skip: disabled.has(name) ? 'you turned it off in Claude Code' : 'you have not approved it in Claude Code' })
        continue
      }
      found.set(name, { name, scope, ...toPiServer(name, entry) })
    }
  }
  for (const project of own) add('local', serversIn(project))
  add('project', serversIn(opts.mcpJson))
  add('user', serversIn(opts.claudeJson))
  return [...found.values()]
}

/**
 * The servers one run gets, and what to say about the ones it asked for and
 * does not get. An agent file that names `mcpServers` gets those; any other
 * agent gets every server pi may use.
 */
export function serversFor(
  servers: readonly McpServer[],
  wanted: readonly string[] | undefined,
): { mcpServers: Record<string, McpEntry>; notes: string[] } {
  const mcpServers: Record<string, McpEntry> = {}
  const notes: string[] = []
  if (wanted === undefined) {
    for (const s of servers) if (s.config !== undefined) mcpServers[s.name] = s.config
    return { mcpServers, notes }
  }
  for (const name of wanted) {
    const server = servers.find(s => s.name === name)
    if (server === undefined) {
      notes.push(`mcpServers: no MCP server named ${name} is configured in Claude Code for this project (.mcp.json, or claude mcp add)`)
    } else if (server.config === undefined) {
      notes.push(`mcpServers: ${name} was not added to the run: ${server.skip ?? 'pi cannot run it'}`)
    } else mcpServers[name] = server.config
  }
  return { mcpServers, notes }
}

/** The deny rules in Claude Code's merged settings, as written. */
export function denyRulesIn(settings: unknown): string[] {
  const permissions = isObject(settings) ? settings.permissions : undefined
  return isObject(permissions) ? strings(permissions.deny) : []
}

/** The config for the pi extension, or undefined when there is nothing for it to apply. */
export function bridgeConfig(opts: {
  deny: readonly string[]
  mcpServers: Readonly<Record<string, McpEntry>>
  root?: string
}): BridgeConfig | undefined {
  const hasServers = Object.keys(opts.mcpServers).length > 0
  if (opts.deny.length === 0 && !hasServers) return undefined
  return {
    ...(opts.deny.length > 0 ? { deny: [...opts.deny] } : {}),
    ...(hasServers ? { mcpServers: { ...opts.mcpServers } } : {}),
    ...(opts.root !== undefined ? { root: opts.root } : {}),
  }
}
