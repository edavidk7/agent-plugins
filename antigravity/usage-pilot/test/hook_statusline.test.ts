import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaultConfig, loadConfig, loadRuntimeState, saveConfig } from '../scripts/config.ts'
import { loadLatestHandoff, saveHandoff } from '../scripts/handoff.ts'
import { handleHookEvent } from '../scripts/hook.ts'
import { installStatusLine, uninstallStatusLine } from '../scripts/setup.ts'
import { renderStatusLine } from '../scripts/statusline.ts'

test('handoff persistence + SessionStart hook surfaces waiting handoff once via user_markdown', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-hook-'))
  try {
    const dataDir = path.join(tmp, 'data')
    const cwd = path.join(tmp, 'project')
    fs.mkdirSync(cwd, { recursive: true })
    const now = 1_750_000_000_000

    saveHandoff({
      cwd,
      focus: 'auth refactor',
      conversationId: 'old-conv',
      content: '## Goal\nFinish OAuth PKCE flow.',
      dataDir,
      nowMs: now - 300_000,
    })

    const loaded = loadLatestHandoff(cwd, dataDir)
    assert.ok(loaded)
    assert.ok(loaded.content.includes('Finish OAuth PKCE flow'))

    const first = handleHookEvent(
      { hookEventName: 'SessionStart', conversationId: 'new-conv', cwd },
      { dataDir, nowMs: now, skipLiveQuota: true },
    )
    assert.equal(first.injectSteps?.length, 1)
    assert.equal(first.injectSteps?.[0].systemMessage.systemMessage, '')
    assert.ok(first.injectSteps?.[0].systemMessage.metadata?.user_markdown?.includes('/handoff-load'))

    // Debounced on repeat within same conversation
    const second = handleHookEvent(
      { hookEventName: 'SessionStart', conversationId: 'new-conv', cwd },
      { dataDir, nowMs: now + 5000, skipLiveQuota: true },
    )
    assert.equal(second.injectSteps, undefined)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('PreInvocation and Stop hooks track turns and statusline chains existing statusLine command', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-sl-'))
  try {
    const dataDir = path.join(tmp, 'data')
    const settingsPath = path.join(tmp, 'settings.json')
    const tPath = path.join(tmp, 'transcript.jsonl')
    const now = Date.parse('2026-12-18T02:00:00Z')

    // Pre-existing statusLine (simulates task-eta)
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        statusLine: {
          type: 'command',
          command: 'node -e "process.stdout.write(\'task-eta-line\\n\')"',
          stack_with_default: true,
        },
      }),
      'utf8',
    )

    const installed = installStatusLine({ settingsPath, dataDir, chainExisting: true })
    assert.ok(installed.chainedCommand.includes('task-eta-line'))

    // Simulate turn start -> transcript grows -> Stop
    fs.writeFileSync(tPath, '', 'utf8')
    handleHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 0, transcriptPath: tPath },
      { dataDir, nowMs: now, skipLiveQuota: true },
    )
    fs.writeFileSync(
      tPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now + 5_000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 30_000,
        output_tokens: 1_000,
      })}\n`,
      'utf8',
    )
    const stopRes = handleHookEvent(
      { hookEventName: 'Stop', conversationId: 'c1', transcriptPath: tPath, terminationReason: 'NO_TOOL_CALL' },
      { dataDir, nowMs: now + 6_000, skipLiveQuota: true },
    )
    assert.equal(stopRes.decision, 'allow')

    const rt = loadRuntimeState(dataDir)
    assert.equal(rt.lastTurnSummary.c1.requests, 1)
    assert.ok(rt.lastTurnSummary.c1.cacheHitRate > 0.7)

    const payload = {
      conversation_id: 'c1',
      transcript_path: tPath,
      model: { id: 'gemini-4-neon-high' },
      context_window: { used_percentage: 22.1, context_window_size: 1_048_576 },
      quota: { 'gemini-5h': { remaining_fraction: 0.91, reset_in_seconds: 12_000 } },
      cost: { total_usd: 0.25 },
      terminal_width: 140,
    }
    const rendered = renderStatusLine(payload, {
      dataDir,
      nowMs: now + 15_000,
      color: false,
      rawStdin: JSON.stringify(payload),
    })
    const lines = rendered.split('\n')
    assert.equal(lines.length, 2)
    assert.ok(lines[0].includes('ctx 22%'))
    assert.ok(lines[0].includes('5h 9%'))
    assert.ok(lines[0].includes('● hot'))
    assert.equal(lines[1], 'task-eta-line')

    // Uninstalling restores the previous statusLine cleanly
    const uninstalled = uninstallStatusLine({ settingsPath, dataDir })
    assert.ok(uninstalled.restoredCommand.includes('task-eta-line'))
    const restoredSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      statusLine?: { command?: string }
    }
    assert.ok(restoredSettings.statusLine?.command?.includes('task-eta-line'))
    assert.equal(loadConfig(dataDir).chainedStatusLineCommand, '')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('PreInvocation emits cold-cache and daily budget alerts when thresholds are exceeded', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-warn-'))
  try {
    const dataDir = path.join(tmp, 'data')
    const tPath = path.join(tmp, 'transcript.jsonl')
    const cfg = defaultConfig()
    cfg.dailyBudgetUsd = 0.01
    saveConfig(cfg, dataDir)

    const past = Date.parse('2026-12-18T01:00:00Z')
    fs.writeFileSync(
      tPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(past).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 50_000,
        cache_read_tokens: 0,
        output_tokens: 1_000,
      })}\n`,
      'utf8',
    )

    const res = handleHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'c-cold', invocationNum: 0, transcriptPath: tPath },
      { dataDir, nowMs: past + 600_000, skipLiveQuota: true },
    )
    const md = res.injectSteps?.[0]?.systemMessage.metadata?.user_markdown ?? ''
    assert.ok(md.includes('cold'))
    assert.ok(md.includes('Daily budget reached'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
