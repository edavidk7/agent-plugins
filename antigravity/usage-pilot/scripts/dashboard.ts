import path from 'node:path'
import readline from 'node:readline'
import { computeCacheStatus } from './cache.ts'
import { getDataDir, loadConfig, loadRuntimeState } from './config.ts'
import { analyzeContextBloat, CATEGORY_LABELS } from './context.ts'
import {
  ANSI,
  colorize,
  dayKey,
  durSeconds,
  padLeft,
  padRight,
  pct,
  progressBar,
  relativeAge,
  sparkline,
  tok,
  truncate,
  usd,
  weekdayName,
} from './fmt.ts'
import { fetchLiveQuota, projectQuota } from './quota.ts'
import {
  buildAnalytics,
  exportUsageCsv,
  findTranscriptPath,
  scanAllTranscripts,
} from './scan.ts'
import { loadCachedPeers, peerRowsTables, summarizeDevices } from './sync.ts'
import type { ContextCategory, PeriodRow, PilotConfig, QuotaProjection, ScanCache } from './types.ts'

export const TABS = [
  'now',
  'context',
  'devices',
  'days',
  'weeks',
  'months',
  'patterns',
  'models',
  'projects',
  'sessions',
  'tips',
] as const

export type DashboardTab = (typeof TABS)[number]

export interface DashboardContext {
  cache: ScanCache
  config: PilotConfig
  dataDir: string
  allDevices: boolean
  conversationId?: string
  color: boolean
  nowMs: number
  refreshQuota: boolean
}

function hitRateOf(input: number, cacheRead: number): number {
  const denom = input + cacheRead
  return denom > 0 ? cacheRead / denom : 0
}

function renderPeriodTable(rows: readonly PeriodRow[], limit: number, color: boolean): string[] {
  const lines: string[] = []
  const hdr = `${padRight('Period', 14)} ${padLeft('Reqs', 6)} ${padLeft('In', 8)} ${padLeft('Out', 8)} ${padLeft('CacheRd', 9)} ${padLeft('Hit', 6)} ${padLeft('Saved', 8)} ${padLeft('Est.$', 8)}`
  lines.push(colorize(hdr, ANSI.bold, color))
  lines.push(colorize('─'.repeat(75), ANSI.gray, color))
  if (rows.length === 0) {
    lines.push(colorize('  (no usage recorded yet)', ANSI.dim, color))
    return lines
  }
  for (const r of rows.slice(0, limit)) {
    lines.push(
      `${padRight(r.label, 14)} ${padLeft(String(r.requests), 6)} ${padLeft(tok(r.inputTokens), 8)} ${padLeft(tok(r.outputTokens), 8)} ${padLeft(tok(r.cacheReadTokens), 9)} ${padLeft(pct(hitRateOf(r.inputTokens, r.cacheReadTokens)), 6)} ${padLeft(usd(r.savedUsd), 8)} ${padLeft(usd(r.costUsd), 8)}`,
    )
  }
  return lines
}

function renderQuotaSection(projections: readonly QuotaProjection[], color: boolean): string[] {
  const lines: string[] = [colorize('Quota Limits', ANSI.bold, color)]
  if (projections.length === 0) {
    lines.push(colorize('  (no quota data — run `agy usage` or sign in with Google)', ANSI.dim, color))
    return lines
  }
  for (const p of projections) {
    const barColor = p.usedPct >= 90 ? ANSI.red : p.usedPct >= 75 ? ANSI.yellow : ANSI.green
    const bar = colorize(progressBar(p.usedPct / 100, 18), barColor, color)
    const label = padRight(`${p.bucket.group.split(' ')[0]} ${p.bucket.window}`, 15)
    const parts: string[] = [`${p.usedPct.toFixed(0)}% used (${p.remainingPct.toFixed(0)}% left)`]
    if (p.staleReset) {
      parts.push('reset pending next request')
    } else if (p.bucket.resetInSeconds !== undefined) {
      parts.push(`resets in ${durSeconds(p.bucket.resetInSeconds)}`)
    }
    if (p.burnRatePctPerHour !== undefined) {
      parts.push(`burn ${p.burnRatePctPerHour.toFixed(1)}%/h`)
      if (p.etaToFullSeconds !== undefined) {
        parts.push(`100% in ~${durSeconds(p.etaToFullSeconds)}`)
      }
    }
    if (p.projectedEndPct !== undefined) {
      parts.push(`proj end ${p.projectedEndPct.toFixed(0)}%`)
    }
    lines.push(`  ${label} ${bar}  ${parts.join(' · ')}`)
  }
  return lines
}

export function renderTab(tab: DashboardTab, ctx: DashboardContext): string {
  const { cache, config, dataDir, allDevices, color, nowMs } = ctx
  const peers = loadCachedPeers(dataDir)
  const extraTables = allDevices ? peerRowsTables(peers) : []
  const analytics = buildAnalytics(cache, nowMs, config, extraTables)
  const transcriptPath = findTranscriptPath(ctx.conversationId)
  const sessionAgg = transcriptPath ? cache.files[transcriptPath] : undefined
  const scopeTag =
    allDevices && peers.length > 0 ? `all ${peers.length + 1} devices` : config.sync.deviceName

  const lines: string[] = [
    colorize(`Usage Pilot — ${tab.toUpperCase()} (${scopeTag})`, ANSI.bold + ANSI.cyan, color),
    '',
  ]

  if (tab === 'now') {
    const state = loadRuntimeState(dataDir)
    const quotaSnap = ctx.refreshQuota
      ? fetchLiveQuota({ dataDir, maxAgeMs: 60_000, nowMs })
      : state.lastQuotaSnapshot
    const projections = projectQuota(quotaSnap, state.quotaSamples, nowMs)
    lines.push(...renderQuotaSection(projections, color), '')

    const cacheStatus = computeCacheStatus(sessionAgg, config, nowMs)
    lines.push(colorize('Prompt Cache & Active Session', ANSI.bold, color))
    if (cacheStatus.kind === 'empty') {
      lines.push(colorize('  (no active transcript with token metrics found)', ANSI.dim, color))
    } else {
      const dot =
        cacheStatus.kind === 'hot'
          ? colorize(`● HOT (${durSeconds(cacheStatus.remainingSeconds)} left)`, ANSI.green, color)
          : cacheStatus.kind === 'cooling'
            ? colorize(`◐ COOLING (${durSeconds(cacheStatus.remainingSeconds)} left)`, ANSI.yellow, color)
            : colorize(`○ COLD (${durSeconds(cacheStatus.coldForSeconds)} ago)`, ANSI.red, color)
      const ttlBar = progressBar(
        cacheStatus.ttlSeconds > 0 ? cacheStatus.remainingSeconds / cacheStatus.ttlSeconds : 0,
        16,
      )
      lines.push(`  Status:   ${dot}  [${ttlBar}]  TTL ${durSeconds(cacheStatus.ttlSeconds)}`)
      lines.push(
        `  Context:  ${tok(cacheStatus.contextTokens)} tok · hit rate ${pct(cacheStatus.hitRate)} · cold restart ~${usd(cacheStatus.coldRestartCostUsd)}`,
      )
      lines.push(
        `  Session:  ${sessionAgg?.totalRequests ?? 0} reqs · est. ${usd(sessionAgg?.totalCostUsd ?? 0)} · cache saved ${usd(cacheStatus.sessionSavedUsd)} (${cacheStatus.coldStartsPaidFor.toFixed(1)} cold starts)`,
      )
    }

    lines.push('', colorize('Spend Pace (API-equivalent estimate)', ANSI.bold, color))
    const avg7d = analytics.last7d.costUsd / 7
    const todayDelta = avg7d > 0 ? ` (${(analytics.today.costUsd / avg7d).toFixed(1)}x 7d avg)` : ''
    const weekDelta =
      analytics.prev7d.costUsd > 0
        ? ` vs prev 7d ${usd(analytics.prev7d.costUsd)}`
        : ''
    lines.push(
      `  Today:      ${usd(analytics.today.costUsd)}${todayDelta} · ${analytics.today.requests} reqs · saved ${usd(analytics.today.savedUsd)}`,
    )
    lines.push(
      `  Last 7d:    ${usd(analytics.last7d.costUsd)}${weekDelta} · avg ${usd(avg7d)}/day`,
    )
    lines.push(
      `  This month: ${usd(analytics.thisMonth.costUsd)} · All-time: ${usd(analytics.allTime.costUsd)}`,
    )
    if (config.dailyBudgetUsd > 0 || config.monthlyBudgetUsd > 0) {
      const budgets: string[] = []
      if (config.dailyBudgetUsd > 0) {
        budgets.push(
          `daily ${usd(analytics.today.costUsd)}/${usd(config.dailyBudgetUsd)} (${pct(analytics.today.costUsd / config.dailyBudgetUsd)})`,
        )
      }
      if (config.monthlyBudgetUsd > 0) {
        budgets.push(
          `monthly ${usd(analytics.thisMonth.costUsd)}/${usd(config.monthlyBudgetUsd)} (${pct(analytics.thisMonth.costUsd / config.monthlyBudgetUsd)})`,
        )
      }
      lines.push(`  Budgets:    ${budgets.join(' · ')}`)
    }
    lines.push(`  Last 24h:   ${colorize(sparkline(analytics.sparkline24h), ANSI.cyan, color)}`)
    return lines.join('\n')
  }

  if (tab === 'context') {
    if (!transcriptPath) {
      lines.push(colorize('  (no transcript found to inspect)', ANSI.dim, color))
      return lines.join('\n')
    }
    const bloat = analyzeContextBloat(transcriptPath)
    lines.push(
      `Conversation: ${bloat.conversationId} · Reported context: ${tok(bloat.reportedContextTokens)} / ${tok(bloat.contextWindowSize)} (${bloat.usedPct.toFixed(1)}%)`,
      '',
      colorize('Breakdown by Category (estimated from transcript text)', ANSI.bold, color),
    )
    const sortedCats = (Object.entries(bloat.categories) as Array<[ContextCategory, { tokens: number; count: number }]>)
      .filter(([, v]) => v.tokens > 0)
      .sort((a, b) => b[1].tokens - a[1].tokens)
    for (const [cat, info] of sortedCats) {
      const share = bloat.totalEstimatedTokens > 0 ? info.tokens / bloat.totalEstimatedTokens : 0
      lines.push(
        `  ${padRight(CATEGORY_LABELS[cat], 20)} ${progressBar(share, 14)}  ${padLeft(pct(share), 4)}  ${padLeft(tok(info.tokens), 7)} tok (${info.count})`,
      )
    }

    if (bloat.largestItems.length > 0) {
      lines.push('', colorize('Largest Single Items', ANSI.bold, color))
      for (const item of bloat.largestItems) {
        lines.push(
          `  #${padLeft(String(item.stepIndex), 3)}  ${padLeft(tok(item.tokens), 7)} tok  ${truncate(item.label, 56)}`,
        )
      }
    }

    lines.push('', colorize('Suggestions', ANSI.bold, color))
    for (const rec of bloat.recommendations) {
      lines.push(`  • ${rec}`)
    }
    return lines.join('\n')
  }

  if (tab === 'devices') {
    const rows = summarizeDevices(cache, config, peers, nowMs)
    lines.push(
      `Sync mode: ${config.sync.mode}${config.sync.mode === 'folder' ? ` (${config.sync.folder})` : ''}`,
      '',
    )
    const hdr = `${padRight('Device', 20)} ${padRight('OS', 8)} ${padLeft('Today', 8)} ${padLeft('7d', 8)} ${padLeft('30d', 8)} ${padLeft('All', 8)} ${padRight('14d Trend', 15)} Last Active`
    lines.push(colorize(hdr, ANSI.bold, color))
    lines.push(colorize('─'.repeat(92), ANSI.gray, color))
    for (const d of rows) {
      const name = d.isSelf ? `${d.deviceName} *` : d.deviceName
      lines.push(
        `${padRight(truncate(name, 20), 20)} ${padRight(d.os, 8)} ${padLeft(usd(d.todayUsd), 8)} ${padLeft(usd(d.last7dUsd), 8)} ${padLeft(usd(d.last30dUsd), 8)} ${padLeft(usd(d.allTimeUsd), 8)} ${padRight(sparkline(d.sparkline14d), 15)} ${relativeAge(d.lastActiveAt, nowMs)}`,
      )
    }
    return lines.join('\n')
  }

  if (tab === 'days') {
    lines.push(`Last 24h: ${colorize(sparkline(analytics.sparkline24h), ANSI.cyan, color)}`, '')
    lines.push(...renderPeriodTable(analytics.days, 14, color))
    return lines.join('\n')
  }

  if (tab === 'weeks') {
    lines.push(...renderPeriodTable(analytics.weeks, 12, color))
    return lines.join('\n')
  }

  if (tab === 'months') {
    lines.push(...renderPeriodTable(analytics.months, 12, color))
    return lines.join('\n')
  }

  if (tab === 'patterns') {
    lines.push(colorize('Last 30 Days — By Weekday', ANSI.bold, color))
    const maxWd = Math.max(...analytics.byWeekday.map((b) => b.costUsd), 0.001)
    analytics.byWeekday.forEach((b, i) => {
      lines.push(
        `  ${weekdayName(i)}  ${progressBar(b.costUsd / maxWd, 18)}  ${padLeft(usd(b.costUsd), 8)}  (${b.requests} reqs)`,
      )
    })

    lines.push('', colorize('Last 30 Days — By Hour of Day (00–23)', ANSI.bold, color))
    const hourCosts = analytics.byHourOfDay.map((b) => b.costUsd)
    lines.push(`  00 ${colorize(sparkline(hourCosts), ANSI.cyan, color)} 23`)
    let peakH = 0
    for (let h = 1; h < 24; h++) {
      if (hourCosts[h] > hourCosts[peakH]) peakH = h
    }
    let peakD = 0
    for (let d = 1; d < 7; d++) {
      if (analytics.byWeekday[d].costUsd > analytics.byWeekday[peakD].costUsd) peakD = d
    }
    lines.push(
      `  Busiest weekday: ${weekdayName(peakD)} (${usd(analytics.byWeekday[peakD].costUsd)}) · Busiest hour: ${String(peakH).padStart(2, '0')}:00 (${usd(hourCosts[peakH])})`,
    )
    return lines.join('\n')
  }

  if (tab === 'models') {
    const hdr = `${padRight('Model (30d)', 28)} ${padLeft('Reqs', 6)} ${padLeft('In', 8)} ${padLeft('Out', 8)} ${padLeft('CacheRd', 9)} ${padLeft('Hit', 6)} ${padLeft('Est.$', 8)}`
    lines.push(colorize(hdr, ANSI.bold, color))
    lines.push(colorize('─'.repeat(79), ANSI.gray, color))
    if (analytics.models30d.length === 0) {
      lines.push(colorize('  (no model usage in last 30 days)', ANSI.dim, color))
    }
    for (const m of analytics.models30d) {
      lines.push(
        `${padRight(truncate(m.label, 28), 28)} ${padLeft(String(m.requests), 6)} ${padLeft(tok(m.inputTokens), 8)} ${padLeft(tok(m.outputTokens), 8)} ${padLeft(tok(m.cacheReadTokens), 9)} ${padLeft(pct(hitRateOf(m.inputTokens, m.cacheReadTokens)), 6)} ${padLeft(usd(m.costUsd), 8)}`,
      )
    }
    return lines.join('\n')
  }

  if (tab === 'projects') {
    const hdr = `${padRight('Workspace (30d)', 30)} ${padLeft('Chats', 6)} ${padLeft('Reqs', 6)} ${padLeft('Hit', 6)} ${padLeft('Saved', 8)} ${padLeft('Est.$', 8)}`
    lines.push(colorize(hdr, ANSI.bold, color))
    lines.push(colorize('─'.repeat(70), ANSI.gray, color))
    if (analytics.projects30d.length === 0) {
      lines.push(colorize('  (no project usage in last 30 days)', ANSI.dim, color))
    }
    for (const p of analytics.projects30d.slice(0, 15)) {
      lines.push(
        `${padRight(truncate(p.label, 30), 30)} ${padLeft(String(p.sessions), 6)} ${padLeft(String(p.requests), 6)} ${padLeft(pct(hitRateOf(p.inputTokens, p.cacheReadTokens)), 6)} ${padLeft(usd(p.savedUsd), 8)} ${padLeft(usd(p.costUsd), 8)}`,
      )
    }
    return lines.join('\n')
  }

  if (tab === 'sessions') {
    const hdr = `${padRight('Most Expensive Chats', 34)} ${padLeft('Reqs', 5)} ${padLeft('Ctx', 7)} ${padLeft('Hit', 5)} ${padLeft('Est.$', 8)} Active`
    lines.push(colorize(hdr, ANSI.bold, color))
    lines.push(colorize('─'.repeat(78), ANSI.gray, color))
    if (analytics.topSessions.length === 0) {
      lines.push(colorize('  (no sessions recorded)', ANSI.dim, color))
    }
    for (const s of analytics.topSessions.slice(0, 15)) {
      lines.push(
        `${padRight(truncate(s.title, 34), 34)} ${padLeft(String(s.requests), 5)} ${padLeft(tok(s.lastContextTokens), 7)} ${padLeft(pct(hitRateOf(s.inputTokens, s.cacheReadTokens)), 5)} ${padLeft(usd(s.costUsd), 8)} ${relativeAge(s.lastTs, nowMs)}`,
      )
    }
    return lines.join('\n')
  }

  // tips
  lines.push(colorize('Personalized Efficiency Tips', ANSI.bold, color))
  for (const tip of analytics.tips) {
    lines.push(`  • ${tip}`)
  }
  lines.push(
    '',
    colorize(
      'Note: USD figures are API-equivalent estimates (flat plans are not billed per token).',
      ANSI.dim,
      color,
    ),
  )
  return lines.join('\n')
}

export async function runInteractiveTui(options: {
  initialTab?: DashboardTab
  allDevices?: boolean
  conversationId?: string
  dataDir?: string
}): Promise<void> {
  const dataDir = options.dataDir ?? getDataDir()
  let config = loadConfig(dataDir)
  let cache = scanAllTranscripts({ dataDir, config, persist: true })
  let tabIdx = Math.max(0, TABS.indexOf(options.initialTab ?? 'now'))
  let allDevices = options.allDevices ?? false
  let statusMsg = ''

  const render = (refreshQuota = false): void => {
    const tab = TABS[tabIdx]
    const tabBar = TABS.map((t, i) => {
      const label = i < 9 ? `${i + 1}:${t}` : i === 9 ? `0:${t}` : `t:${t}`
      return i === tabIdx
        ? colorize(`[${label}]`, ANSI.bold + ANSI.cyan, true)
        : colorize(` ${label} `, ANSI.gray, true)
    }).join('')

    const body = renderTab(tab, {
      cache,
      config,
      dataDir,
      allDevices,
      conversationId: options.conversationId,
      color: true,
      nowMs: Date.now(),
      refreshQuota,
    })

    const footer = colorize(
      '←/→ tabs · a toggle all-devices · e export CSV · r refresh · q quit',
      ANSI.dim,
      true,
    )

    process.stdout.write('\x1b[2J\x1b[H')
    process.stdout.write(`${tabBar}\n${colorize('─'.repeat(92), ANSI.gray, true)}\n\n${body}\n\n${footer}`)
    if (statusMsg) {
      process.stdout.write(`\n${colorize(statusMsg, ANSI.green, true)}`)
    }
    process.stdout.write('\n')
  }

  readline.emitKeypressEvents(process.stdin)
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
  }

  render(true)

  await new Promise<void>((resolve) => {
    const onKey = (_str: string, key: readline.Key): void => {
      statusMsg = ''
      if (!key) return
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
        cleanup()
        return
      }
      if (key.name === 'right' || key.name === 'l' || key.name === 'tab') {
        tabIdx = (tabIdx + 1) % TABS.length
        render(false)
        return
      }
      if (key.name === 'left' || key.name === 'h') {
        tabIdx = (tabIdx - 1 + TABS.length) % TABS.length
        render(false)
        return
      }
      if (key.name === 'a') {
        allDevices = !allDevices
        render(false)
        return
      }
      if (key.name === 'r') {
        config = loadConfig(dataDir)
        cache = scanAllTranscripts({ dataDir, config, persist: true })
        statusMsg = 'Refreshed transcripts & quota.'
        render(true)
        return
      }
      if (key.name === 'e') {
        const outPath = path.join(dataDir, `usage-${dayKey(Date.now())}.csv`)
        const peers = loadCachedPeers(dataDir)
        exportUsageCsv(cache, config.sync.deviceId, config.sync.deviceName, peers, outPath)
        statusMsg = `Exported CSV to ${outPath}`
        render(false)
        return
      }
      if (key.sequence && /^[1-9]$/.test(key.sequence)) {
        tabIdx = Number(key.sequence) - 1
        render(false)
        return
      }
      if (key.sequence === '0') {
        tabIdx = 9
        render(false)
        return
      }
      if (key.name === 't') {
        tabIdx = 10
        render(false)
      }
    }

    const cleanup = (): void => {
      process.stdin.off('keypress', onKey)
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false)
      }
      process.stdin.pause()
      resolve()
    }

    process.stdin.on('keypress', onKey)
    process.stdin.resume()
  })
}
