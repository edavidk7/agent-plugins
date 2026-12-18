import { execFileSync } from 'node:child_process'
import { getDataDir, loadRuntimeState, saveRuntimeState } from './config.ts'
import type {
  HookRuntimeState,
  QuotaBucketInfo,
  QuotaProjection,
  QuotaSample,
  QuotaSnapshot,
  StatusLinePayload,
} from './types.ts'

const MAX_SAMPLES = 96
const DEFAULT_QUOTA_CACHE_MS = 90_000

interface RawAgyUsageJson {
  command?: {
    data?: {
      groups?: Array<{
        name?: string
        buckets?: Array<{
          id?: string
          name?: string
          window?: string
          remaining_fraction?: number
          reset_time?: string
        }>
      }>
    }
  }
}

export function parseAgyUsageJson(raw: string, nowMs = Date.now()): QuotaSnapshot | undefined {
  let parsed: RawAgyUsageJson
  try {
    parsed = JSON.parse(raw) as RawAgyUsageJson
  } catch {
    return undefined
  }

  const groups = parsed.command?.data?.groups
  if (!Array.isArray(groups)) return undefined

  const buckets: QuotaBucketInfo[] = []
  for (const g of groups) {
    const groupName = g.name ?? 'Models'
    for (const b of g.buckets ?? []) {
      if (!b.id) continue
      const rem = typeof b.remaining_fraction === 'number' ? Math.max(0, Math.min(1, b.remaining_fraction)) : 1
      let resetInSeconds: number | undefined
      if (b.reset_time) {
        const resetMs = Date.parse(b.reset_time)
        if (Number.isFinite(resetMs)) {
          resetInSeconds = Math.max(0, Math.floor((resetMs - nowMs) / 1000))
        }
      }
      buckets.push({
        id: b.id,
        group: groupName,
        name: b.name ?? b.id,
        window: b.window ?? (b.id.includes('5h') ? '5h' : b.id.includes('weekly') ? 'weekly' : 'other'),
        remainingFraction: rem,
        usedFraction: Math.max(0, Math.min(1, 1 - rem)),
        resetTime: b.reset_time,
        resetInSeconds,
      })
    }
  }

  return { fetchedAt: nowMs, buckets }
}

export function fetchLiveQuota(options: {
  dataDir?: string
  maxAgeMs?: number
  force?: boolean
  nowMs?: number
} = {}): QuotaSnapshot | undefined {
  const dataDir = options.dataDir ?? getDataDir()
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_QUOTA_CACHE_MS
  const nowMs = options.nowMs ?? Date.now()
  const state = loadRuntimeState(dataDir)

  if (
    !options.force &&
    state.lastQuotaSnapshot &&
    nowMs - state.lastQuotaSnapshot.fetchedAt < maxAgeMs
  ) {
    return state.lastQuotaSnapshot
  }

  try {
    const stdout = execFileSync('agy', ['usage', '--json'], {
      encoding: 'utf8',
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const snapshot = parseAgyUsageJson(stdout, nowMs)
    if (snapshot) {
      recordQuotaSnapshot(state, snapshot)
      try {
        saveRuntimeState(state, dataDir)
      } catch {
        // ignore persistence errors
      }
      return snapshot
    }
  } catch {
    // fallback to last known snapshot
  }

  return state.lastQuotaSnapshot
}

export function mergeStatusLineQuota(
  payload: StatusLinePayload | undefined,
  cached: QuotaSnapshot | undefined,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const map = new Map<string, QuotaBucketInfo>()
  for (const b of cached?.buckets ?? []) {
    map.set(b.id, { ...b })
  }

  if (payload?.quota) {
    for (const [id, q] of Object.entries(payload.quota)) {
      if (typeof q.remaining_fraction !== 'number') continue
      const prev = map.get(id)
      const rem = Math.max(0, Math.min(1, q.remaining_fraction))
      map.set(id, {
        id,
        group: prev?.group ?? (id.startsWith('3p') ? 'Claude and GPT models' : 'Gemini Models'),
        name: prev?.name ?? id,
        window: prev?.window ?? (id.includes('5h') ? '5h' : id.includes('weekly') ? 'weekly' : 'other'),
        remainingFraction: rem,
        usedFraction: Math.max(0, Math.min(1, 1 - rem)),
        resetTime: q.reset_time ?? prev?.resetTime,
        resetInSeconds: q.reset_in_seconds ?? prev?.resetInSeconds,
      })
    }
  }

  if (map.size === 0) return undefined
  return {
    fetchedAt: nowMs,
    buckets: Array.from(map.values()),
  }
}

export function recordQuotaSnapshot(state: HookRuntimeState, snapshot: QuotaSnapshot): void {
  state.lastQuotaSnapshot = snapshot
  const sample: QuotaSample = {
    ts: snapshot.fetchedAt,
    buckets: {},
  }
  for (const b of snapshot.buckets) {
    sample.buckets[b.id] = {
      usedFraction: b.usedFraction,
      resetTime: b.resetTime,
    }
  }

  const last = state.quotaSamples[state.quotaSamples.length - 1]
  if (!last || snapshot.fetchedAt - last.ts >= 60_000) {
    state.quotaSamples.push(sample)
    if (state.quotaSamples.length > MAX_SAMPLES) {
      state.quotaSamples = state.quotaSamples.slice(-MAX_SAMPLES)
    }
  }
}

export function projectQuota(
  snapshot: QuotaSnapshot | undefined,
  samples: readonly QuotaSample[],
  nowMs = Date.now(),
): QuotaProjection[] {
  if (!snapshot) return []

  return snapshot.buckets.map((bucket) => {
    const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN
    const staleReset = Number.isFinite(resetMs) && nowMs > resetMs
    const usedFraction = staleReset ? 0 : bucket.usedFraction
    const remainingFraction = staleReset ? 1 : bucket.remainingFraction
    const resetInSeconds =
      Number.isFinite(resetMs) && !staleReset
        ? Math.max(0, Math.floor((resetMs - nowMs) / 1000))
        : bucket.resetInSeconds

    const adjustedBucket: QuotaBucketInfo = {
      ...bucket,
      usedFraction,
      remainingFraction,
      resetInSeconds,
    }

    let burnRatePctPerHour: number | undefined
    let etaToFullSeconds: number | undefined
    let projectedEndPct: number | undefined

    if (!staleReset) {
      // Find earliest sample in the same reset window at least 5 minutes old
      const matching = samples.filter((s) => {
        const sb = s.buckets[bucket.id]
        if (!sb) return false
        if (bucket.resetTime && sb.resetTime && sb.resetTime !== bucket.resetTime) return false
        return nowMs - s.ts >= 5 * 60_000
      })

      if (matching.length > 0) {
        const ref = matching[0]
        const dtHours = (nowMs - ref.ts) / 3_600_000
        const deltaUsed = usedFraction - (ref.buckets[bucket.id]?.usedFraction ?? usedFraction)
        if (dtHours > 0 && deltaUsed > 0.0005) {
          burnRatePctPerHour = (deltaUsed * 100) / dtHours
          if (burnRatePctPerHour > 0 && remainingFraction > 0) {
            etaToFullSeconds = Math.round(((remainingFraction * 100) / burnRatePctPerHour) * 3600)
          }
          if (resetInSeconds !== undefined) {
            projectedEndPct = Math.min(
              100,
              usedFraction * 100 + burnRatePctPerHour * (resetInSeconds / 3600),
            )
          }
        }
      }

      // Fallback projection using elapsed fraction of the window itself
      if (projectedEndPct === undefined && resetInSeconds !== undefined && usedFraction > 0.005) {
        const windowSec = bucket.window === '5h' ? 5 * 3600 : bucket.window === 'weekly' ? 7 * 86400 : 0
        const elapsedSec = windowSec > 0 ? windowSec - resetInSeconds : 0
        if (elapsedSec > 1800) {
          const avgRatePerSec = usedFraction / elapsedSec
          projectedEndPct = Math.min(100, (usedFraction + avgRatePerSec * resetInSeconds) * 100)
        }
      }
    }

    return {
      bucket: adjustedBucket,
      usedPct: usedFraction * 100,
      remainingPct: remainingFraction * 100,
      staleReset,
      burnRatePctPerHour,
      etaToFullSeconds,
      projectedEndPct,
    }
  })
}

export function selectActiveQuotaBuckets(
  projections: readonly QuotaProjection[],
  modelId?: string,
): { fiveHour?: QuotaProjection; weekly?: QuotaProjection } {
  const is3p = (modelId ?? '').toLowerCase().includes('claude') || (modelId ?? '').toLowerCase().includes('gpt')
  const prefix = is3p ? '3p-' : 'gemini-'
  const fiveHour =
    projections.find((p) => p.bucket.id === `${prefix}5h`) ??
    projections.find((p) => p.bucket.window === '5h')
  const weekly =
    projections.find((p) => p.bucket.id === `${prefix}weekly`) ??
    projections.find((p) => p.bucket.window === 'weekly')
  return { fiveHour, weekly }
}
