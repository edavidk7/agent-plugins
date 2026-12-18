#!/usr/bin/env node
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
  saveRuntimeState,
  writeJsonAtomic,
} from './config.ts'
import { dayKey, durSeconds, pct, relativeAge, usd } from './fmt.ts'
import { loadLatestHandoff } from './handoff.ts'
import { defaultContextWindowFor } from './pricing.ts'
import { fetchLiveQuota, projectQuota, selectActiveQuotaBuckets } from './quota.ts'
import { buildAnalytics, scanAllTranscripts, scanTranscriptFile } from './scan.ts'
import { buildLocalDeviceDoc, loadCachedPeers, peerRowsTables, syncFolderPublish } from './sync.ts'
import type { HookPayload, ScanCache } from './types.ts'

interface HookResult {
  decision?: 'allow' | 'continue'
  reason?: string
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string
      metadata?: {
        user_markdown?: string
      }
    }
  }>
}

function makeUserMarkdownStep(markdown: string): {
  systemMessage: { systemMessage: string; metadata: { user_markdown: string } }
} {
  return {
    systemMessage: {
      // Empty systemMessage keeps model context completely untouched; UI renders user_markdown inline.
      systemMessage: '',
      metadata: {
        user_markdown: markdown,
      },
    },
  }
}

function shouldNotify(
  notified: Record<string, Record<string, number>>,
  convId: string,
  bucketKey: string,
  cooldownMs: number,
  nowMs: number,
): boolean {
  const perConv = notified[convId] ?? {}
  const last = perConv[bucketKey] ?? 0
  if (nowMs - last < cooldownMs) return false
  perConv[bucketKey] = nowMs
  notified[convId] = perConv
  return true
}

export function handleHookEvent(
  payload: HookPayload,
  options: { dataDir?: string; nowMs?: number; skipLiveQuota?: boolean } = {},
): HookResult {
  const event = payload.hookEventName
  const convId = payload.conversationId ?? ''
  const rootId = payload.rootConversationId ?? ''
  const dataDir = options.dataDir ?? getDataDir()
  const nowMs = options.nowMs ?? Date.now()

  // Ignore subagent loops
  if (rootId && convId && rootId !== convId) {
    return event === 'Stop' ? { decision: 'allow' } : {}
  }

  const config = loadConfig(dataDir)
  const state = loadRuntimeState(dataDir)

  if (event === 'SessionStart') {
    const cwd = payload.cwd ?? payload.workspacePaths?.[0] ?? ''
    if (cwd && config.showWarnings) {
      const handoff = loadLatestHandoff(cwd, dataDir)
      const sevenDaysMs = 7 * 86_400_000
      if (
        handoff &&
        handoff.conversationId !== convId &&
        nowMs - handoff.createdAt < sevenDaysMs &&
        shouldNotify(state.notified, convId || 'session', `handoff:${handoff.id}`, 86_400_000, nowMs)
      ) {
        saveRuntimeState(state, dataDir)
        const focusNote = handoff.focus ? ` (${handoff.focus})` : ''
        return {
          injectSteps: [
            makeUserMarkdownStep(
              `> **Usage Pilot:** A saved handoff from ${relativeAge(handoff.createdAt, nowMs)}${focusNote} is waiting for this folder. Run \`/handoff-load\` to load it.`,
            ),
          ],
        }
      }
    }
    return {}
  }

  if (event === 'PreInvocation') {
    if (payload.invocationNum !== 0 || !convId) {
      return {}
    }

    const cachePath = getScanCachePath(dataDir)
    const scanCache = readJsonSafe<ScanCache>(cachePath, {
      version: 1,
      updatedAt: 0,
      files: {},
      archived: {},
    })

    let sessionAgg = payload.transcriptPath ? scanCache.files[payload.transcriptPath] : undefined
    if (payload.transcriptPath && fs.existsSync(payload.transcriptPath)) {
      sessionAgg = scanTranscriptFile(
        payload.transcriptPath,
        sessionAgg,
        undefined,
        'cli',
        convId,
        config,
      )
      if (sessionAgg) {
        scanCache.files[payload.transcriptPath] = sessionAgg
      }
    }

    state.activeTurns[convId] = {
      startedAt: nowMs,
      initialSteps: payload.initialNumSteps ?? 0,
      initialRequests: sessionAgg?.totalRequests ?? 0,
      initialCostUsd: sessionAgg?.totalCostUsd ?? 0,
      model: payload.modelName || sessionAgg?.lastModel || '',
    }

    const notices: string[] = []
    if (config.showWarnings) {
      // 1. Cold cache warning on heavy context
      if (sessionAgg && sessionAgg.lastContextTokens >= 40_000) {
        const cache = computeCacheStatus(sessionAgg, config, nowMs)
        if (
          cache.kind === 'cold' &&
          cache.coldRestartCostUsd >= 0.05 &&
          shouldNotify(state.notified, convId, `cold:${Math.floor(sessionAgg.lastTs / 60_000)}`, 180_000, nowMs)
        ) {
          notices.push(
            `Prompt cache went cold (${durSeconds(cache.coldForSeconds)} ago) — re-processing ~${Math.round(cache.contextTokens / 1000)}k context adds ~${usd(cache.coldRestartCostUsd)}.`,
          )
        }
      }

      // 2. Context handoff threshold warning
      if (sessionAgg && sessionAgg.lastContextTokens > 0 && config.handoffContextPct > 0) {
        const ctxWindow = defaultContextWindowFor(sessionAgg.lastModel)
        const usedPct = (sessionAgg.lastContextTokens / ctxWindow) * 100
        if (
          usedPct >= config.handoffContextPct &&
          shouldNotify(state.notified, convId, `handoff-ctx:${Math.floor(usedPct / 10) * 10}`, 1_800_000, nowMs)
        ) {
          notices.push(
            `Context is at ${usedPct.toFixed(0)}% — consider \`/handoff\` or \`/compact\` before re-read costs climb.`,
          )
        }
      }

      // 3. Daily / monthly budget alerts
      if (config.dailyBudgetUsd > 0 || config.monthlyBudgetUsd > 0) {
        const peers = loadCachedPeers(dataDir)
        const analytics = buildAnalytics(scanCache, nowMs, config, peerRowsTables(peers))
        if (
          config.dailyBudgetUsd > 0 &&
          analytics.today.costUsd >= config.dailyBudgetUsd &&
          shouldNotify(state.notified, 'global', `daily-budget:${dayKey(nowMs)}`, 3_600_000, nowMs)
        ) {
          notices.push(
            `Daily budget reached: ${usd(analytics.today.costUsd)} / ${usd(config.dailyBudgetUsd)}.`,
          )
        }
        if (
          config.monthlyBudgetUsd > 0 &&
          analytics.thisMonth.costUsd >= config.monthlyBudgetUsd &&
          shouldNotify(state.notified, 'global', `monthly-budget:${dayKey(nowMs)}`, 12 * 3_600_000, nowMs)
        ) {
          notices.push(
            `Monthly budget reached: ${usd(analytics.thisMonth.costUsd)} / ${usd(config.monthlyBudgetUsd)}.`,
          )
        }
      }

      // 4. Quota threshold warnings (75% and 90%) from cached snapshot
      if (state.lastQuotaSnapshot) {
        const projections = projectQuota(state.lastQuotaSnapshot, state.quotaSamples, nowMs)
        const { fiveHour, weekly } = selectActiveQuotaBuckets(projections, payload.modelName)
        for (const [label, proj] of [
          ['5h quota', fiveHour],
          ['Weekly quota', weekly],
        ] as const) {
          if (!proj || proj.staleReset) continue
          const tier = proj.usedPct >= 90 ? 90 : proj.usedPct >= 75 ? 75 : 0
          if (
            tier > 0 &&
            shouldNotify(
              state.notified,
              'global',
              `quota:${proj.bucket.id}:${tier}:${proj.bucket.resetTime ?? 'none'}`,
              3_600_000,
              nowMs,
            )
          ) {
            const resetTxt = proj.bucket.resetInSeconds
              ? ` (resets in ${durSeconds(proj.bucket.resetInSeconds)})`
              : ''
            notices.push(`${label} is ${proj.usedPct.toFixed(0)}% used${resetTxt}.`)
          }
        }
      }
    }

    // Prune stale activeTurns older than 6h
    for (const [id, info] of Object.entries(state.activeTurns)) {
      if (nowMs - info.startedAt > 6 * 3_600_000) {
        delete state.activeTurns[id]
      }
    }

    saveRuntimeState(state, dataDir)

    if (notices.length > 0) {
      return {
        injectSteps: [
          makeUserMarkdownStep(`> **Usage Pilot:** ${notices.join(' · ')}`),
        ],
      }
    }
    return {}
  }

  if (event === 'Stop') {
    if (convId) {
      const turnStart = state.activeTurns[convId]
      delete state.activeTurns[convId]

      // Incremental scan of active transcript so statusline & stats stay hot
      const cachePath = getScanCachePath(dataDir)
      const scanCache = readJsonSafe<ScanCache>(cachePath, {
        version: 1,
        updatedAt: 0,
        files: {},
        archived: {},
      })

      if (payload.transcriptPath && fs.existsSync(payload.transcriptPath)) {
        const prevAgg = scanCache.files[payload.transcriptPath]
        const prevIn = prevAgg?.rows.reduce((s, r) => s + r[3], 0) ?? 0
        const prevOut = prevAgg?.rows.reduce((s, r) => s + r[4], 0) ?? 0
        const prevRead = prevAgg?.rows.reduce((s, r) => s + r[5], 0) ?? 0

        const updated = scanTranscriptFile(
          payload.transcriptPath,
          prevAgg,
          undefined,
          'cli',
          convId,
          config,
        )
        if (updated) {
          scanCache.files[payload.transcriptPath] = updated
          scanCache.updatedAt = nowMs
          try {
            writeJsonAtomic(cachePath, scanCache)
          } catch {
            // ignore write failures
          }

          const newIn = updated.rows.reduce((s, r) => s + r[3], 0)
          const newOut = updated.rows.reduce((s, r) => s + r[4], 0)
          const newRead = updated.rows.reduce((s, r) => s + r[5], 0)

          const turnReqs = Math.max(0, updated.totalRequests - (turnStart?.initialRequests ?? updated.totalRequests))
          const turnCost = Math.max(0, updated.totalCostUsd - (turnStart?.initialCostUsd ?? updated.totalCostUsd))
          const dIn = Math.max(0, newIn - prevIn)
          const dOut = Math.max(0, newOut - prevOut)
          const dRead = Math.max(0, newRead - prevRead)
          const hitRate = dIn + dRead > 0 ? dRead / (dIn + dRead) : 0

          if (turnReqs > 0) {
            state.lastTurnSummary[convId] = {
              finishedAt: nowMs,
              requests: turnReqs,
              inputTokens: dIn,
              cacheReadTokens: dRead,
              outputTokens: dOut,
              costUsd: turnCost,
              cacheHitRate: hitRate,
              model: updated.lastModel || turnStart?.model || '',
              durationMs: turnStart ? Math.max(0, nowMs - turnStart.startedAt) : 0,
            }
          }
        }
      }

      // Opportunistically refresh folder sync every 5m on Stop (pure local fs, fast)
      if (
        config.sync.mode === 'folder' &&
        config.sync.folder &&
        nowMs - (state.lastSyncAt ?? 0) > 5 * 60_000
      ) {
        try {
          const fullCache = scanAllTranscripts({ dataDir, config, persist: true })
          syncFolderPublish(buildLocalDeviceDoc(fullCache, config, nowMs), config.sync.folder)
          state.lastSyncAt = nowMs
        } catch {
          // never fail Stop hook on sync errors
        }
      }

      // Opportunistically refresh quota snapshot if stale (> 3 min)
      if (
        !options.skipLiveQuota &&
        (!state.lastQuotaSnapshot || nowMs - state.lastQuotaSnapshot.fetchedAt > 180_000)
      ) {
        saveRuntimeState(state, dataDir)
        fetchLiveQuota({ dataDir, maxAgeMs: 180_000, nowMs })
        return { decision: 'allow' }
      }

      saveRuntimeState(state, dataDir)
    }
    return { decision: 'allow' }
  }

  return {}
}

function main(): void {
  let payload: HookPayload = {}
  try {
    const raw = fs.readFileSync(0, 'utf8').trim()
    if (raw) {
      payload = JSON.parse(raw) as HookPayload
    }
  } catch {
    process.stdout.write('{}\n')
    return
  }

  try {
    const res = handleHookEvent(payload)
    process.stdout.write(`${JSON.stringify(res)}\n`)
  } catch {
    const fallback = payload.hookEventName === 'Stop' ? { decision: 'allow' } : {}
    process.stdout.write(`${JSON.stringify(fallback)}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
