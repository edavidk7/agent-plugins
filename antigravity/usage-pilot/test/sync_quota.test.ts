import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaultConfig } from '../scripts/config.ts'
import { parsePreflightResponse } from '../scripts/preflight.ts'
import { parseAgyUsageJson, projectQuota } from '../scripts/quota.ts'
import { runDeviceSync, summarizeDevices, syncFolderForget, syncFolderPublish } from '../scripts/sync.ts'
import type { DeviceDoc, QuotaSample, ScanCache } from '../scripts/types.ts'

test('quota parser and burn-rate projection handle active windows and stale resets', () => {
  const now = Date.parse('2026-12-18T02:00:00Z')
  const raw = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.7,
                reset_time: '2026-12-18T05:00:00Z',
              },
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.2,
                reset_time: '2026-12-18T01:00:00Z', // already past -> stale
              },
            ],
          },
        ],
      },
    },
  })

  const snap = parseAgyUsageJson(raw, now)
  assert.ok(snap)
  assert.equal(snap.buckets.length, 2)

  const samples: QuotaSample[] = [
    {
      ts: now - 3_600_000,
      buckets: {
        'gemini-5h': { usedFraction: 0.1, resetTime: '2026-12-18T05:00:00Z' },
      },
    },
  ]

  const projections = projectQuota(snap, samples, now)
  const p5h = projections.find((p) => p.bucket.id === 'gemini-5h')
  const pWk = projections.find((p) => p.bucket.id === 'gemini-weekly')
  assert.ok(p5h && pWk)
  assert.equal(p5h.staleReset, false)
  // Used went from 10% -> 30% in 1h => 20%/h
  assert.ok(p5h.burnRatePctPerHour && Math.abs(p5h.burnRatePctPerHour - 20) < 0.01)
  assert.equal(pWk.staleReset, true)
  assert.equal(pWk.usedPct, 0)
  assert.equal(pWk.remainingPct, 100)
})

test('folder sync publishes local device, pulls peers, summarizes all devices, and forgets stale peers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-sync-'))
  try {
    const syncDir = path.join(tmp, 'shared')
    const dataDir = path.join(tmp, 'data')
    const now = Date.parse('2026-12-18T12:00:00Z')
    const hNow = Math.floor(now / 3_600_000)

    const peerDoc: DeviceDoc = {
      version: 1,
      deviceId: 'peer-linux',
      deviceName: 'Workstation',
      os: 'Linux',
      updatedAt: now - 120_000,
      rows: {
        models: ['gemini-4-neon-high'],
        rows: [[hNow, 0, 10, 50_000, 4_000, 100_000, 0, 2_500_000]],
      },
    }
    syncFolderPublish(peerDoc, syncDir)

    const cfg = defaultConfig()
    cfg.sync.mode = 'folder'
    cfg.sync.folder = syncDir
    cfg.sync.deviceId = 'self-mac'
    cfg.sync.deviceName = 'MacBook'

    const cache: ScanCache = {
      version: 1,
      updatedAt: now,
      files: {},
      archived: {
        local: {
          models: ['gemini-4-neon-high'],
          rows: [[hNow, 0, 5, 20_000, 2_000, 40_000, 0, 1_000_000]],
        },
      },
    }

    const res = await runDeviceSync(cache, cfg, dataDir, now)
    assert.equal(res.peers.length, 1)
    assert.equal(res.peers[0].deviceName, 'Workstation')

    const rows = summarizeDevices(cache, cfg, res.peers, now)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].isSelf, true)
    assert.ok(Math.abs(rows[0].todayUsd - 1.0) < 1e-6)
    assert.ok(Math.abs(rows[1].todayUsd - 2.5) < 1e-6)

    assert.equal(syncFolderForget(syncDir, 'Workstation'), true)
    const afterForget = await runDeviceSync(cache, cfg, dataDir, now)
    assert.equal(afterForget.peers.length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('preflight parser extracts structured fields and computes cost range', () => {
  const cfg = defaultConfig()
  const raw = JSON.stringify({
    complexity: 'moderate',
    effort: 'medium',
    effortReason: 'Focused single-module refactor with tests.',
    plan: ['Read module', 'Update parser', 'Run tests'],
    steps: 4,
    outputTokens: 1600,
    improved: 'Refactor scripts/scan.ts to stream chunks and keep tests green.',
    questions: ['Keep backwards compatibility with cache v1?'],
    savings: 'Specify exact test file to skip full suite.',
  })
  const parsed = parsePreflightResponse(raw, undefined, cfg)
  assert.ok(parsed)
  assert.equal(parsed.effort, 'medium')
  assert.equal(parsed.plan.length, 3)
  assert.ok(parsed.estimatedCostMaxUsd >= parsed.estimatedCostMinUsd)
  assert.ok(parsed.estimatedCostMaxUsd > 0)
})
