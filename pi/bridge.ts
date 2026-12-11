// A pi extension the Claude Code plugin loads into the pi runs it starts
// (`pi -e <this file>`). It brings two things from Claude Code into pi:
//
// - the person's permission deny rules: a tool call that breaks one is blocked
//   before it runs, and the model is told which rule it was;
// - MCP servers configured in Claude Code, added for this run only.
//
// The plugin passes both as JSON in the PI_CLAUDE_BRIDGE environment
// variable. With nothing there the extension does nothing. It is not meant to
// be installed into pi by hand: on its own it has no config to apply.

import { BRIDGE_ENV, type BridgeConfig, blockedReason, deniedBy, parseRules, readBridgeConfig } from './rules'

/** The parts of pi's extension API used here. */
type PiApi = {
  on(
    event: 'tool_call',
    handler: (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: { cwd: string },
    ) => { block: true; reason: string } | undefined,
  ): void
  registerMcpServer(name: string, config: Record<string, unknown>): void
}

/**
 * Applies a config to a pi session: registers its MCP servers and blocks the
 * tool calls its deny rules forbid. Returns what could not be registered.
 */
export function install(pi: PiApi, config: BridgeConfig, home?: string): string[] {
  const problems: string[] = []
  for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
    try {
      pi.registerMcpServer(name, server)
    } catch (err) {
      problems.push(`MCP server ${name} was not added: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const rules = parseRules(config.deny ?? [])
  if (rules.length > 0) {
    pi.on('tool_call', (event, ctx) => {
      const rule = deniedBy(
        rules,
        { tool: event.toolName, input: event.input },
        { cwd: ctx.cwd, ...(home !== undefined ? { home } : {}), ...(config.root !== undefined ? { root: config.root } : {}) },
      )
      return rule === undefined ? undefined : { block: true, reason: blockedReason(rule) }
    })
  }
  return problems
}

// pi runs on Node; the plugin's own checks read this file without Node's types.
declare const process: { env: Record<string, string | undefined> } | undefined
declare const console: { error(message: string): void }

export default function (pi: PiApi): void {
  if (typeof process === 'undefined') return
  const problems = install(pi, readBridgeConfig(process.env[BRIDGE_ENV]), process.env.HOME)
  // stderr is where the plugin reads what went wrong with a run.
  for (const problem of problems) console.error(`claude-code bridge: ${problem}`)
}
