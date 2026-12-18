import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getAgyCliDir, getDataDir, getScanCachePath, readJsonSafe, writeJsonAtomic } from './config.ts'
import { dayKey, hourEpoch, monthKey, sha256Short, shortPath, weekKey } from './fmt.ts'
import { cacheSavingsOf, costOf, modelDisplayName } from './pricing.ts'
import type {
  FileAggregate,
  ModelStatsRow,
  PeriodRow,
  PilotConfig,
  ProjectStatsRow,
  RowsTable,
  ScanCache,
  SessionStatsRow,
  UsageBucket,
  UsageRowTuple,
} from './types.ts'

const PROBE_BYTES = 256
const MAX_SEEN_STEPS = 128

export interface ConversationMeta {
  conversationId: string
  title: string
  cwd: string
  isSubagent: boolean
}

export interface ScanOptions {
  dataDir?: string
  roots?: Array<{ surface: string; baseDir: string }>
  config?: PilotConfig
  persist?: boolean
}

export function emptyBucket(): UsageBucket {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    savedUsd: 0,
  }
}

export function addToBucket(target: UsageBucket, src: UsageBucket): void {
  target.requests += src.requests
  target.inputTokens += src.inputTokens
  target.outputTokens += src.outputTokens
  target.cacheReadTokens += src.cacheReadTokens
  target.cacheWriteTokens += src.cacheWriteTokens
  target.costUsd += src.costUsd
  target.savedUsd += src.savedUsd
}

export function createRowMerger(into: RowsTable = { models: [], rows: [] }): {
  table: RowsTable
  add: (from: RowsTable, minHour?: number) => void
  addSingle: (
    hour: number,
    model: string,
    req: number,
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
    costUsd: number,
  ) => void
} {
  const modelIndex = new Map<string, number>()
  into.models.forEach((m, i) => modelIndex.set(m, i))

  const rowIndex = new Map<string, UsageRowTuple>()
  for (const r of into.rows) {
    rowIndex.set(`${r[0]}:${r[1]}`, r)
  }

  function ensureModel(model: string): number {
    const existing = modelIndex.get(model)
    if (existing !== undefined) return existing
    const idx = into.models.length
    into.models.push(model)
    modelIndex.set(model, idx)
    return idx
  }

  function addSingle(
    hour: number,
    model: string,
    req: number,
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
    costUsd: number,
  ): void {
    const mi = ensureModel(model)
    const key = `${hour}:${mi}`
    const usdMicros = Math.round(costUsd * 1_000_000)
    const existing = rowIndex.get(key)
    if (existing) {
      existing[2] += req
      existing[3] += input
      existing[4] += output
      existing[5] += cacheRead
      existing[6] += cacheWrite
      existing[7] += usdMicros
    } else {
      const tuple: UsageRowTuple = [hour, mi, req, input, output, cacheRead, cacheWrite, usdMicros]
      into.rows.push(tuple)
      rowIndex.set(key, tuple)
    }
  }

  function add(from: RowsTable, minHour = -Infinity): void {
    const map = from.models.map((m) => ensureModel(m))
    for (const r of from.rows) {
      if (r[0] < minHour) continue
      const mi = map[r[1]] ?? 0
      const key = `${r[0]}:${mi}`
      const existing = rowIndex.get(key)
      if (existing) {
        existing[2] += r[2]
        existing[3] += r[3]
        existing[4] += r[4]
        existing[5] += r[5]
        existing[6] += r[6]
        existing[7] += r[7]
      } else {
        const tuple: UsageRowTuple = [r[0], mi, r[2], r[3], r[4], r[5], r[6], r[7]]
        into.rows.push(tuple)
        rowIndex.set(key, tuple)
      }
    }
  }

  return { table: into, add, addSingle }
}

function parseWorkspaceUri(raw: string): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
      return decodeURIComponent(parsed[0].replace(/^file:\/\//, ''))
    }
  } catch {
    // fall through
  }
  return decodeURIComponent(raw.replace(/^file:\/\//, ''))
}

export function loadConversationMetadata(baseDir: string): Map<string, ConversationMeta> {
  const result = new Map<string, ConversationMeta>()
  const dbPath = path.join(baseDir, 'conversation_summaries.db')
  if (!fs.existsSync(dbPath)) return result

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare(
        'SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries',
      )
      .all() as Array<{
      conversation_id?: string
      title?: string
      workspace_uris?: string
      parent_conversation_id?: string
      nesting_depth?: number
    }>
    for (const row of rows) {
      if (!row.conversation_id) continue
      result.set(row.conversation_id, {
        conversationId: row.conversation_id,
        title: row.title ?? '',
        cwd: parseWorkspaceUri(row.workspace_uris ?? ''),
        isSubagent: Boolean(row.parent_conversation_id) || (row.nesting_depth ?? 0) > 0,
      })
    }
  } catch {
    // SQLite may be locked or absent; degrade gracefully
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
  return result
}

function readTailHash(fd: number, offset: number): string {
  if (offset <= 0) return ''
  const start = Math.max(0, offset - PROBE_BYTES)
  const len = offset - start
  const buf = Buffer.alloc(len)
  const read = fs.readSync(fd, buf, 0, len, start)
  return sha256Short(buf.subarray(0, read).toString('utf8'), 16)
}

function parseIsoMs(iso: unknown, fallbackMs: number): number {
  if (typeof iso === 'string') {
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackMs
}

export function defaultSurfaceRoots(scanAllSurfaces: boolean): Array<{ surface: string; baseDir: string }> {
  const cliDir = getAgyCliDir()
  const roots: Array<{ surface: string; baseDir: string }> = [{ surface: 'cli', baseDir: cliDir }]
  if (scanAllSurfaces) {
    const geminiDir = path.join(os.homedir(), '.gemini')
    for (const [surface, dirName] of [
      ['app', 'antigravity'],
      ['ide', 'antigravity-ide'],
    ] as const) {
      const candidate = path.join(geminiDir, dirName)
      if (candidate !== cliDir && fs.existsSync(path.join(candidate, 'brain'))) {
        roots.push({ surface, baseDir: candidate })
      }
    }
  }
  return roots
}

export function scanTranscriptFile(
  filePath: string,
  prev: FileAggregate | undefined,
  meta: ConversationMeta | undefined,
  surface: string,
  conversationId: string,
  config?: PilotConfig,
): FileAggregate | undefined {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return prev
  }

  if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
    if (meta) {
      if (meta.title && !prev.title) prev.title = meta.title
      if (meta.cwd && !prev.cwd) prev.cwd = meta.cwd
      prev.isSubagent = meta.isSubagent
    }
    return prev
  }

  const fd = fs.openSync(filePath, 'r')
  try {
    let agg = prev
    let startOffset = 0
    if (agg && agg.offset > 0 && agg.offset <= stat.size) {
      const currentProbe = readTailHash(fd, agg.offset)
      if (currentProbe === agg.tailHash) {
        startOffset = agg.offset
      } else {
        agg = undefined
      }
    } else {
      agg = undefined
    }

    if (!agg) {
      agg = {
        conversationId,
        surface,
        title: meta?.title ?? '',
        cwd: meta?.cwd ?? '',
        isSubagent: meta?.isSubagent ?? false,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: 0,
        tailHash: '',
        seenSteps: [],
        firstTs: 0,
        lastTs: 0,
        lastModel: '',
        lastContextTokens: 0,
        lastCacheReadTokens: 0,
        lastInputTokens: 0,
        lastOutputTokens: 0,
        totalRequests: 0,
        totalCostUsd: 0,
        models: [],
        rows: [],
      }
    } else if (meta) {
      if (meta.title) agg.title = meta.title
      if (meta.cwd) agg.cwd = meta.cwd
      agg.isSubagent = meta.isSubagent
    }

    const remaining = stat.size - startOffset
    if (remaining <= 0) {
      agg.size = stat.size
      agg.mtimeMs = stat.mtimeMs
      return agg
    }

    const buf = Buffer.alloc(remaining)
    const bytesRead = fs.readSync(fd, buf, 0, remaining, startOffset)
    const chunk = buf.subarray(0, bytesRead)
    const lastNewline = chunk.lastIndexOf(0x0a)
    if (lastNewline < 0) {
      agg.size = stat.size
      agg.mtimeMs = stat.mtimeMs
      return agg
    }

    const completeEnd = startOffset + lastNewline + 1
    const text = chunk.subarray(0, lastNewline + 1).toString('utf8')
    const seen = new Set<number>(agg.seenSteps)
    const merger = createRowMerger({ models: agg.models, rows: agg.rows })
    const ttl: '5m' | '1h' = config?.cacheTtl === '1h' ? '1h' : '5m'

    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }

      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1
      const ts = parseIsoMs(obj.created_at, stat.mtimeMs)
      if (!agg.firstTs || ts < agg.firstTs) agg.firstTs = ts
      if (ts > agg.lastTs) agg.lastTs = ts

      // Only model response steps report API token usage
      const hasTokens =
        typeof obj.input_tokens === 'number' ||
        typeof obj.output_tokens === 'number' ||
        typeof obj.cache_read_tokens === 'number'
      if (!hasTokens) continue
      if (stepIdx >= 0 && seen.has(stepIdx)) continue
      if (stepIdx >= 0) seen.add(stepIdx)

      const model = typeof obj.model === 'string' && obj.model ? obj.model : 'unknown'
      const inputTokens = typeof obj.input_tokens === 'number' ? Math.max(0, obj.input_tokens) : 0
      const outputTokens = typeof obj.output_tokens === 'number' ? Math.max(0, obj.output_tokens) : 0
      const cacheReadTokens =
        typeof obj.cache_read_tokens === 'number' ? Math.max(0, obj.cache_read_tokens) : 0
      const cacheWriteTokens =
        typeof obj.cache_creation_input_tokens === 'number'
          ? Math.max(0, obj.cache_creation_input_tokens)
          : 0

      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) continue

      const reqCost = costOf(
        { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
        model,
        ttl,
        config?.pricingOverrides,
      )

      merger.addSingle(
        hourEpoch(ts),
        model,
        1,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reqCost,
      )

      agg.totalRequests += 1
      agg.totalCostUsd += reqCost
      agg.lastModel = model
      agg.lastInputTokens = inputTokens
      agg.lastCacheReadTokens = cacheReadTokens
      agg.lastOutputTokens = outputTokens
      agg.lastContextTokens = inputTokens + cacheReadTokens + cacheWriteTokens
    }

    agg.size = stat.size
    agg.mtimeMs = stat.mtimeMs
    agg.offset = completeEnd
    agg.tailHash = readTailHash(fd, completeEnd)
    const seenArr = Array.from(seen)
    agg.seenSteps = seenArr.length > MAX_SEEN_STEPS ? seenArr.slice(-MAX_SEEN_STEPS) : seenArr

    return agg
  } finally {
    fs.closeSync(fd)
  }
}

export function scanAllTranscripts(options: ScanOptions = {}): ScanCache {
  const dataDir = options.dataDir ?? getDataDir()
  const cachePath = getScanCachePath(dataDir)
  const cache = readJsonSafe<ScanCache>(cachePath, {
    version: 1,
    updatedAt: 0,
    files: {},
    archived: {},
  })
  if (!cache.files) cache.files = {}
  if (!cache.archived) cache.archived = {}

  const roots = options.roots ?? defaultSurfaceRoots(Boolean(options.config?.scanAllSurfaces))
  const seenKeys = new Set<string>()

  for (const { surface, baseDir } of roots) {
    const brainDir = path.join(baseDir, 'brain')
    if (!fs.existsSync(brainDir)) continue

    const metaMap = loadConversationMetadata(baseDir)
    let entries: string[]
    try {
      entries = fs.readdirSync(brainDir)
    } catch {
      continue
    }

    for (const convId of entries) {
      const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl')
      if (!fs.existsSync(transcriptPath)) continue
      seenKeys.add(transcriptPath)
      const updated = scanTranscriptFile(
        transcriptPath,
        cache.files[transcriptPath],
        metaMap.get(convId),
        surface,
        convId,
        options.config,
      )
      if (updated) {
        cache.files[transcriptPath] = updated
      }
    }
  }

  // Preserve usage from transcripts that were deleted by Antigravity cleanup
  for (const [filePath, agg] of Object.entries(cache.files)) {
    if (!seenKeys.has(filePath) && !fs.existsSync(filePath)) {
      const archiveKey = agg.cwd || '(archived)'
      const merged = createRowMerger(cache.archived[archiveKey] ?? { models: [], rows: [] })
      merged.add({ models: agg.models, rows: agg.rows })
      cache.archived[archiveKey] = merged.table
      delete cache.files[filePath]
    }
  }

  cache.updatedAt = Date.now()
  if (options.persist !== false) {
    try {
      writeJsonAtomic(cachePath, cache)
    } catch {
      // never fail reads due to cache write errors
    }
  }

  return cache
}

export function combineAllRows(cache: ScanCache, extraTables: readonly RowsTable[] = []): RowsTable {
  const merger = createRowMerger()
  for (const agg of Object.values(cache.files)) {
    merger.add({ models: agg.models, rows: agg.rows })
  }
  for (const arch of Object.values(cache.archived)) {
    merger.add(arch)
  }
  for (const extra of extraTables) {
    merger.add(extra)
  }
  return merger.table
}

export function bucketFromRows(
  table: RowsTable,
  predicate: (hour: number, model: string) => boolean,
  config?: PilotConfig,
): UsageBucket {
  const out = emptyBucket()
  for (const r of table.rows) {
    const model = table.models[r[1]] ?? 'unknown'
    if (!predicate(r[0], model)) continue
    out.requests += r[2]
    out.inputTokens += r[3]
    out.outputTokens += r[4]
    out.cacheReadTokens += r[5]
    out.cacheWriteTokens += r[6]
    out.costUsd += r[7] / 1_000_000
    out.savedUsd += cacheSavingsOf(
      {
        inputTokens: r[3],
        outputTokens: r[4],
        cacheReadTokens: r[5],
        cacheWriteTokens: r[6],
      },
      model,
      config?.pricingOverrides,
    )
  }
  return out
}

export interface AggregatedAnalytics {
  allTime: UsageBucket
  today: UsageBucket
  last7d: UsageBucket
  prev7d: UsageBucket
  last30d: UsageBucket
  thisMonth: UsageBucket
  sparkline24h: number[]
  days: PeriodRow[]
  weeks: PeriodRow[]
  months: PeriodRow[]
  byWeekday: UsageBucket[]
  byHourOfDay: UsageBucket[]
  models30d: ModelStatsRow[]
  projects30d: ProjectStatsRow[]
  topSessions: SessionStatsRow[]
  tips: string[]
}

export function buildAnalytics(
  cache: ScanCache,
  nowMs = Date.now(),
  config?: PilotConfig,
  extraTables: readonly RowsTable[] = [],
): AggregatedAnalytics {
  const table = combineAllRows(cache, extraTables)
  const todayStr = dayKey(nowMs)
  const monthStr = monthKey(nowMs)
  const nowHour = hourEpoch(nowMs)
  const start7dHour = nowHour - 7 * 24 + 1
  const startPrev7dHour = nowHour - 14 * 24 + 1
  const start30dHour = nowHour - 30 * 24 + 1

  const allTime = emptyBucket()
  const today = emptyBucket()
  const last7d = emptyBucket()
  const prev7d = emptyBucket()
  const last30d = emptyBucket()
  const thisMonth = emptyBucket()
  const sparkline24h = Array.from({ length: 24 }, () => 0)
  const byWeekday = Array.from({ length: 7 }, () => emptyBucket())
  const byHourOfDay = Array.from({ length: 24 }, () => emptyBucket())

  const dayMap = new Map<string, PeriodRow>()
  const weekMap = new Map<string, PeriodRow>()
  const monthMap = new Map<string, PeriodRow>()
  const modelMap = new Map<string, ModelStatsRow>()

  for (const r of table.rows) {
    const h = r[0]
    const ts = h * 3_600_000
    const model = table.models[r[1]] ?? 'unknown'
    const costUsd = r[7] / 1_000_000
    const savedUsd = cacheSavingsOf(
      { inputTokens: r[3], outputTokens: r[4], cacheReadTokens: r[5], cacheWriteTokens: r[6] },
      model,
      config?.pricingOverrides,
    )
    const item: UsageBucket = {
      requests: r[2],
      inputTokens: r[3],
      outputTokens: r[4],
      cacheReadTokens: r[5],
      cacheWriteTokens: r[6],
      costUsd,
      savedUsd,
    }

    addToBucket(allTime, item)

    const dKey = dayKey(ts)
    const wKey = weekKey(ts)
    const mKey = monthKey(ts)

    if (dKey === todayStr) addToBucket(today, item)
    if (mKey === monthStr) addToBucket(thisMonth, item)
    if (h >= start7dHour) addToBucket(last7d, item)
    else if (h >= startPrev7dHour && h < start7dHour) addToBucket(prev7d, item)

    const ageH = nowHour - h
    if (ageH >= 0 && ageH < 24) {
      sparkline24h[23 - ageH] += costUsd
    }

    const dRow = dayMap.get(dKey) ?? { key: dKey, label: dKey, ...emptyBucket() }
    addToBucket(dRow, item)
    dayMap.set(dKey, dRow)

    const wRow = weekMap.get(wKey) ?? { key: wKey, label: `wk ${wKey}`, ...emptyBucket() }
    addToBucket(wRow, item)
    weekMap.set(wKey, wRow)

    const mRow = monthMap.get(mKey) ?? { key: mKey, label: mKey, ...emptyBucket() }
    addToBucket(mRow, item)
    monthMap.set(mKey, mRow)

    if (h >= start30dHour) {
      addToBucket(last30d, item)
      const dt = new Date(ts)
      const wd = (dt.getDay() + 6) % 7
      addToBucket(byWeekday[wd], item)
      addToBucket(byHourOfDay[dt.getHours()], item)

      const mEntry = modelMap.get(model) ?? {
        model,
        label: modelDisplayName(model),
        ...emptyBucket(),
      }
      addToBucket(mEntry, item)
      modelMap.set(model, mEntry)
    }
  }

  // Projects & sessions (local device transcripts)
  const projectMap = new Map<string, ProjectStatsRow>()
  const sessions: SessionStatsRow[] = []

  for (const agg of Object.values(cache.files)) {
    const b30 = bucketFromRows(agg, (h) => h >= start30dHour, config)
    const bAll = bucketFromRows(agg, () => true, config)

    if (b30.requests > 0) {
      const cwd = agg.cwd || '(unknown)'
      const pEntry = projectMap.get(cwd) ?? {
        cwd,
        label: shortPath(cwd),
        sessions: 0,
        ...emptyBucket(),
      }
      addToBucket(pEntry, b30)
      pEntry.sessions += 1
      projectMap.set(cwd, pEntry)
    }

    if (bAll.requests > 0) {
      sessions.push({
        conversationId: agg.conversationId,
        title: agg.title || agg.conversationId.slice(0, 8),
        cwd: agg.cwd,
        lastTs: agg.lastTs,
        lastModel: agg.lastModel,
        lastContextTokens: agg.lastContextTokens,
        ...bAll,
      })
    }
  }

  const days = Array.from(dayMap.values()).sort((a, b) => b.key.localeCompare(a.key))
  const weeks = Array.from(weekMap.values()).sort((a, b) => b.key.localeCompare(a.key))
  const months = Array.from(monthMap.values()).sort((a, b) => b.key.localeCompare(a.key))
  const models30d = Array.from(modelMap.values()).sort((a, b) => b.costUsd - a.costUsd)
  const projects30d = Array.from(projectMap.values()).sort((a, b) => b.costUsd - a.costUsd)
  const topSessions = sessions.sort((a, b) => b.costUsd - a.costUsd).slice(0, 20)

  const tips = generateTips({
    last30d,
    today,
    last7d,
    models30d,
    topSessions,
    config,
  })

  return {
    allTime,
    today,
    last7d,
    prev7d,
    last30d,
    thisMonth,
    sparkline24h,
    days,
    weeks,
    months,
    byWeekday,
    byHourOfDay,
    models30d,
    projects30d,
    topSessions,
    tips,
  }
}

function generateTips(input: {
  last30d: UsageBucket
  today: UsageBucket
  last7d: UsageBucket
  models30d: ModelStatsRow[]
  topSessions: SessionStatsRow[]
  config?: PilotConfig
}): string[] {
  const tips: string[] = []
  const { last30d, today, last7d, models30d, topSessions, config } = input

  const totalPrompt = last30d.inputTokens + last30d.cacheReadTokens
  if (totalPrompt > 0) {
    const hitRate = last30d.cacheReadTokens / totalPrompt
    if (hitRate < 0.55) {
      tips.push(
        `30-day cache hit rate is ${(hitRate * 100).toFixed(0)}%. Batch follow-up edits within the cache window to avoid paying cold-start input rates repeatedly.`,
      )
    } else if (hitRate >= 0.8) {
      tips.push(
        `Strong ${(hitRate * 100).toFixed(0)}% prompt cache hit rate over 30d — caching saved ~$${last30d.savedUsd.toFixed(2)}.`,
      )
    }
  }

  const highEffortSpend = models30d
    .filter((m) => /-(high|xhigh)$/i.test(m.model) && !/hydrogen/i.test(m.model))
    .reduce((acc, m) => acc + m.costUsd, 0)
  if (last30d.costUsd > 0.5 && highEffortSpend / last30d.costUsd > 0.75) {
    tips.push(
      `${((highEffortSpend / last30d.costUsd) * 100).toFixed(0)}% of 30d spend is on High/XHigh frontier models. Use /effort medium or Gemini 4 Hydrogen for routine lookups and small edits.`,
    )
  }

  const bloated = topSessions.filter((s) => s.lastContextTokens > 120_000)
  if (bloated.length > 0) {
    tips.push(
      `${bloated.length} session(s) exceeded 120k context tokens (largest: ${(bloated[0].lastContextTokens / 1000).toFixed(0)}k). Run /compact or /handoff before context gets heavy.`,
    )
  }

  const avg7d = last7d.costUsd / 7
  if (avg7d > 0.1 && today.costUsd > avg7d * 1.8) {
    tips.push(
      `Today's spend ($${today.costUsd.toFixed(2)}) is ${(today.costUsd / avg7d).toFixed(1)}x your 7-day daily average ($${avg7d.toFixed(2)}).`,
    )
  }

  if (config?.dailyBudgetUsd && today.costUsd >= config.dailyBudgetUsd) {
    tips.push(
      `Daily budget reached ($${today.costUsd.toFixed(2)} / $${config.dailyBudgetUsd.toFixed(2)}).`,
    )
  }

  if (tips.length === 0) {
    tips.push('Usage looks well-balanced. Run /preflight before big tasks or /handoff when context passes 60%.')
  }

  return tips
}

export function exportUsageCsv(
  cache: ScanCache,
  deviceId: string,
  deviceName: string,
  extraDevices: Array<{ deviceId: string; deviceName: string; rows: RowsTable }> = [],
  outPath?: string,
): string {
  const header = 'date,device,device_id,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd'
  const lines: string[] = [header]

  const allSources: Array<{ deviceId: string; deviceName: string; table: RowsTable }> = [
    { deviceId, deviceName, table: combineAllRows(cache) },
    ...extraDevices.map((d) => ({ deviceId: d.deviceId, deviceName: d.deviceName, table: d.rows })),
  ]

  for (const src of allSources) {
    const byDayModel = new Map<
      string,
      { date: string; model: string; req: number; input: number; output: number; read: number; write: number; costUsd: number }
    >()
    for (const r of src.table.rows) {
      const date = dayKey(r[0] * 3_600_000)
      const model = src.table.models[r[1]] ?? 'unknown'
      const k = `${date}\t${model}`
      const cur = byDayModel.get(k) ?? {
        date,
        model,
        req: 0,
        input: 0,
        output: 0,
        read: 0,
        write: 0,
        costUsd: 0,
      }
      cur.req += r[2]
      cur.input += r[3]
      cur.output += r[4]
      cur.read += r[5]
      cur.write += r[6]
      cur.costUsd += r[7] / 1_000_000
      byDayModel.set(k, cur)
    }

    const sorted = Array.from(byDayModel.values()).sort((a, b) =>
      a.date === b.date ? a.model.localeCompare(b.model) : a.date.localeCompare(b.date),
    )
    const safeDevice = `"${src.deviceName.replace(/"/g, '""')}"`
    for (const row of sorted) {
      lines.push(
        [
          row.date,
          safeDevice,
          src.deviceId,
          row.model,
          row.req,
          row.input,
          row.output,
          row.read,
          row.write,
          row.costUsd.toFixed(6),
        ].join(','),
      )
    }
  }

  const csv = `${lines.join('\n')}\n`
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, csv, 'utf8')
  }
  return csv
}

export function findTranscriptPath(conversationId?: string, dataRoots?: Array<{ surface: string; baseDir: string }>): string | undefined {
  const roots = dataRoots ?? defaultSurfaceRoots(false)
  if (conversationId) {
    for (const r of roots) {
      const candidate = path.join(r.baseDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')
      if (fs.existsSync(candidate)) return candidate
    }
  }

  // Fallback to most recently modified transcript
  let newestPath: string | undefined
  let newestMtime = 0
  for (const r of roots) {
    const brainDir = path.join(r.baseDir, 'brain')
    if (!fs.existsSync(brainDir)) continue
    try {
      for (const id of fs.readdirSync(brainDir)) {
        const p = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
        try {
          const st = fs.statSync(p)
          if (st.mtimeMs > newestMtime) {
            newestMtime = st.mtimeMs
            newestPath = p
          }
        } catch {
          // ignore missing
        }
      }
    } catch {
      // ignore unreadable
    }
  }
  return newestPath
}
