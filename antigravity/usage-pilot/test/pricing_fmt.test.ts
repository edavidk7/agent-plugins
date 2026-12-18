import assert from 'node:assert/strict'
import test from 'node:test'
import { computeCacheStatus } from '../scripts/cache.ts'
import { defaultConfig } from '../scripts/config.ts'
import { durSeconds, pct, sparkline, tok, usd } from '../scripts/fmt.ts'
import { cacheSavingsOf, coldRestartCost, costOf, modelDisplayName, ratesFor } from '../scripts/pricing.ts'
import type { FileAggregate } from '../scripts/types.ts'

test('pricing computes Gemini 4 Neon, long-context tier, and Claude 5.5 costs accurately', () => {
  const neon = costOf(
    { inputTokens: 10_000, cacheReadTokens: 50_000, outputTokens: 2_000 },
    'gemini-4-neon-high',
  )
  // (10k * 2.5 + 50k * 0.25 + 2k * 15) / 1e6 = (25000 + 12500 + 30000) / 1e6 = 0.0675
  assert.ok(Math.abs(neon - 0.0675) < 1e-6, `expected 0.0675, got ${neon}`)

  const neonLong = costOf(
    { inputTokens: 10_000, cacheReadTokens: 250_000, outputTokens: 1_000 },
    'gemini-4-neon-high',
  )
  // >200k multiplier = 2x
  const expectedLong = ((10_000 * 2.5 + 250_000 * 0.25 + 1_000 * 15) * 2) / 1_000_000
  assert.ok(Math.abs(neonLong - expectedLong) < 1e-6)

  const opus = costOf(
    { inputTokens: 10_000, cacheReadTokens: 100_000, outputTokens: 1_000, cacheWriteTokens: 20_000 },
    'claude-opus-5-5-high',
    '5m',
  )
  // (10k * 4 + 100k * 0.2 + 20k * 5 + 1k * 20) / 1e6 = (40k + 20k + 100k + 20k) / 1e6 = 0.18
  assert.ok(Math.abs(opus - 0.18) < 1e-6, `expected 0.18, got ${opus}`)

  const saved = cacheSavingsOf(
    { inputTokens: 5_000, cacheReadTokens: 100_000, outputTokens: 500 },
    'gemini-4-neon-high',
  )
  // 100k * (2.5 - 0.25) / 1e6 = 0.225
  assert.ok(Math.abs(saved - 0.225) < 1e-6)

  assert.equal(modelDisplayName('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)')
  assert.equal(ratesFor('gemini-4-neon-high', { 'gemini-4-neon': { input: 5.0 } }).rates.input, 5.0)
})

test('formatting helpers handle tokens, currency, durations, and sparklines', () => {
  assert.equal(tok(950), '950')
  assert.equal(tok(1_450), '1.4k')
  assert.equal(tok(42_100), '42k')
  assert.equal(tok(1_250_000), '1.3M')
  assert.equal(usd(0), '$0.00')
  assert.equal(usd(0.002), '<$0.01')
  assert.equal(usd(1.428), '$1.43')
  assert.equal(pct(0.842), '84%')
  assert.equal(durSeconds(45), '45s')
  assert.equal(durSeconds(185), '3m 5s')
  assert.equal(durSeconds(17_700), '4h 55m')
  assert.equal(durSeconds(511_200), '5d 22h')
  assert.equal(sparkline([0, 1, 2, 4]).length, 4)
  assert.equal(sparkline([0, 0, 0]), '···')
})

test('cache warmth transitions cleanly from hot -> cooling -> cold', () => {
  const cfg = defaultConfig()
  cfg.cacheTtl = '5m'
  cfg.coolingWarnSeconds = 90
  const baseTs = 1_700_000_000_000
  const agg: FileAggregate = {
    conversationId: 'c1',
    surface: 'cli',
    title: 'Test',
    cwd: '/tmp',
    isSubagent: false,
    size: 100,
    mtimeMs: baseTs,
    offset: 100,
    tailHash: 'abc',
    seenSteps: [1, 2],
    firstTs: baseTs - 60_000,
    lastTs: baseTs,
    lastModel: 'gemini-4-neon-high',
    lastContextTokens: 80_000,
    lastCacheReadTokens: 70_000,
    lastInputTokens: 10_000,
    lastOutputTokens: 500,
    totalRequests: 2,
    totalCostUsd: 0.1,
    models: ['gemini-4-neon-high'],
    rows: [[Math.floor(baseTs / 3_600_000), 0, 2, 20_000, 1_000, 70_000, 0, 100_000]],
  }

  const hot = computeCacheStatus(agg, cfg, baseTs + 60_000)
  assert.equal(hot.kind, 'hot')
  assert.equal(hot.remainingSeconds, 240)

  const cooling = computeCacheStatus(agg, cfg, baseTs + 250_000)
  assert.equal(cooling.kind, 'cooling')
  assert.equal(cooling.remainingSeconds, 50)

  const cold = computeCacheStatus(agg, cfg, baseTs + 420_000)
  assert.equal(cold.kind, 'cold')
  assert.equal(cold.coldForSeconds, 120)
  assert.ok(Math.abs(cold.coldRestartCostUsd - coldRestartCost(80_000, 'gemini-4-neon-high', '5m')) < 1e-9)
})
