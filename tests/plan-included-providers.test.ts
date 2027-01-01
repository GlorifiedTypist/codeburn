// Plan-included providers (default: grok) keep tokens/calls/sessions but
// contribute $0 to cost; the list-price counterfactual stays in savingsUSD.
// Fixtures are synthetic Grok Build + DSH sessions on the same day.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildPeriodData } from '../src/usage-aggregator.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import {
  calculateCost,
  loadPricing,
  setModelAliases,
  setPlanIncludedProviders,
} from '../src/models.js'
import type { DateRange, ParsedApiCall } from '../src/types.js'

const FIXTURE_DAY = '2026-09-22'
const FIXTURE_MS = Date.parse(`${FIXTURE_DAY}T12:00:00.000Z`)

// Providers resolve their home directory when their singleton is created,
// before the test body runs. Point both at a temp root during hoisting.
const testRoot = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/codeburn-plan-included-${process.pid}-${Date.now()}`
  process.env['GROK_HOME'] = `${root}/grok`
  process.env['DSH_HOME'] = `${root}/dsh`
  return root
})
const GROK_HOME = path.join(testRoot, 'grok')
const DSH_HOME = path.join(testRoot, 'dsh')

function range(): DateRange {
  return {
    start: new Date(`${FIXTURE_DAY}T00:00:00.000Z`),
    end: new Date(`${FIXTURE_DAY}T23:59:59.999Z`),
  }
}

async function writeGrokSession(): Promise<void> {
  const cwd = '/tmp/grok-proof'
  const uuid = '019edf9c-0000-7000-8000-00000000a101'
  const dir = path.join(GROK_HOME, 'sessions', '%2Ftmp%2Fgrok-proof', uuid)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id: uuid, cwd },
    created_at: '2026-09-22T12:00:00.000Z',
    updated_at: '2026-09-22T12:05:00.000Z',
    current_model_id: 'grok-build',
    session_summary: 'plan-included fixture',
  }))
  await writeFile(path.join(dir, 'signals.json'), JSON.stringify({
    primaryModelId: 'grok-build',
    modelsUsed: ['grok-build'],
  }))
  // 2000 input (1000 cached, 100 cache-creation) + 500 output incl. 50 reasoning.
  const usage = {
    inputTokens: 2000,
    outputTokens: 500,
    cachedReadTokens: 1000,
    cacheCreationTokens: 100,
    reasoningTokens: 50,
    modelUsage: {
      'grok-build': {
        inputTokens: 2000,
        outputTokens: 500,
        cachedReadTokens: 1000,
        cacheCreationTokens: 100,
        reasoningTokens: 50,
      },
    },
  }
  await writeFile(path.join(dir, 'updates.jsonl'), JSON.stringify({
    method: 'session/update',
    params: {
      sessionId: uuid,
      update: { sessionUpdate: 'turn_completed', prompt_id: 'plan-turn', usage },
      _meta: { eventId: 'completed-0' },
    },
  }) + '\n')
}

async function writeDshSession(): Promise<void> {
  const dir = path.join(DSH_HOME, 'sessions', 'plan-proof', 'session-dsh-plan')
  await mkdir(dir, { recursive: true })
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 0,
      id: 'session-dsh-plan',
      createdAt: FIXTURE_MS,
      cwd: '/tmp/plan-proof',
      delegationDepth: 0,
    }),
    JSON.stringify({
      type: 'request/header',
      seq: 10,
      time: FIXTURE_MS,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
    }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 4,
      time: FIXTURE_MS + 1000,
      data: {
        turn: 1,
        step: 0,
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
      },
    }),
  ]
  await writeFile(path.join(dir, 'session.jsonl'), lines.join('\n') + '\n')
}

async function writeFixture(): Promise<void> {
  await rm(testRoot, { recursive: true, force: true })
  await writeGrokSession()
  await writeDshSession()
}

function allCalls(projects: Awaited<ReturnType<typeof parseAllSessions>>): ParsedApiCall[] {
  return projects.flatMap(p => p.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls)))
}

function tokenSum(calls: ParsedApiCall[]) {
  return calls.reduce((acc, call) => ({
    input: acc.input + call.usage.inputTokens,
    output: acc.output + call.usage.outputTokens,
    cacheRead: acc.cacheRead + call.usage.cacheReadInputTokens,
    cacheWrite: acc.cacheWrite + call.usage.cacheCreationInputTokens,
    reasoning: acc.reasoning + call.usage.reasoningTokens,
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
}

describe('plan-included providers', () => {
  beforeEach(async () => {
    clearSessionCache()
    process.env['GROK_HOME'] = GROK_HOME
    process.env['DSH_HOME'] = DSH_HOME
    setModelAliases({})
    setPlanIncludedProviders(undefined)
    await loadPricing()
    await writeFixture()
  })

  afterEach(async () => {
    delete process.env['CODEBURN_PLAN_INCLUDED']
    setPlanIncludedProviders(undefined)
    clearSessionCache()
    await rm(testRoot, { recursive: true, force: true })
  })

  it('keeps grok tokens/calls but moves its list price from cost to savingsUSD', async () => {
    // Baseline: old list-price behaviour.
    process.env['CODEBURN_PLAN_INCLUDED'] = ''
    clearSessionCache()
    const oldProjects = await parseAllSessions(range(), 'all')
    const oldCalls = allCalls(oldProjects)
    const oldGrok = oldCalls.filter(c => c.provider === 'grok')
    const oldDsh = oldCalls.filter(c => c.provider === 'dsh')
    expect(oldGrok).toHaveLength(1)
    expect(oldDsh).toHaveLength(1)
    const oldGrokCost = oldGrok.reduce((s, c) => s + c.costUSD, 0)
    const oldDshCost = oldDsh.reduce((s, c) => s + c.costUSD, 0)
    const oldTokens = tokenSum(oldCalls)
    expect(oldGrokCost).toBeCloseTo(calculateCost('grok-build', 900, 500, 100, 1000, 0), 12)
    expect(oldDshCost).toBeGreaterThan(0)

    // Default: grok is plan-included.
    delete process.env['CODEBURN_PLAN_INCLUDED']
    clearSessionCache()
    const projects = await parseAllSessions(range(), 'all')
    const calls = allCalls(projects)
    const grok = calls.filter(c => c.provider === 'grok')
    const dsh = calls.filter(c => c.provider === 'dsh')
    expect(grok).toHaveLength(1)
    expect(dsh).toHaveLength(1)
    expect(grok[0]!.costUSD).toBe(0)
    expect(grok[0]!.planIncluded).toBe(true)
    expect(grok[0]!.savingsUSD).toBeCloseTo(oldGrokCost, 12)
    expect(dsh[0]!.costUSD).toBeCloseTo(oldDshCost, 12)
    expect(tokenSum(calls)).toEqual(oldTokens)
    expect(calls.reduce((s, c) => s + c.costUSD, 0)).toBeCloseTo(oldDshCost, 12)
    expect(projects.reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(oldDshCost, 12)
    expect(projects.reduce((s, p) => s + p.totalSavingsUSD, 0)).toBeCloseTo(oldGrokCost, 12)

    // Period / models / projects -> grok cost $0, its estimate kept separately.
    const period = buildPeriodData('Day', projects)
    expect(period.cost).toBeCloseTo(oldDshCost, 12)
    expect(period.savingsUSD).toBeCloseTo(oldGrokCost, 12)
    const grokModel = period.models.find(m => m.name === 'Grok Build')
    expect(grokModel?.cost).toBe(0)
    expect(grokModel?.savingsUSD).toBeCloseTo(oldGrokCost, 12)
    const grokProject = projects.find(p => p.project === 'grok-proof')
    expect(grokProject?.totalCostUSD).toBe(0)
    expect(grokProject?.totalSavingsUSD).toBeCloseTo(oldGrokCost, 12)

    // Daily rollup (the durable cache's source) excludes grok cost too.
    const day = aggregateProjectsIntoDays(projects).find(d => d.date === FIXTURE_DAY)
    expect(day).toBeDefined()
    expect(day!.cost).toBeCloseTo(oldDshCost, 12)
    expect(day!.savingsUSD).toBeCloseTo(oldGrokCost, 12)
    expect(day!.providers['grok']?.cost).toBe(0)
    expect(day!.providers['grok']?.inputTokens).toBe(900)
    expect(day!.providers['dsh']?.cost).toBeCloseTo(oldDshCost, 12)
  })

  it('honours CODEBURN_PLAN_INCLUDED over the config/default list', async () => {
    // Include dsh instead of grok: the env list replaces, not extends, config.
    process.env['CODEBURN_PLAN_INCLUDED'] = 'dsh'
    clearSessionCache()
    const projects = await parseAllSessions(range(), 'all')
    const calls = allCalls(projects)
    const grok = calls.find(c => c.provider === 'grok')!
    const dsh = calls.find(c => c.provider === 'dsh')!
    expect(grok.costUSD).toBeGreaterThan(0)
    expect(grok.savingsUSD ?? 0).toBe(0)
    expect(dsh.costUSD).toBe(0)
    expect(dsh.savingsUSD).toBeGreaterThan(0)
    expect(calls.reduce((s, c) => s + c.costUSD, 0)).toBeCloseTo(grok.costUSD, 12)

    // An empty env list restores the old list-price behaviour everywhere.
    process.env['CODEBURN_PLAN_INCLUDED'] = ''
    clearSessionCache()
    const restored = await parseAllSessions(range(), 'all')
    expect(allCalls(restored).reduce((s, c) => s + c.costUSD, 0))
      .toBeCloseTo(grok.costUSD + dsh.savingsUSD!, 12)
    expect(allCalls(restored).every(c => (c.savingsUSD ?? 0) === 0)).toBe(true)
  })

  it('restores list-price costing when the configured list is empty', async () => {
    setPlanIncludedProviders([])
    clearSessionCache()
    const projects = await parseAllSessions(range(), 'all')
    const calls = allCalls(projects)
    expect(calls.find(c => c.provider === 'grok')!.costUSD).toBeGreaterThan(0)
    expect(calls.every(c => (c.savingsUSD ?? 0) === 0)).toBe(true)
  })
})

describe('plan-included providers in CLI payloads', () => {
  it('zeroes grok in status, report and export while keeping its tokens', async () => {
    await writeFixture()
    const home = path.join(testRoot, 'cli-home')
    const cliEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GROK_HOME,
      DSH_HOME,
      CODEBURN_CACHE_DIR: path.join(home, '.cache', 'codeburn'),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
      CODEBURN_FX_NO_FETCH: '1',
      TZ: 'UTC',
    }
    delete cliEnv['CODEBURN_PLAN_INCLUDED']
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
      cwd: process.cwd(),
      env: cliEnv,
      encoding: 'utf-8',
      timeout: 60_000,
    })

    const status = run(['status', '--format', 'menubar-json', '--day', FIXTURE_DAY, '--no-optimize'])
    expect(status.status, `stderr: ${status.stderr}`).toBe(0)
    const payload = JSON.parse(status.stdout) as {
      current: {
        cost: number
        inputTokens: number
        providers: Record<string, number>
        localModelSavings: { totalUSD: number }
        topModels: Array<{ name: string; cost: number; savingsUSD: number }>
        topProjects: Array<{ name: string; cost: number; savingsUSD: number }>
      }
    }
    expect(payload.current.providers['grok build']).toBe(0)
    expect(payload.current.providers['deepseek harness']).toBeGreaterThan(0)
    expect(payload.current.cost).toBeCloseTo(payload.current.providers['deepseek harness']!, 10)
    // The menubar payload carries the list-price estimate through the existing
    // savings counterfactual (savingsUSD on calls/models); there is no separate
    // current.savingsUSD field.
    expect(payload.current.localModelSavings.totalUSD).toBeGreaterThan(0)
    expect(payload.current.inputTokens).toBe(900 + 1_000_000)
    expect(payload.current.topModels.find(m => m.name === 'Grok Build')?.cost).toBe(0)

    const report = run(['report', '--format', 'json', '--from', FIXTURE_DAY, '--to', FIXTURE_DAY])
    expect(report.status, `stderr: ${report.stderr}`).toBe(0)
    const reportJson = JSON.parse(report.stdout) as {
      overview: { cost: number; savings: number }
      models: Array<{ name: string; cost: number; savings: number }>
    }
    expect(reportJson.overview.cost).toBeCloseTo(payload.current.cost, 10)
    expect(reportJson.overview.savings).toBeCloseTo(payload.current.localModelSavings.totalUSD, 10)
    const reportGrok = reportJson.models.find(m => m.name === 'Grok Build')
    expect(reportGrok?.cost).toBe(0)
    expect(reportGrok?.savings).toBeGreaterThan(0)

    const exportPath = path.join(home, 'plan-export.json')
    const exported = run(['export', '--format', 'json', '--from', FIXTURE_DAY, '--to', FIXTURE_DAY, '--output', exportPath])
    expect(exported.status, `stderr: ${exported.stderr}`).toBe(0)
    const exportData = JSON.parse(await readFile(exportPath, 'utf-8')) as {
      summary: Array<Record<string, unknown>>
      periods: Array<{ models: Array<Record<string, unknown>> }>
      records: Array<Record<string, unknown>>
      projects: Array<Record<string, unknown>>
    }
    const records = exportData.records
    expect(records.find(r => r['provider'] === 'grok')?.['cost']).toBe(0)
    expect(Number(records.find(r => r['provider'] === 'grok')?.['savings'])).toBeGreaterThan(0)
    expect(records.find(r => r['provider'] === 'dsh')?.['cost']).toBeGreaterThan(0)
    const summary = exportData.summary[0]!
    const costKey = Object.keys(summary).find(key => key.startsWith('Cost ('))!
    expect(Number(summary[costKey])).toBeCloseTo(payload.current.cost, 2)
    const models = exportData.periods[0]!.models
    const grokRow = models.find(m => m['Model'] === 'Grok Build')
    expect(grokRow?.['Cost (USD)']).toBe(0)
    expect(exportData.projects.find(p => p['Project'] === '/tmp/grok-proof')?.['Cost (USD)']).toBe(0)
  }, 60_000)
})
