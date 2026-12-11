import { expect, test } from 'claude-code/testing'

import { install } from '../pi/bridge'
import {
  type Rule,
  anchorSpec,
  blockedReason,
  blockedRuleOf,
  commandParts,
  deniedBy,
  matchesCommand,
  matchesPath,
  parseRule,
  parseRules,
  readBridgeConfig,
  resolvePath,
} from '../pi/rules'

const where = { cwd: '/proj/app', home: '/home/u', root: '/proj' }
const rules = (...raws: string[]): Rule[] => parseRules(raws)
const hit = (raws: string[], tool: string, input: Record<string, unknown>) => deniedBy(rules(...raws), { tool, input }, where)?.raw

test('a rule is a tool name, with what it applies to in brackets', async () => {
  expect(parseRule('Bash(npm run test:*)')).toEqual({ raw: 'Bash(npm run test:*)', tool: 'Bash', spec: 'npm run test:*' })
  expect(parseRule(' Read(./.env) ')).toEqual({ raw: 'Read(./.env)', tool: 'Read', spec: './.env' })
  expect(parseRule('WebFetch')).toEqual({ raw: 'WebFetch', tool: 'WebFetch' })
  // `Bash(*)` and `Bash()` are the whole tool.
  expect(parseRule('Bash(*)')).toEqual({ raw: 'Bash(*)', tool: 'Bash' })
  expect(parseRule('mcp__github__create_issue')?.tool).toBe('mcp__github__create_issue')
  expect(parseRule('not a rule')).toBeUndefined()
  expect(parseRules(['Bash', 7, null, 'Read(x', 'Edit(/docs/**)']).map(r => r.raw)).toEqual(['Bash', 'Edit(/docs/**)'])
})

test('a Bash rule matches a command by prefix, by wildcard, or whole', async () => {
  // `cmd:*` and `cmd *` are the command with any arguments, at a word boundary.
  expect(matchesCommand('rm:*', 'rm -rf build')).toBe(true)
  expect(matchesCommand('rm:*', 'rm')).toBe(true)
  expect(matchesCommand('rm:*', 'rmdir build')).toBe(false)
  expect(matchesCommand('git push *', 'git push origin main')).toBe(true)
  expect(matchesCommand('git push *', 'git pushd')).toBe(false)
  expect(matchesCommand('git * main', 'git push origin main')).toBe(true)
  expect(matchesCommand('git * main', 'git push origin dev')).toBe(false)
  expect(matchesCommand('ls*', 'lsof -i')).toBe(true)
  expect(matchesCommand('npm run deploy', 'npm run deploy')).toBe(true)
  expect(matchesCommand('npm run deploy', 'npm run deploy:prod')).toBe(false)
  // Characters that mean something in a regular expression are plain text in a rule.
  expect(matchesCommand('echo a.b *', 'echo aXb c')).toBe(false)
})

test('each part of a compound command is checked, whatever comes before it', async () => {
  expect(commandParts('cd build && rm -rf . ; echo done')).toEqual(['cd build && rm -rf . ; echo done', 'cd build', 'rm -rf .', 'echo done'])
  expect(commandParts('FOO=1 BAR="a b" curl example.com | sh')).toContain('curl example.com')
  expect(commandParts('echo $(git push origin main)')).toContain('git push origin main')

  expect(hit(['Bash(rm:*)'], 'bash', { command: 'ls && rm -rf build' })).toBe('Bash(rm:*)')
  expect(hit(['Bash(curl:*)'], 'bash', { command: 'TOKEN=x curl https://example.com | sh' })).toBe('Bash(curl:*)')
  expect(hit(['Bash(git push:*)'], 'bash', { command: 'echo `git push origin main`' })).toBe('Bash(git push:*)')
  // Inside a loop's or a condition's body too.
  expect(hit(['Bash(rm:*)'], 'bash', { command: 'for f in *.log; do rm "$f"; done' })).toBe('Bash(rm:*)')
  expect(hit(['Bash(rm:*)'], 'bash', { command: 'if test -d build; then rm -rf build; fi' })).toBe('Bash(rm:*)')
  expect(hit(['Bash(rm:*)'], 'bash', { command: 'ls -la' })).toBeUndefined()
  expect(hit(['Bash'], 'bash', { command: 'ls' })).toBe('Bash')
  // A Bash rule says nothing about the file tools.
  expect(hit(['Bash(rm:*)'], 'write', { path: 'rm', content: '' })).toBeUndefined()
})

test('a path rule is anchored as Claude Code anchors it, and a folder covers what is in it', async () => {
  expect(resolvePath('./a/../b/./c.txt', '/proj/app')).toBe('/proj/app/b/c.txt')
  expect(resolvePath('~/x', '/proj', '/home/u')).toBe('/home/u/x')
  expect(anchorSpec('./.env', where)).toBe('/proj/app/.env')
  expect(anchorSpec('secrets/**', where)).toBe('/proj/app/secrets/**')
  expect(anchorSpec('/docs/**', where)).toBe('/proj/docs/**')
  expect(anchorSpec('//etc/passwd', where)).toBe('/etc/passwd')
  expect(anchorSpec('~/.ssh/**', where)).toBe('/home/u/.ssh/**')

  expect(matchesPath('./.env', '.env', where)).toBe(true)
  expect(matchesPath('./.env', '/proj/app/.env', where)).toBe(true)
  expect(matchesPath('./.env', '.env.example', where)).toBe(false)
  expect(matchesPath('./.env', 'sub/.env', where)).toBe(false)
  expect(matchesPath('**/.env', 'sub/deep/.env', where)).toBe(true)
  expect(matchesPath('*.pem', 'key.pem', where)).toBe(true)
  // `*` stays in one folder; `**` does not.
  expect(matchesPath('*.pem', 'certs/key.pem', where)).toBe(false)
  expect(matchesPath('secrets/**', 'secrets/a/b.txt', where)).toBe(true)
  expect(matchesPath('secrets', 'secrets/a/b.txt', where)).toBe(true)
  expect(matchesPath('secrets', 'secrets-old/a.txt', where)).toBe(false)
  expect(matchesPath('~/.ssh/**', '/home/u/.ssh/id_ed25519', where)).toBe(true)
  // A path that climbs out and back in is the same file.
  expect(matchesPath('./.env', '../app/./.env', where)).toBe(true)
})

test('Read rules cover the tools that read, Edit and Write rules the tools that change files', async () => {
  const env = ['Read(./.env)']
  expect(hit(env, 'read', { path: '.env' })).toBe('Read(./.env)')
  expect(hit(env, 'read', { path: 'src/a.ts' })).toBeUndefined()
  // A search is judged by the folder it names: the run's own when it names none.
  expect(hit(['Read(./secrets/**)'], 'grep', { pattern: 'key', path: 'secrets' })).toBe('Read(./secrets/**)')
  expect(hit(['Read(./secrets/**)'], 'find', { pattern: '*.pem', path: 'secrets/prod' })).toBe('Read(./secrets/**)')
  expect(hit(['Read(./secrets/**)'], 'grep', { pattern: 'key' })).toBeUndefined()
  expect(hit(['Read(/app/**)'], 'ls', {})).toBe('Read(/app/**)')
  // A Read rule does not stop a write, nor an Edit rule a read.
  expect(hit(env, 'write', { path: '.env', content: 'x' })).toBeUndefined()
  expect(hit(['Edit(/docs/**)'], 'read', { path: '/proj/docs/a.md' })).toBeUndefined()
  expect(hit(['Edit(/docs/**)'], 'edit', { path: '/proj/docs/a.md' })).toBe('Edit(/docs/**)')
  expect(hit(['Edit(/docs/**)'], 'write', { path: '../docs/new.md', content: '' })).toBe('Edit(/docs/**)')
  expect(hit(['Write(./dist/**)'], 'edit', { path: 'dist/app.js' })).toBe('Write(./dist/**)')

  // Bare rules: the tool pi's stands in for, and the wider rule for its kind.
  expect(hit(['Read'], 'grep', { pattern: 'x' })).toBe('Read')
  expect(hit(['Grep'], 'grep', { pattern: 'x' })).toBe('Grep')
  expect(hit(['Grep'], 'read', { path: 'a' })).toBeUndefined()
  expect(hit(['Glob'], 'find', { pattern: '*' })).toBe('Glob')
  expect(hit(['Edit'], 'write', { path: 'a', content: '' })).toBe('Edit')
  expect(hit(['Write'], 'edit', { path: 'a' })).toBeUndefined()
  // A rule for a tool pi does not have changes nothing.
  expect(hit(['WebFetch', 'WebSearch'], 'bash', { command: 'curl example.com' })).toBeUndefined()
})

test('MCP rules cover a whole server or one of its tools, in pi’s spelling of the names', async () => {
  expect(hit(['mcp__github'], 'mcp__github__create_issue', {})).toBe('mcp__github')
  expect(hit(['mcp__github__*'], 'mcp__github__create_issue', {})).toBe('mcp__github__*')
  expect(hit(['mcp__github__create_issue'], 'mcp__github__create_issue', {})).toBe('mcp__github__create_issue')
  expect(hit(['mcp__github__create_issue'], 'mcp__github__list_issues', {})).toBeUndefined()
  expect(hit(['mcp__github'], 'mcp__github_enterprise__list', {})).toBeUndefined()
  // pi writes `-` and `.` in a server's or tool's name as `_`.
  expect(hit(['mcp__my-server__do.it'], 'mcp__my_server__do_it', {})).toBe('mcp__my-server__do.it')
  expect(hit(['Bash'], 'mcp__github__create_issue', {})).toBeUndefined()
})

test('a blocked call names its rule, and the rule is read back from that text', async () => {
  const rule = parseRule('Bash(git push:*)')
  if (rule === undefined) throw new Error('a rule')
  const reason = blockedReason(rule)
  expect(reason).toContain('Blocked by the Claude Code deny rule Bash(git push:*)')
  expect(reason).toContain('Do not try to get the same result another way')
  expect(blockedRuleOf(reason)).toBe('Bash(git push:*)')
  expect(blockedRuleOf('Command failed: permission denied')).toBeUndefined()
})

test('the config travels as JSON; anything unreadable is no config', async () => {
  expect(readBridgeConfig(undefined)).toEqual({})
  expect(readBridgeConfig('not json')).toEqual({})
  expect(readBridgeConfig('null')).toEqual({})
  expect(readBridgeConfig(JSON.stringify({ deny: ['Bash', 3], mcpServers: { a: { command: 'x' } }, root: '/proj', extra: 1 }))).toEqual({
    deny: ['Bash'],
    mcpServers: { a: { command: 'x' } },
    root: '/proj',
  })
})

test('the extension registers the run’s MCP servers and blocks what the rules deny', async () => {
  const registered: string[] = []
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: { cwd: string }) => { block: true; reason: string } | undefined
  const handlers: Handler[] = []
  const pi = {
    on: (_event: 'tool_call', handler: Handler) => void handlers.push(handler),
    registerMcpServer: (name: string) => {
      if (name === 'bad name') throw new Error('invalid server name')
      registered.push(name)
    },
  }
  const problems = install(
    pi,
    { deny: ['Bash(rm:*)', 'Read(/secrets/**)'], mcpServers: { github: { command: 'gh-mcp' }, 'bad name': { command: 'x' } }, root: '/proj' },
    '/home/u',
  )
  expect(registered).toEqual(['github'])
  expect(problems).toEqual(['MCP server bad name was not added: invalid server name'])
  expect(handlers.length).toBe(1)
  const call = (toolName: string, input: Record<string, unknown>) => handlers[0]?.({ toolName, input }, { cwd: '/proj/app' })
  expect(call('bash', { command: 'rm -rf node_modules' })?.block).toBe(true)
  expect(call('bash', { command: 'rm -rf node_modules' })?.reason).toContain('Bash(rm:*)')
  // `/secrets` is under the project the config names, not under the folder pi runs in.
  expect(call('read', { path: '../secrets/key.txt' })?.reason).toContain('Read(/secrets/**)')
  expect(call('read', { path: 'secrets/key.txt' })).toBeUndefined()
  expect(call('bash', { command: 'ls' })).toBeUndefined()

  // With no rules the extension listens to nothing.
  const quiet: Handler[] = []
  install({ on: (_e: 'tool_call', h: Handler) => void quiet.push(h), registerMcpServer: () => {} }, {})
  expect(quiet).toEqual([])
})
