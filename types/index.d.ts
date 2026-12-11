/** A pi model reference: provider, model id and an optional thinking level. */
export type PiModel = {
  provider: string
  model: string
  thinking?: string
}

/**
 * A pi agent type from before agent files: kept only so profiles stored by an
 * earlier version can be moved to `~/.claude/agents/<name>.md`.
 */
export type PiProfile = {
  name: string
  model: PiModel
  readOnly: boolean
  description?: string
}

/** What the plugin keeps across sessions (in `$.store`) and mirrors in state. */
export type PiSettings = {
  /** The model `pi:agent` and `pi:explore` use; unset means pi's own default. */
  defaultModel?: PiModel
  /** Claude's Agent `model` aliases mapped onto pi models. */
  tiers: Partial<Record<'haiku' | 'sonnet' | 'opus' | 'fable', PiModel>>
  /** Profiles stored by an earlier version; moved to agent files at session start. */
  profiles: PiProfile[]
  /**
   * Models a stalled or failing run moves to, in order, from its second retry
   * on (the first retry keeps the model). Empty or unset: no fallback.
   */
  fallbacks?: PiModel[]
}

/** One tool call a pi run made, as the live row shows it. */
export type PiStep = {
  tool: string
  summary: string
  isDone: boolean
  isError: boolean
}

/** A git worktree the engine made for one pi agent, as `$.vcs.isolate` answered it. */
export type PiWorktree = {
  /** The copy's folder. */
  path: string
  /** The name it was isolated under: the agent's id. */
  name: string
  vcs: string
  branch?: string
  /** The commit the copy started from. */
  revision?: string
}

/** What pi models have spent: runs, tokens and US dollars by `provider/model`. */
export type PiSpend = Record<string, { runs: number; tokens: number; cost: number }>

/**
 * The live view of one pi subagent run, keyed by the Agent call's tool_use_id
 * (a follow-up's by the agent's id and its run number).
 */
export type PiRun = {
  /** The agent the run belongs to: what `/pi runs stop` and SendMessage take. */
  agentId: string
  /** Whether it reports back with a task notification and no Agent row shows it. */
  isBackground: boolean
  /** The worktree it works in, when it is isolated. */
  worktree?: string
  agentType: string
  description: string
  model: string
  startedAt: number
  endedAt?: number
  /** When the bridge last redrew the row (at least every second while running). */
  updatedAt?: number
  status: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted'
  /** The run's cost cap in US dollars, when it has one. */
  costCapUsd?: number
  steps: PiStep[]
  toolCount: number
  tokens: number
  cost: number
  tail: string
  error?: string
  /** Set while the run recovers from a stall, e.g. "stalled · retry 1/2". */
  notice?: string
}

/** What one pi subagent run is asked to do and on what. */
export type RunPlan = {
  agentType: string
  model?: PiModel
  /** Whether the run can change nothing; adds the read-only brief. */
  readOnly: boolean
  /** pi's tool allowlist (`--tools`); undefined: pi's defaults; empty: no tools. */
  tools?: string[]
  /** pi's tool denylist (`--exclude-tools`). */
  excludeTools?: string[]
  /** Whether pi's MCP servers connect (`--no-mcp` when false). */
  mcp?: boolean
  /** The agent's own instructions, appended after the subagent brief. */
  prompt?: string
  /** Leave out AGENTS.md / CLAUDE.md (`--no-context-files`). */
  noContextFiles?: boolean
  /** Stop the run after this many model turns, keeping what it has. */
  maxTurns?: number
  /** Lines the bridge appends to the report (fields pi did not apply). */
  notes?: string[]
  /** The MCP servers the agent file names; unset: every server Claude Code shares with pi runs. */
  mcpServers?: string[]
}

/**
 * A pi agent the session can still talk to. Its pi session is kept after the
 * run ends, so a SendMessage to its id continues the same conversation.
 */
export type PiThread = {
  agentId: string
  agentType: string
  /** The Agent call's `name`, which SendMessage may address it by. */
  name?: string
  description: string
  /** How its runs are planned; a follow-up runs under the same plan. */
  plan: RunPlan
  /** The fallback models its runs may move to, as set when it started. */
  fallbacks?: PiModel[]
  /** The folder its pi sessions live in. */
  sessionDir: string
  /** The folder pi runs in, when it is not the session's: inside the agent's worktree. */
  cwd?: string
  /** The worktree the agent works in, when it is isolated. */
  worktree?: PiWorktree
  /** The pi session that holds the conversation so far; unset until a run wrote one. */
  sessionId?: string
  /** Where a background run or a follow-up writes its progress. */
  outputFile: string
  /**
   * `running`: a pi process is at work; `idle`: the last run answered;
   * `interrupted`: the person stopped it (Esc); `failed`: it ended in an error.
   */
  status: 'running' | 'idle' | 'interrupted' | 'failed'
  /** Which load of the plugin runs it; a reload leaves a running agent without its pi process. */
  runner?: string
  /** What the model has yet to be told about it: the report of a run the person interrupted. */
  untold?: string
  /** Messages sent while a run was going, delivered together once it ends. */
  queue: string[]
  /** Runs so far: the Agent call, then one per follow-up. */
  runs: number
  updatedAt: number
}

/** What the bridge learned about the pi executable when the session started. */
export type PiHost = {
  agentExposesBackground?: boolean
  /** The version `pi --version` printed; unset when pi did not run. */
  piVersion?: string
}

/** A pi agent from a Claude Code agent file (`model: pi:…`), as `/pi` lists it. */
export type PiAgentSummary = {
  name: string
  model: PiModel
  scope: 'project' | 'user'
  path: string
  readOnly: boolean
  /** Fields pi does not apply, and other things worth knowing about the file. */
  warnings: string[]
}

/** A row of `pi --list-models`. */
export type PiModelRow = {
  provider: string
  model: string
  context: string
  thinking: boolean
}

/** The model picker pane's own state. */
export type PiPicker = {
  filter: string
  thinking: string
  target: string
  models: PiModelRow[]
  isLoading: boolean
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    pi: {
      settings: Shaped<PiSettings>
      runs: Shaped<Record<string, PiRun>>
      picker: Shaped<PiPicker>
      host: Shaped<PiHost>
      agents: Shaped<{ list: PiAgentSummary[] }>
      offers: Shaped<Record<string, string>>
      threads: Shaped<Record<string, PiThread>>
      spend: Shaped<{ session: PiSpend; allTime: PiSpend }>
    }
  }
}
