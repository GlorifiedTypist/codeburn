import { readdir, stat } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { homedir } from 'os'

import { FS_SCAN_CONCURRENCY, mapWithConcurrency, readSessionFile, readSessionLines } from '../fs-utils.js'
import { calculateCost, getModelCosts, getShortModelName } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import type { ProbeRoot, Provider, SessionSource, SessionParser, ParsedProviderCall } from './types.js'

// Grok Build (xAI's coding CLI) stores sessions under grok-home, which is
// $GROK_HOME or ~/.grok.
//
// Legacy CLI (1.x) writes one session per directory at
// <grok-home>/sessions/<url-encoded-cwd>/<uuid>/, holding summary.json,
// signals.json, and the ACP log updates.jsonl.
//
// Grok Build 2.0 (CLI 2.0.x, agent-host daemon) writes
// <grok-home>/agent-host/sessions/<uuid>/ instead. Each dir holds usage.json
// (session totals plus per-turn modelUsage), meta.json (title, workspacePaths),
// grok-session-model (plain-text model id), and session.sqlite (unread).
// Sessions without usage.json are skipped. Turns whose token fields are all
// zero are skipped. Each remaining turn emits one call per model in
// turns[].modelUsage, timestamped at endedAt, so today/week/month aggregation
// can bucket by the turn's own day.
//
// Both layouts are discovered. A session id present in agent-host wins over
// the same id in the legacy tree or in logs/unified.jsonl.
//
// Token semantics match the existing Grok authoritative path: inputTokens
// includes cachedReadTokens (and cacheCreationTokens), so uncached input is
// inputTokens - cachedReadTokens - cacheCreationTokens, clamped at 0 per
// record. reasoningTokens is a subset of outputTokens; the parser emits
// exclusive output plus reasoning so billableOutputTokens() reconstructs the
// reported output and cost prices that output once.
//
// Newer Grok CLI 1.x versions append a `turn_completed` update with provider-recorded
// input/output/cache/reasoning usage. That record is authoritative: cached reads
// are part of input, and reasoning is a subset of output. Cache creation is
// treated as another input subset by analogy because the record exposes no
// separate fresh-input field; any per-record violation is clamped before pricing.
// Older sessions only carry
// `signals.json.contextTokensUsed` and the running `_meta.totalTokens` curve; for
// those we retain the old compaction-aware estimate and mark its cost estimated.
// `costUsdTicks` is deliberately ignored because its scale is not documented.
//
// <grok-home>/logs/unified.jsonl outlives the session dirs and logs every
// inference as `shell.turn.inference_done` (prompt_tokens includes
// cached_prompt_tokens, completion_tokens includes reasoning_tokens). A session
// with records there is read from the log, one call per request so the
// long-context tier applies per request; its session dir is then skipped. Session
// dirs only count for sessions the log no longer holds (rotated or truncated).
// Agent-host usage.json wins over the log for the same session id.

const toolNameMap: Record<string, string> = {
  bash: 'Bash',
  run_terminal_command: 'Bash',
  read_file: 'Read',
  read: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  edit: 'Edit',
  list_dir: 'Glob',
  glob: 'Glob',
  grep: 'Grep',
  search: 'WebSearch',
  web_search: 'WebSearch',
  fetch: 'WebFetch',
  task: 'Agent',
  search_replace: 'Edit',
  todo_write: 'TodoWrite',
  spawn_subagent: 'Agent',
}

function defaultGrokHome(): string {
  return process.env['GROK_HOME'] ?? join(homedir(), '.grok')
}

function defaultSessionsDir(): string {
  return join(defaultGrokHome(), 'sessions')
}

type GrokSummary = {
  info?: { id?: string; cwd?: string }
  created_at?: string
  updated_at?: string
  last_active_at?: string
  current_model_id?: string
  session_summary?: string
  generated_title?: string
}

type GrokSignals = {
  primaryModelId?: string
  modelsUsed?: string[]
  toolsUsed?: string[]
}

async function readJson<T>(path: string): Promise<T | null> {
  const content = await readSessionFile(path)
  if (content === null) return null
  try {
    return JSON.parse(content) as T
  } catch {
    return null
  }
}

function safeDecode(name: string): string {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

// updates.jsonl is one ACP JSON-RPC notification per line. Streamed chunks carry
// params._meta.{totalTokens, promptId}; completed turns carry snake_case
// params.update.{prompt_id, usage}.
type GrokUpdate = {
  params?: {
    _meta?: { totalTokens?: unknown; promptId?: unknown }
    update?: {
      sessionUpdate?: unknown
      prompt_id?: unknown
      usage?: unknown
      title?: unknown
      rawInput?: { command?: unknown; subagent_type?: unknown }
    }
  }
}

type GrokUsageValues = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  reasoningTokens: number
}

type GrokAuthoritativeUsage = GrokUsageValues & {
  modelUsage: Map<string, GrokUsageValues>
}

type GrokTokenTotals = {
  input: number
  cacheRead: number
  output: number
  cacheCreation: number
  reasoning: number
}

function emptyTokenTotals(): GrokTokenTotals {
  return { input: 0, cacheRead: 0, output: 0, cacheCreation: 0, reasoning: 0 }
}

const authoritativeTokenFields = [
  'inputTokens',
  'outputTokens',
  'cachedReadTokens',
  'cacheCreationTokens',
  'reasoningTokens',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// JSONL is third-party input. Keep the check local to this provider so bad
// usage fields become absent rather than leaking NaN, negative tokens, or a
// throwing arithmetic operation into the session aggregate.
function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  // Token counts this large are not meaningful in a session and can overflow
  // when summed or priced. Capping preserves the non-negative finite invariant.
  return Math.min(value, Number.MAX_SAFE_INTEGER)
}

function addTokenCounts(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right)
}

function readUsageNumber(usage: Record<string, unknown>, field: string): number | undefined {
  return finiteNonNegative(usage[field])
}

function readModelUsage(usage: Record<string, unknown>): Map<string, GrokUsageValues> {
  const modelUsage = usage['modelUsage']
  const result = new Map<string, GrokUsageValues>()
  if (!isRecord(modelUsage)) return result

  for (const [modelId, rawModelUsage] of Object.entries(modelUsage)) {
    if (!modelId || !isRecord(rawModelUsage)) continue
    const values = authoritativeTokenFields.map((field) => finiteNonNegative(rawModelUsage[field]))
    if (!values.some((value) => value !== undefined)) continue
    result.set(modelId, {
      inputTokens: values[0] ?? 0,
      outputTokens: values[1] ?? 0,
      cacheReadTokens: values[2] ?? 0,
      cacheCreationTokens: values[3] ?? 0,
      reasoningTokens: values[4] ?? 0,
    })
  }
  return result
}

function parseAuthoritativeUsage(raw: unknown): GrokAuthoritativeUsage | null {
  if (!isRecord(raw)) return null

  const values = authoritativeTokenFields.map((field) => readUsageNumber(raw, field))
  const modelUsage = readModelUsage(raw)
  return {
    inputTokens: values[0] ?? 0,
    outputTokens: values[1] ?? 0,
    cacheReadTokens: values[2] ?? 0,
    cacheCreationTokens: values[3] ?? 0,
    reasoningTokens: values[4] ?? 0,
    modelUsage,
  }
}

function chooseAuthoritativeModel(modelIds: string[], existingModel: string): string {
  // modelUsage is the best attribution signal, but it may contain a newer
  // provider id that this checkout cannot price yet (for example
  // `grok-4.6-build`). Prefer an actual model id when it prices; otherwise keep
  // the existing summary/signals id when that one prices, avoiding a truthful
  // but $0 row. If neither prices, retain the actual model id for attribution.
  const pricedActualModel = modelIds.find((modelId) => getModelCosts(modelId) !== null)
  if (pricedActualModel) return pricedActualModel
  if (getModelCosts(existingModel) !== null) return existingModel
  return modelIds[0] ?? existingModel
}

// Single pass over updates.jsonl: retain the old per-turn totalTokens estimate,
// the deduplicated authoritative turn records, and the real tool calls.
function parseUpdates(updates: string): {
  usage: GrokTokenTotals
  modelIds: string[]
  authoritative: boolean
  hasUncompletedTurn: boolean
  tools: string[]
  bashCommands: string[]
  subagentTypes: string[]
} {
  const turns = new Map<string, { first: number; last: number }>()
  const completedUsages = new Map<string, GrokAuthoritativeUsage>()
  const tools: string[] = []
  const bashCommands: string[] = []
  const subagentTypes: string[] = []
  // Compaction-aware fresh input: a large drop in totalTokens means the context
  // was compacted and rebuilt, so we sum each segment's peak rather than the
  // single global peak (which would lose everything before the last compaction).
  let prevTotal = -1
  let segmentPeak = 0
  let inputFresh = 0
  let completedWithoutPromptId = 0

  for (const line of updates.split('\n')) {
    if (!line.trim()) continue
    let params: GrokUpdate['params']
    try {
      params = (JSON.parse(line) as GrokUpdate).params
    } catch {
      continue
    }
    if (!params) continue

    const total = finiteNonNegative(params._meta?.totalTokens)
    if (total !== undefined) {
      if (prevTotal >= 0 && total < prevTotal * 0.5) {
        inputFresh = addTokenCounts(inputFresh, segmentPeak) // close the segment a compaction just ended
        segmentPeak = 0
      }
      if (total > segmentPeak) segmentPeak = total
      prevTotal = total

      const promptId = typeof params._meta?.promptId === 'string' ? params._meta.promptId : undefined
      if (promptId) {
        const turn = turns.get(promptId)
        if (!turn) turns.set(promptId, { first: total, last: total })
        else turn.last = total
      }
    }

    const update = params.update
    if (update?.sessionUpdate === 'turn_completed') {
      const usage = parseAuthoritativeUsage(update.usage)
      if (usage) {
        const promptId = typeof update.prompt_id === 'string' && update.prompt_id.length > 0
          ? update.prompt_id
          : `turn_completed:${completedWithoutPromptId++}`
        // Re-emitted turn_completed notifications are cumulative updates for
        // the same turn. Last write wins so they cannot double count.
        completedUsages.set(promptId, usage)
      }
    }

    if (update?.sessionUpdate === 'tool_call' && typeof update.title === 'string') {
      tools.push(toolNameMap[update.title] ?? update.title)
      if (update.title === 'run_terminal_command' && typeof update.rawInput?.command === 'string') {
        bashCommands.push(...extractBashCommands(update.rawInput.command))
      }
      if (update.title === 'spawn_subagent' && typeof update.rawInput?.subagent_type === 'string') {
        subagentTypes.push(update.rawInput.subagent_type)
      }
    }
  }

  inputFresh = addTokenCounts(inputFresh, segmentPeak) // close the final segment
  let sumFirst = 0
  let output = 0
  for (const { first, last } of turns.values()) {
    sumFirst = addTokenCounts(sumFirst, first)
    output = addTokenCounts(output, Math.max(0, last - first))
  }
  // Fresh input (summed segment peaks) is billed once; the rest of the per-turn
  // re-sends are cache reads (Grok caches them, even though it reports nothing).
  const estimated = {
    input: inputFresh,
    cacheRead: Math.max(0, sumFirst - inputFresh),
    output,
  }

  const usageTotals = emptyTokenTotals()
  const modelIds: string[] = []
  const seenModelIds = new Set<string>()
  for (const usage of completedUsages.values()) {
    addUsageToTotals(usageTotals, usage)
    for (const modelId of usage.modelUsage.keys()) {
      if (seenModelIds.has(modelId)) continue
      seenModelIds.add(modelId)
      modelIds.push(modelId)
    }
  }

  // Decide from the final, prompt-deduplicated records. A positive modelUsage
  // entry is attribution metadata only; it is not a substitute for the
  // top-level accounting fields. This also prevents a superseded positive
  // record from suppressing the streaming fallback.
  const hasPositiveCompletedUsage = [...completedUsages.values()].some(hasPositiveTopLevelUsage)
  if (!hasPositiveCompletedUsage || !hasPositiveTotals(usageTotals)) {
    // Older Grok CLI versions have no completed usage record. Keep the
    // heuristic only here; blending it into a real record would reintroduce the
    // large over-count this parser is fixing. A record that only has modelUsage,
    // or whose final deduplicated values are empty, is treated the same way.
    return {
      usage: { input: estimated.input, cacheRead: estimated.cacheRead, output: estimated.output, cacheCreation: 0, reasoning: 0 },
      modelIds: [],
      authoritative: false,
      hasUncompletedTurn: false,
      tools,
      bashCommands,
      subagentTypes,
    }
  }

  const hasUncompletedTurn = [...turns.keys()].some(promptId => !completedUsages.has(promptId))

  // calculateCost follows the cache-exclusive input convention used by the
  // other real-usage providers. Each record is decomposed before its totals
  // are added, so an inconsistent record cannot consume another record's fresh
  // input budget.
  return {
    usage: usageTotals,
    modelIds,
    authoritative: true,
    hasUncompletedTurn,
    tools,
    bashCommands,
    subagentTypes,
  }
}

function hasPositiveTopLevelUsage(usage: GrokAuthoritativeUsage): boolean {
  return usage.inputTokens > 0
    || usage.outputTokens > 0
    || usage.cacheReadTokens > 0
    || usage.cacheCreationTokens > 0
    || usage.reasoningTokens > 0
}

function addUsageToTotals(totals: GrokTokenTotals, usage: GrokUsageValues): void {
  // `cacheCreationTokens` is treated as an input subset by analogy. Clamp the
  // exclusive portion per record before summing the session. Reasoning is
  // reported inside outputTokens by Grok, so clamp it to that same record's
  // output before the session totals are accumulated.
  const reasoningTokens = Math.min(usage.reasoningTokens, usage.outputTokens)
  totals.input = addTokenCounts(
    totals.input,
    Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheCreationTokens),
  )
  totals.cacheRead = addTokenCounts(totals.cacheRead, usage.cacheReadTokens)
  totals.output = addTokenCounts(totals.output, usage.outputTokens)
  totals.cacheCreation = addTokenCounts(totals.cacheCreation, usage.cacheCreationTokens)
  totals.reasoning = addTokenCounts(totals.reasoning, reasoningTokens)
}

function hasPositiveTotals(totals: GrokTokenTotals): boolean {
  return totals.input > 0
    || totals.cacheRead > 0
    || totals.output > 0
    || totals.cacheCreation > 0
    || totals.reasoning > 0
}

type GrokAgentHostMeta = {
  sessionId?: unknown
  title?: unknown
  workspacePaths?: unknown
  updatedAtMs?: unknown
  createdAtMs?: unknown
}

type GrokAgentHostUsage = {
  sessionId?: unknown
  updatedAt?: unknown
  session?: unknown
  turns?: unknown
}

function usageValuesFromRecord(raw: Record<string, unknown>): GrokUsageValues {
  return {
    inputTokens: finiteNonNegative(raw['inputTokens']) ?? 0,
    outputTokens: finiteNonNegative(raw['outputTokens']) ?? 0,
    cacheReadTokens: finiteNonNegative(raw['cachedReadTokens']) ?? 0,
    cacheCreationTokens: finiteNonNegative(raw['cacheCreationTokens']) ?? 0,
    reasoningTokens: finiteNonNegative(raw['reasoningTokens']) ?? 0,
  }
}

function isZeroUsage(usage: GrokUsageValues): boolean {
  return usage.inputTokens === 0
    && usage.outputTokens === 0
    && usage.cacheReadTokens === 0
    && usage.cacheCreationTokens === 0
    && usage.reasoningTokens === 0
}

function usableTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  return Number.isNaN(Date.parse(value)) ? undefined : value
}

function timestampFromMs(value: unknown): string | undefined {
  const ms = finiteNonNegative(value)
  if (ms === undefined) return undefined
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function firstWorkspacePath(meta: GrokAgentHostMeta | null): string | undefined {
  const paths = meta?.workspacePaths
  if (!Array.isArray(paths)) return undefined
  for (const path of paths) {
    if (typeof path === 'string' && path.length > 0) return path
  }
  return undefined
}

function recordedSessionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

async function readPlainModelId(path: string): Promise<string | undefined> {
  const content = await readSessionFile(path)
  if (content === null) return undefined
  const model = content.trim()
  return model.length > 0 ? model : undefined
}

function fallbackAgentHostModel(
  turn: Record<string, unknown>,
  session: Record<string, unknown> | null,
  fileModel: string | undefined,
): string {
  if (typeof turn['primaryModelId'] === 'string' && turn['primaryModelId'].length > 0) {
    return turn['primaryModelId']
  }
  if (fileModel) return fileModel
  if (session && typeof session['primaryModelId'] === 'string' && session['primaryModelId'].length > 0) {
    return session['primaryModelId']
  }
  return 'grok-build'
}

function emitAgentHostCall(opts: {
  source: SessionSource
  seenKeys: Set<string>
  sessionId: string
  turnKey: string
  model: string
  usage: GrokUsageValues
  timestamp: string
  userMessage: string
  project: string
  projectPath: string | undefined
  turnId: string
  costIsEstimated: boolean
}): ParsedProviderCall | null {
  const totals = emptyTokenTotals()
  addUsageToTotals(totals, opts.usage)
  if (!hasPositiveTotals(totals)) return null

  const deduplicationKey = `grok:agent-host:${opts.sessionId}:${opts.turnKey}:${opts.model}`
  if (opts.seenKeys.has(deduplicationKey)) return null
  opts.seenKeys.add(deduplicationKey)

  const reasoningTokens = totals.reasoning
  return {
    provider: opts.source.provider,
    model: opts.model,
    inputTokens: totals.input,
    outputTokens: totals.output - reasoningTokens,
    cacheCreationInputTokens: totals.cacheCreation,
    cacheReadInputTokens: totals.cacheRead,
    cachedInputTokens: totals.cacheRead,
    reasoningTokens,
    webSearchRequests: 0,
    costUSD: calculateCost(
      opts.model,
      totals.input,
      totals.output,
      totals.cacheCreation,
      totals.cacheRead,
      0,
    ),
    costIsEstimated: opts.costIsEstimated,
    tools: [],
    bashCommands: [],
    timestamp: opts.timestamp,
    speed: 'standard',
    deduplicationKey,
    userMessage: opts.userMessage,
    sessionId: opts.sessionId,
    project: opts.project,
    projectPath: opts.projectPath,
    turnId: opts.turnId,
  }
}

function createAgentHostParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const dir = dirname(source.path)
      const usage = await readJson<GrokAgentHostUsage>(source.path)
      if (!usage) return

      const meta = await readJson<GrokAgentHostMeta>(join(dir, 'meta.json'))
      const fileModel = await readPlainModelId(join(dir, 'grok-session-model'))
      const sessionId = recordedSessionId(usage.sessionId)
        ?? recordedSessionId(meta?.sessionId)
        ?? basename(dir)
      const workspace = firstWorkspacePath(meta)
      const project = workspace ? basename(workspace) : (source.project || 'grok')
      const title = typeof meta?.title === 'string' ? meta.title : ''
      const session = isRecord(usage.session) ? usage.session : null
      const turns = Array.isArray(usage.turns) ? usage.turns : []
      const fallbackTimestamp = usableTimestamp(usage.updatedAt)
        ?? timestampFromMs(meta?.updatedAtMs)
        ?? timestampFromMs(meta?.createdAtMs)
        ?? ''

      let emitted = 0
      for (const [index, rawTurn] of turns.entries()) {
        if (!isRecord(rawTurn)) continue
        const turnUsage = usageValuesFromRecord(rawTurn)
        const modelUsage = readModelUsage(rawTurn)
        const turnHasModelUsage = [...modelUsage.values()].some(values => !isZeroUsage(values))
        if (isZeroUsage(turnUsage) && !turnHasModelUsage) continue

        const turnNumber = finiteNonNegative(rawTurn['turnNumber']) ?? index + 1
        const turnKey = recordedSessionId(rawTurn['turnId']) ?? `turn-${turnNumber}`
        const timestamp = usableTimestamp(rawTurn['endedAt']) ?? fallbackTimestamp
        const userMessage = emitted === 0 ? title : ''

        if (turnHasModelUsage) {
          for (const [modelId, values] of modelUsage) {
            if (isZeroUsage(values)) continue
            const call = emitAgentHostCall({
              source,
              seenKeys,
              sessionId,
              turnKey,
              model: modelId,
              usage: values,
              timestamp,
              userMessage: emitted === 0 ? title : '',
              project,
              projectPath: workspace,
              turnId: turnKey,
              costIsEstimated: false,
            })
            if (!call) continue
            emitted++
            yield call
          }
          continue
        }

        const model = fallbackAgentHostModel(rawTurn, session, fileModel)
        const call = emitAgentHostCall({
          source,
          seenKeys,
          sessionId,
          turnKey,
          model,
          usage: turnUsage,
          timestamp,
          userMessage,
          project,
          projectPath: workspace,
          turnId: turnKey,
          costIsEstimated: model === 'grok-build' && !fileModel && rawTurn['primaryModelId'] === undefined,
        })
        if (!call) continue
        emitted++
        yield call
      }
    },
  }
}

async function discoverAgentHostSessions(agentHostDir: string): Promise<{ sources: SessionSource[]; sessionIds: Set<string> }> {
  const sources: SessionSource[] = []
  const sessionIds = new Set<string>()

  let names: string[]
  try {
    names = await readdir(agentHostDir)
  } catch {
    return { sources, sessionIds }
  }

  const sessions = await mapWithConcurrency(names, FS_SCAN_CONCURRENCY, async name => {
    const sessionPath = join(agentHostDir, name)
    const sessionStat = await stat(sessionPath).catch(() => null)
    if (!sessionStat?.isDirectory()) return null
    const usagePath = join(sessionPath, 'usage.json')
    const usageStat = await stat(usagePath).catch(() => null)
    if (!usageStat?.isFile()) return null

    const usage = await readJson<GrokAgentHostUsage>(usagePath)
    const meta = await readJson<GrokAgentHostMeta>(join(sessionPath, 'meta.json'))
    const workspace = firstWorkspacePath(meta)
    const ids = [name, recordedSessionId(usage?.sessionId), recordedSessionId(meta?.sessionId)]
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    return {
      source: {
        path: usagePath,
        project: workspace ? basename(workspace) : 'grok',
        provider: 'grok',
      } as SessionSource,
      ids,
    }
  })

  for (const session of sessions) {
    if (!session) continue
    sources.push(session.source)
    for (const id of session.ids) sessionIds.add(id)
  }
  return { sources, sessionIds }
}

function createParser(source: SessionSource, seenKeys: Set<string>, unifiedLogPath: string, agentHostIds: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const dir = dirname(source.path)
      const summary = await readJson<GrokSummary>(join(dir, 'summary.json'))
      if (!summary) return
      const sessionId = summary.info?.id ?? basename(dir)
      if (agentHostIds.has(sessionId) || agentHostIds.has(basename(dir))) return
      const logged = await loggedSessionIds(unifiedLogPath)
      if (logged.has(sessionId) || logged.has(basename(dir))) return
      const updates = await readSessionFile(source.path)
      if (updates === null) return

      const signals = await readJson<GrokSignals>(join(dir, 'signals.json'))
      const existingModel =
        summary.current_model_id ?? signals?.primaryModelId ?? signals?.modelsUsed?.[0] ?? 'grok-build'
      const parsed = parseUpdates(updates)
      if (!hasPositiveTotals(parsed.usage)) return

      const timestamp = summary.updated_at ?? summary.last_active_at ?? summary.created_at ?? ''

      // Multi-model attribution is deliberately out of scope: modelUsage may
      // help choose a priced attribution id, but top-level totals remain the
      // accounting source and one session uses one model's rate.
      const model = parsed.authoritative ? chooseAuthoritativeModel(parsed.modelIds, existingModel) : existingModel

      const baseDedupKey = `${source.provider}:${dir}:${timestamp}:${sessionId}`
      if (seenKeys.has(baseDedupKey)) return
      seenKeys.add(baseDedupKey)

      // `addUsageToTotals` clamps reasoning per authoritative record before
      // summing, so the aggregate preserves this identity as well.
      const reasoningTokens = parsed.usage.reasoning
      yield {
        provider: source.provider,
        model,
        inputTokens: parsed.usage.input,
        // Grok reports reasoning INSIDE outputTokens, but the repo contract is
        // the opposite: ParsedProviderCall.reasoningTokens is exclusive of
        // outputTokens. Downstream consumers reconstitute the billable total
        // through billableOutputTokens() (models.ts): it adds reasoning back on
        // top for grok and every other provider, except the
        // REASONING_INCLUDED_IN_OUTPUT set (claude, codex) whose reasoning is
        // already inside output_tokens and must not be added again.
        // tests/providers/kiro.test.ts states the exclusive contract outright.
        // So split it here rather than special-casing grok in every downstream
        // site: subtracting reasoning makes `output + reasoning` reconstruct
        // exactly the number Grok reported.
        outputTokens: parsed.usage.output - reasoningTokens,
        cacheCreationInputTokens: parsed.usage.cacheCreation,
        cacheReadInputTokens: parsed.usage.cacheRead,
        cachedInputTokens: parsed.usage.cacheRead,
        reasoningTokens,
        webSearchRequests: 0,
        // Authoritative token counts are measured even though CodeBurn applies
        // its own pricing table; only the legacy context-curve path is an
        // estimate. The full provider output is priced once here, which is
        // what the downstream `output + reasoning` recompute reproduces.
        costUSD: calculateCost(
          model,
          parsed.usage.input,
          parsed.usage.output,
          parsed.usage.cacheCreation,
          parsed.usage.cacheRead,
          0,
        ),
        costIsEstimated: !parsed.authoritative || parsed.hasUncompletedTurn,
        tools: parsed.tools,
        bashCommands: parsed.bashCommands,
        subagentTypes: parsed.subagentTypes,
        timestamp,
        speed: 'standard',
        deduplicationKey: baseDedupKey,
        userMessage: summary.session_summary ?? summary.generated_title ?? '',
        sessionId,
        project: source.project,
        projectPath: summary.info?.cwd,
      }
    },
  }
}

type UnifiedLogLine = {
  msg?: unknown
  sid?: unknown
  pid?: unknown
  ts?: unknown
  ctx?: Record<string, unknown>
}

function inferenceUsage(record: UnifiedLogLine): { sid: string; ts: string; prompt: number; cached: number; completion: number; reasoning: number } | null {
  const { sid, ts, ctx } = record
  if (record.msg !== 'shell.turn.inference_done' || typeof sid !== 'string' || !sid || typeof ts !== 'string' || !isRecord(ctx)) return null
  const prompt = finiteNonNegative(ctx['prompt_tokens'])
  const completion = finiteNonNegative(ctx['completion_tokens'])
  if (prompt === undefined || completion === undefined || (prompt === 0 && completion === 0)) return null
  return {
    sid,
    ts,
    prompt,
    cached: Math.min(finiteNonNegative(ctx['cached_prompt_tokens']) ?? 0, prompt),
    completion,
    reasoning: Math.min(finiteNonNegative(ctx['reasoning_tokens']) ?? 0, completion),
  }
}

let loggedSessions: { key: string; sids: Promise<Set<string>> } | undefined

async function readLoggedSessionIds(path: string): Promise<Set<string>> {
  const sids = new Set<string>()
  for await (const line of readSessionLines(path)) {
    if (!line.includes('shell.turn.inference_done')) continue
    try {
      const usage = inferenceUsage(JSON.parse(line) as UnifiedLogLine)
      if (usage) sids.add(usage.sid)
    } catch {
      continue
    }
  }
  return sids
}

// Every session dir asks; read the log once per version of it.
async function loggedSessionIds(path: string): Promise<Set<string>> {
  const st = await stat(path).catch(() => null)
  if (!st) return new Set()
  const key = `${path}:${st.size}:${st.mtimeMs}`
  if (loggedSessions?.key !== key) loggedSessions = { key, sids: readLoggedSessionIds(path) }
  return loggedSessions.sids
}

// createParser skips a session dir the log holds; its summary, tools and
// commands ride on that session's first logged call instead.
async function readSessionDirInfo(dir: string | undefined) {
  const summary = dir ? await readJson<GrokSummary>(join(dir, 'summary.json')) : null
  const updates = dir ? await readSessionFile(join(dir, 'updates.jsonl')) : null
  const parsed = updates === null ? null : parseUpdates(updates)
  return {
    model: summary?.current_model_id,
    cwd: summary?.info?.cwd,
    userMessage: summary?.session_summary ?? summary?.generated_title ?? '',
    tools: parsed?.tools ?? [],
    bashCommands: parsed?.bashCommands ?? [],
    subagentTypes: parsed?.subagentTypes ?? [],
  }
}

function createUnifiedLogParser(source: SessionSource, seenKeys: Set<string>, sessionsDir: string, agentHostIds: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const models = new Map<string, string>()
      const pidModels = new Map<unknown, string>()
      const cwds = new Map<string, string>()
      const sessionDirs = new Map((await discoverSessions(sessionsDir)).map(s => [basename(dirname(s.path)), dirname(s.path)]))
      const dirInfo = new Map<string, Awaited<ReturnType<typeof readSessionDirInfo>>>()

      for await (const line of readSessionLines(source.path)) {
        let record: UnifiedLogLine
        try {
          record = JSON.parse(line) as UnifiedLogLine
        } catch {
          continue
        }
        const sid = record.sid
        const ctx = record.ctx
        if (!isRecord(ctx)) continue
        // A process announces its model before a session that predates the log
        // file's first line can name one.
        if (record.msg === 'model catalog: notifying clients' && typeof ctx['current_model_id'] === 'string') {
          pidModels.set(record.pid, ctx['current_model_id'])
          continue
        }
        if (typeof sid !== 'string' || !sid) continue

        if (record.msg === 'model changed' && typeof ctx['model'] === 'string') {
          models.set(sid, ctx['model'])
          continue
        }
        if (record.msg === 'session created' && typeof ctx['cwd'] === 'string') {
          cwds.set(sid, ctx['cwd'])
          continue
        }
        const usage = inferenceUsage(record)
        if (!usage) continue
        if (agentHostIds.has(usage.sid)) continue
        const { prompt, cached, completion, reasoning } = usage

        const deduplicationKey = `grok:unified:${sid}:${usage.ts}:${String(ctx['loop_index'] ?? 1)}`
        if (seenKeys.has(deduplicationKey)) continue
        seenKeys.add(deduplicationKey)

        let info = dirInfo.get(sid)
        const first = !info
        if (!info) {
          info = await readSessionDirInfo(sessionDirs.get(sid))
          dirInfo.set(sid, info)
        }
        const namedModel = models.get(sid) ?? pidModels.get(record.pid) ?? info.model
        const model = namedModel ?? 'grok-build'
        const cwd = cwds.get(sid) ?? info.cwd
        yield {
          provider: source.provider,
          model,
          inputTokens: prompt - cached,
          outputTokens: completion - reasoning,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: cached,
          cachedInputTokens: cached,
          reasoningTokens: reasoning,
          webSearchRequests: 0,
          costUSD: calculateCost(model, prompt - cached, completion, 0, cached, 0),
          costIsEstimated: namedModel === undefined,
          tools: first ? info.tools : [],
          bashCommands: first ? info.bashCommands : [],
          subagentTypes: first ? info.subagentTypes : [],
          timestamp: usage.ts,
          speed: 'standard',
          deduplicationKey,
          userMessage: first ? info.userMessage : '',
          sessionId: sid,
          project: cwd ? basename(cwd) : source.project,
          projectPath: cwd,
        }
      }
    },
  }
}

async function discoverSessions(sessionsDir: string, skipIds?: Set<string>): Promise<SessionSource[]> {
  const sources: SessionSource[] = []

  let cwdDirs: string[]
  try {
    cwdDirs = await readdir(sessionsDir)
  } catch {
    return sources
  }

  // Fanned out per level (the tree is one summary.json read per session); the
  // per-level results are re-concatenated in readdir order so the emitted
  // source order matches the serial walk exactly.
  const cwds = (await mapWithConcurrency(cwdDirs, FS_SCAN_CONCURRENCY, async cwdName => {
    const cwdPath = join(sessionsDir, cwdName)
    const cwdStat = await stat(cwdPath).catch(() => null)
    if (!cwdStat?.isDirectory()) return []
    const sessionDirs = await readdir(cwdPath).catch(() => null)
    if (!sessionDirs) return []
    return sessionDirs.map(sessionName => ({ cwdName, sessionPath: join(cwdPath, sessionName) }))
  })).flat()

  const sessions = await mapWithConcurrency(cwds, FS_SCAN_CONCURRENCY, async ({ cwdName, sessionPath }) => {
    const sessionStat = await stat(sessionPath).catch(() => null)
    if (!sessionStat?.isDirectory()) return null
    const summary = await readJson<GrokSummary>(join(sessionPath, 'summary.json'))
    if (!summary) return null
    const sessionId = summary.info?.id ?? basename(sessionPath)
    if (skipIds?.has(sessionId) || skipIds?.has(basename(sessionPath))) return null
    const cwd = summary.info?.cwd ?? safeDecode(cwdName)
    return { path: join(sessionPath, 'updates.jsonl'), project: basename(cwd), provider: 'grok' } as SessionSource
  })

  for (const source of sessions) if (source) sources.push(source)

  return sources
}

export function createGrokProvider(sessionsDir?: string): Provider {
  const dir = sessionsDir ?? defaultSessionsDir()
  const grokHome = dirname(dir)
  const unifiedLogPath = join(grokHome, 'logs', 'unified.jsonl')
  const agentHostDir = join(grokHome, 'agent-host', 'sessions')
  let agentHostIds = new Set<string>()

  return {
    name: 'grok',
    displayName: 'Grok Build',

    async probeRoots(): Promise<ProbeRoot[]> {
      return [
        { path: dir, label: 'sessions' },
        { path: agentHostDir, label: 'agent-host sessions' },
        { path: unifiedLogPath, label: 'unified log' },
      ]
    },

    modelDisplayName(model: string): string {
      if (model.startsWith('grok-build')) return 'Grok Build'
      return getShortModelName(model)
    },

    toolDisplayName(rawTool: string): string {
      return toolNameMap[rawTool] ?? rawTool
    },

    async discoverSessions(): Promise<SessionSource[]> {
      const agentHost = await discoverAgentHostSessions(agentHostDir)
      agentHostIds = agentHost.sessionIds
      const sources = [...agentHost.sources, ...await discoverSessions(dir, agentHostIds)]
      if (await stat(unifiedLogPath).catch(() => null)) {
        sources.push({ path: unifiedLogPath, project: 'grok', provider: 'grok' })
      }
      return sources
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      if (source.path === unifiedLogPath) return createUnifiedLogParser(source, seenKeys, dir, agentHostIds)
      if (basename(source.path) === 'usage.json') return createAgentHostParser(source, seenKeys)
      return createParser(source, seenKeys, unifiedLogPath, agentHostIds)
    },
  }
}

export const grok = createGrokProvider()
