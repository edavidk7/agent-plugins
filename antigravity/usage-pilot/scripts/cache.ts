import { cacheSavingsOf, coldRestartCost } from './pricing.ts'
import type { CacheStatus, FileAggregate, PilotConfig } from './types.ts'

export function resolveCacheTtlSeconds(config: PilotConfig): number {
  if (config.cacheTtl === '1h') return 3600
  // Default (both '5m' and 'auto'): Gemini implicit prompt caching and standard Anthropic ephemeral caches are ~5m
  return 300
}

export function computeCacheStatus(
  session: FileAggregate | undefined,
  config: PilotConfig,
  nowMs = Date.now(),
): CacheStatus {
  const ttlSeconds = resolveCacheTtlSeconds(config)
  if (!session || session.lastTs <= 0 || session.lastContextTokens <= 0) {
    return {
      kind: 'empty',
      ttlSeconds,
      ageSeconds: 0,
      remainingSeconds: 0,
      coldForSeconds: 0,
      contextTokens: 0,
      coldRestartCostUsd: 0,
      sessionSavedUsd: 0,
      coldStartsPaidFor: 0,
      hitRate: 0,
      lastModel: '',
    }
  }

  const ttlFlag: '5m' | '1h' = ttlSeconds >= 3600 ? '1h' : '5m'
  const ageSeconds = Math.max(0, Math.floor((nowMs - session.lastTs) / 1000))
  const remainingSeconds = Math.max(0, ttlSeconds - ageSeconds)
  const coldForSeconds = Math.max(0, ageSeconds - ttlSeconds)
  const warnWindow = Math.min(ttlSeconds - 10, Math.max(30, config.coolingWarnSeconds))

  let kind: CacheStatus['kind']
  if (remainingSeconds <= 0) {
    kind = 'cold'
  } else if (remainingSeconds <= warnWindow) {
    kind = 'cooling'
  } else {
    kind = 'hot'
  }

  let totalIn = 0
  let totalRead = 0
  let sessionSavedUsd = 0
  for (const r of session.rows) {
    const model = session.models[r[1]] ?? session.lastModel
    totalIn += r[3]
    totalRead += r[5]
    sessionSavedUsd += cacheSavingsOf(
      {
        inputTokens: r[3],
        outputTokens: r[4],
        cacheReadTokens: r[5],
        cacheWriteTokens: r[6],
      },
      model,
      config.pricingOverrides,
    )
  }

  const restartCost = coldRestartCost(
    session.lastContextTokens,
    session.lastModel,
    ttlFlag,
    config.pricingOverrides,
  )
  const coldStartsPaidFor = restartCost > 0 ? sessionSavedUsd / restartCost : 0
  const hitRate = totalIn + totalRead > 0 ? totalRead / (totalIn + totalRead) : 0

  return {
    kind,
    ttlSeconds,
    ageSeconds,
    remainingSeconds,
    coldForSeconds,
    contextTokens: session.lastContextTokens,
    coldRestartCostUsd: restartCost,
    sessionSavedUsd,
    coldStartsPaidFor,
    hitRate,
    lastModel: session.lastModel,
  }
}
