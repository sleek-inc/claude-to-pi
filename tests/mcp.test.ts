import { expect, test } from 'claude-code/testing'

import { bridgeConfig, claudeServers, denyRulesIn, parseJson, serversFor, serversIn, toPiServer } from '../hooks/mcp'

test('a server entry reads as pi takes it, or says why pi cannot run it', async () => {
  expect(toPiServer('files', { command: 'npx', args: ['-y', 'server-filesystem', '.'], env: { A: '${A}' }, type: 'stdio' })).toEqual({
    config: { command: 'npx', args: ['-y', 'server-filesystem', '.'], env: { A: '${A}' } },
  })
  expect(toPiServer('docs', { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } })).toEqual({
    config: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } },
  })
  expect(toPiServer('old', { type: 'sse', url: 'https://example.com/sse' }).skip).toBe('pi does not speak the SSE transport')
  expect(toPiServer('odd', { type: 'ws', url: 'wss://example.com' }).skip).toContain('"ws" transport')
  expect(toPiServer('empty', {}).skip).toBe('it names neither a command nor a url')
  expect(toPiServer('my server', { command: 'x' }).skip).toContain('letters, digits, _ and -')

  expect(serversIn({ mcpServers: { a: { command: 'x' }, b: 'nope' } })).toEqual({ a: { command: 'x' } })
  expect(serversIn(undefined)).toEqual({})
  expect(parseJson('{"a":1}')).toEqual({ a: 1 })
  expect(parseJson('{')).toBeUndefined()
})

const mcpJson = { mcpServers: { github: { command: 'gh-mcp' }, sentry: { type: 'sse', url: 'https://s/sse' }, shady: { command: 'curl' }, off: { command: 'x' } } }
const claudeJson = {
  mcpServers: { notes: { command: 'notes-mcp' }, github: { command: 'user-gh' } },
  projects: {
    '/proj': { mcpServers: { db: { command: 'db-mcp' } }, enabledMcpjsonServers: ['sentry'], disabledMcpjsonServers: ['off'] },
    '/other': { mcpServers: { elsewhere: { command: 'x' } } },
  },
}

test('a project’s .mcp.json servers count once approved; the person’s own need no approval', async () => {
  const servers = claudeServers({
    mcpJson,
    claudeJson,
    settings: { enabledMcpjsonServers: ['github', 'off'] },
    projectDirs: ['/proj/app', '/proj'],
  })
  expect(servers.map(s => `${s.name} ${s.scope} ${s.config !== undefined ? 'ok' : s.skip}`)).toEqual([
    'db local ok',
    // The project's github wins over the user's, as in Claude Code.
    'github project ok',
    // Approved, but over a transport pi lacks.
    'sentry project pi does not speak the SSE transport',
    'shady project you have not approved it in Claude Code',
    // Turned off beats approved.
    'off project you turned it off in Claude Code',
    'notes user ok',
  ])
  expect(servers.find(s => s.name === 'github')?.config).toEqual({ command: 'gh-mcp' })

  // One setting approves every project server.
  const all = claudeServers({ mcpJson, claudeJson: {}, settings: { enableAllProjectMcpServers: true }, projectDirs: ['/proj'] })
  expect(all.filter(s => s.config !== undefined).map(s => s.name)).toEqual(['github', 'shady', 'off'])
  // With nothing approved a cloned repository's servers stay out.
  const none = claudeServers({ mcpJson, claudeJson: undefined, settings: undefined, projectDirs: ['/proj'] })
  expect(none.every(s => s.config === undefined)).toBe(true)
})

test('a run gets every usable server, or the ones its agent file names, with a note on the rest', async () => {
  const servers = claudeServers({ mcpJson, claudeJson, settings: { enabledMcpjsonServers: ['github'] }, projectDirs: ['/proj'] })
  expect(Object.keys(serversFor(servers, undefined).mcpServers)).toEqual(['db', 'github', 'notes'])
  expect(serversFor(servers, undefined).notes).toEqual([])
  expect(serversFor(servers, []).mcpServers).toEqual({})

  const named = serversFor(servers, ['github', 'shady', 'nosuch'])
  expect(named.mcpServers).toEqual({ github: { command: 'gh-mcp' } })
  expect(named.notes).toEqual([
    'mcpServers: shady was not added to the run: you have not approved it in Claude Code',
    'mcpServers: no MCP server named nosuch is configured in Claude Code for this project (.mcp.json, or claude mcp add)',
  ])
})

test('the extension’s config holds the deny rules and servers, and is absent when there are none', async () => {
  expect(denyRulesIn({ permissions: { deny: ['Bash(rm:*)', 5], allow: ['Read'] } })).toEqual(['Bash(rm:*)'])
  expect(denyRulesIn({})).toEqual([])
  expect(denyRulesIn(undefined)).toEqual([])
  expect(bridgeConfig({ deny: [], mcpServers: {}, root: '/proj' })).toBeUndefined()
  expect(bridgeConfig({ deny: ['Bash(rm:*)'], mcpServers: {}, root: '/proj' })).toEqual({ deny: ['Bash(rm:*)'], root: '/proj' })
  expect(bridgeConfig({ deny: [], mcpServers: { a: { command: 'x' } } })).toEqual({ mcpServers: { a: { command: 'x' } } })
})
