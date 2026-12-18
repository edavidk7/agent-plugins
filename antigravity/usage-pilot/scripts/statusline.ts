#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeCacheStatus } from './cache.ts'
import {
  getDataDir,
  getScanCachePath,
  loadConfig,
  loadRuntimeState,
  readJsonSafe,
  writeJsonAtomic,
} from './config.ts'
import { ANSI, colorize, durSeconds, pct, stripAnsi, usd } from './fmt.ts'
import { mergeStatusLineQuota, projectQuota, selectActiveQuotaBuckets } from './quota.ts'
import { buildAnalytics, scanTranscriptFile } from './scan.ts'
import { loadCachedPeers, peerRowsTables } from './sync.ts'
import type { PilotConfig, ScanCache, StatusLinePayload } from './types.ts'

export interface StatusLineOptions {
  dataDir?: string
  nowMs?: number
  color?: boolean
  config?: PilotConfig
  rawStdin?: string
  skipChain?: boolean
}

function runChainedCommand(command: string, rawStdin: string): string {
  if (!command.trim()) return ''
  try {
    const res = spawnSync(command, {
      shell: true,
      input: rawStdin,
      encoding: 'utf8',
      timeout: 2500,
    })
    if (res.status === 0 && res.stdout) {
      return res.stdout.replace(/\r?\n$/, '')
    }
  } catch {
    // never let a chained command break the status line
  }
  return ''
}

export function renderStatusLine(
  payload: StatusLinePayload,
  options: StatusLineOptions = {},
): string {
  const dataDir = options.dataDir ?? getDataDir()
  const nowMs = options.nowMs ?? Date.now()
  const useColor = options.color ?? !process.env.NO_COLOR
  const config = options.config ?? loadConfig(dataDir)
  const lines: string[] = []

  if (config.showStatusBar) {
    const convId = payload.conversation_id || payload.session_id || ''
    const terminalWidth = typeof payload.terminal_width === 'number' ? payload.terminal_width : 0
    const state = loadRuntimeState(dataDir)
    const cachePath = getScanCachePath(dataDir)
    const scanCache = readJsonSafe<ScanCache>(cachePath, {
      version: 1,
      updatedAt: 0,
      files: {},
      archived: {},
    })

    let sessionAgg = payload.transcript_path ? scanCache.files[payload.transcript_path] : undefined
    if (payload.transcript_path && fs.existsSync(payload.transcript_path)) {
      const updated = scanTranscriptFile(
        payload.transcript_path,
        sessionAgg,
        undefined,
        'cli',
        convId,
        config,
      )
      if (updated && updated !== sessionAgg) {
        sessionAgg = updated
        scanCache.files[payload.transcript_path] = updated
        scanCache.updatedAt = nowMs
        try {
          writeJsonAtomic(cachePath, scanCache)
        } catch {
          // ignore write errors during statusline render
        }
      }
    }

    const segments: string[] = []
    const sep = colorize(' · ', ANSI.gray, useColor)

    // 1. Context fill
    const ctxPct =
      typeof payload.context_window?.used_percentage === 'number'
        ? payload.context_window.used_percentage
        : sessionAgg && sessionAgg.lastContextTokens > 0
          ? (sessionAgg.lastContextTokens / (payload.context_window?.context_window_size ?? 1_048_576)) * 100
          : undefined
    if (ctxPct !== undefined) {
      const ctxColor = ctxPct >= config.handoffContextPct ? ANSI.yellow : ctxPct >= 80 ? ANSI.red : ANSI.cyan
      segments.push(colorize(`ctx ${Math.round(ctxPct)}%`, ctxColor, useColor))
    }

    // 2. Quota (5h & weekly) from live payload merged with cached `agy usage --json`
    const quotaSnap = mergeStatusLineQuota(payload, state.lastQuotaSnapshot, nowMs)
    const projections = projectQuota(quotaSnap, state.quotaSamples, nowMs)
    const { fiveHour, weekly } = selectActiveQuotaBuckets(projections, payload.model?.id)
    if (fiveHour) {
      const qColor = fiveHour.usedPct >= 90 ? ANSI.red : fiveHour.usedPct >= 75 ? ANSI.yellow : ANSI.green
      const resetTxt =
        !fiveHour.staleReset && fiveHour.bucket.resetInSeconds
          ? ` (${durSeconds(fiveHour.bucket.resetInSeconds)})`
          : ''
      segments.push(colorize(`5h ${Math.round(fiveHour.usedPct)}%${resetTxt}`, qColor, useColor))
    }
    if (weekly) {
      const qColor = weekly.usedPct >= 90 ? ANSI.red : weekly.usedPct >= 75 ? ANSI.yellow : ANSI.green
      const resetTxt =
        !weekly.staleReset && weekly.bucket.resetInSeconds
          ? ` (${durSeconds(weekly.bucket.resetInSeconds)})`
          : ''
      segments.push(colorize(`wk ${Math.round(weekly.usedPct)}%${resetTxt}`, qColor, useColor))
    }

    // 3. Prompt cache warmth indicator
    const cacheStatus = computeCacheStatus(sessionAgg, config, nowMs)
    if (cacheStatus.kind === 'hot') {
      segments.push(
        colorize(`● hot ${durSeconds(cacheStatus.remainingSeconds)}`, ANSI.green, useColor),
      )
    } else if (cacheStatus.kind === 'cooling') {
      segments.push(
        colorize(`◐ cooling ${durSeconds(cacheStatus.remainingSeconds)}`, ANSI.yellow, useColor),
      )
    } else if (cacheStatus.kind === 'cold') {
      const coldExtra =
        cacheStatus.coldRestartCostUsd >= 0.01 ? ` (+${usd(cacheStatus.coldRestartCostUsd)})` : ''
      segments.push(
        colorize(`○ cold ${durSeconds(cacheStatus.coldForSeconds)}${coldExtra}`, ANSI.red, useColor),
      )
    }

    // 4. Session cost + today's cost (+ all-devices if synced)
    const sessCost =
      typeof payload.cost?.total_usd === 'number' && payload.cost.total_usd > 0
        ? payload.cost.total_usd
        : (sessionAgg?.totalCostUsd ?? 0)
    const localAnalytics = buildAnalytics(scanCache, nowMs, config)
    const peers = loadCachedPeers(dataDir)
    const allAnalytics =
      peers.length > 0 ? buildAnalytics(scanCache, nowMs, config, peerRowsTables(peers)) : undefined

    if (sessCost > 0) {
      segments.push(colorize(`${usd(sessCost)} sess`, ANSI.dim, useColor))
    }
    const todayColor =
      config.dailyBudgetUsd > 0 && localAnalytics.today.costUsd >= config.dailyBudgetUsd
        ? ANSI.red
        : ANSI.dim
    let todaySeg = `${usd(localAnalytics.today.costUsd)} today`
    if (allAnalytics && allAnalytics.today.costUsd > localAnalytics.today.costUsd + 0.005) {
      todaySeg += ` (${usd(allAnalytics.today.costUsd)} all)`
    }
    segments.push(colorize(todaySeg, todayColor, useColor))

    // 5. Last completed turn compact summary (if fresh within 10m and room allows)
    const lastTurn = convId ? state.lastTurnSummary[convId] : undefined
    if (lastTurn && nowMs - lastTurn.finishedAt < 600_000) {
      const reqLabel = lastTurn.requests === 1 ? '1 req' : `${lastTurn.requests} reqs`
      const turnText = `last ${usd(lastTurn.costUsd)} (${reqLabel}, ${pct(lastTurn.cacheHitRate)} hit)`
      segments.push(colorize(turnText, ANSI.gray, useColor))
    }

    // Fit within terminalWidth by trimming lowest-priority trailing segments
    let rendered = segments.join(sep)
    if (terminalWidth > 20) {
      const trimmed = [...segments]
      while (trimmed.length > 2 && stripAnsi(trimmed.join(sep)).length > terminalWidth - 2) {
        trimmed.pop()
      }
      rendered = trimmed.join(sep)
    }

    if (rendered) {
      lines.push(rendered)
    }
  }

  // Chain previously configured statusLine command (e.g., task-eta) on subsequent line(s)
  if (!options.skipChain && config.chainedStatusLineCommand && options.rawStdin !== undefined) {
    const chainedOut = runChainedCommand(config.chainedStatusLineCommand, options.rawStdin)
    if (chainedOut.trim()) {
      lines.push(chainedOut)
    }
  }

  return lines.join('\n')
}

function runDemo(): void {
  const sample: StatusLinePayload = {
    conversation_id: 'demo-session',
    model: { id: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
    context_window: {
      context_window_size: 1_048_576,
      used_percentage: 24.3,
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.948, reset_in_seconds: 17_700 },
      'gemini-weekly': { remaining_fraction: 0.984, reset_in_seconds: 511_200 },
    },
    cost: { total_usd: 0.42, estimated: true },
    agent_state: 'idle',
    terminal_width: 120,
  }
  process.stdout.write(`${renderStatusLine(sample, { skipChain: true })}\n`)
}

function main(): void {
  if (process.argv.includes('--demo')) {
    runDemo()
    return
  }

  let rawStdin = ''
  let payload: StatusLinePayload = {}
  try {
    rawStdin = fs.readFileSync(0, 'utf8')
    if (rawStdin.trim()) {
      payload = JSON.parse(rawStdin) as StatusLinePayload
    }
  } catch {
    return
  }

  const out = renderStatusLine(payload, { rawStdin })
  if (out) {
    process.stdout.write(`${out}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
