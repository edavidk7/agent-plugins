import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  BINS,
  DONE,
  GREY,
  MAX_HISTORY,
  PINK,
  estimate,
  fmt,
  histogram,
  quantile,
  renderLine,
} from '../scripts/eta.mjs'
import { handleHookEvent } from '../scripts/hook.mjs'
import { installStatusLine, uninstallStatusLine } from '../scripts/setup.mjs'
import { loadState } from '../scripts/state.mjs'
import { handleStatusLine } from '../scripts/statusline.mjs'

function makeTempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-eta-test-'))
  return path.join(dir, name)
}

test('fmt formats seconds and minutes identically to task-eta', () => {
  assert.equal(fmt(0), '0s')
  assert.equal(fmt(4900), '5s')
  assert.equal(fmt(60_000), '1m00s')
  assert.equal(fmt(236_000), '3m56s')
  assert.equal(fmt(-1500), '0s')
})

test('quantile linearly interpolates sorted arrays', () => {
  assert.equal(quantile([], 0.5), 0)
  assert.equal(quantile([10], 0.5), 10)
  assert.equal(quantile([10, 20, 30, 40], 0.5), 25)
  assert.equal(quantile([10, 20, 30, 40], 0.25), 17.5)
})

test('estimate conditions on alive durations and returns null when fewer than 3 remain', () => {
  const durations = [10_000, 20_000, 30_000, 60_000, 120_000]
  assert.equal(estimate(25_000, durations)?.pct > 0, true)
  const est = estimate(25_000, durations)
  assert.ok(est)
  assert.ok(est.leftMs > 0)
  assert.ok(est.lo <= est.hi)
  // Only 2 durations > 35_000
  assert.equal(estimate(35_000, durations), null)
})

test('histogram produces BINS columns with DONE, PINK, and GREY segments', () => {
  const durations = [10_000, 20_000, 30_000, 50_000, 80_000, 120_000, 200_000]
  const elapsed = 40_000
  const est = estimate(elapsed, durations)
  const bars = histogram(elapsed, durations, est)
  assert.equal(bars.length, BINS)
  const colors = new Set(bars.map(b => b.color))
  assert.ok(colors.has(DONE))
  assert.ok(colors.has(PINK))
})

test('renderLine shows learning message below MIN_SAMPLES and stats above', () => {
  const learning = renderLine(12_000, [5_000, 10_000], { color: false })
  assert.equal(learning, 'current task  learning your pace… 2/5 turns · 12s in')

  const durations = [15_000, 30_000, 45_000, 60_000, 90_000, 120_000]
  const active = renderLine(20_000, durations, { color: false })
  assert.match(active, /^current task │.{32}│ \d+% ±\d+ · 20s in · ~\d+s left$/)

  const longTurn = renderLine(150_000, durations, { color: false })
  assert.match(longTurn, /^current task │.{32}│ longer than usual · 2m30s in$/)
})

test('renderLine narrows histogram on small terminal widths', () => {
  const durations = [15_000, 30_000, 45_000, 60_000, 90_000, 120_000]
  const narrow = renderLine(20_000, durations, { color: false, terminalWidth: 60 })
  assert.ok(narrow.length <= 60)
})

test('hooks track top-level turns, ignore subagents and non-answer stops, and cap at MAX_HISTORY', () => {
  const statePath = makeTempFile('state.json')

  // Subagent PreInvocation is ignored
  assert.deepEqual(
    handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'sub-1',
        rootConversationId: 'root-1',
      },
      1_000,
      statePath,
    ),
    {},
  )
  assert.deepEqual(loadState(statePath).active, {})

  // Top-level turn start
  handleHookEvent(
    {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    10_000,
    statePath,
  )
  assert.equal(loadState(statePath).active['root-1'], 10_000)

  // Subsequent invocationNum > 0 must not overwrite startedAt
  handleHookEvent(
    {
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    25_000,
    statePath,
  )
  assert.equal(loadState(statePath).active['root-1'], 10_000)

  // Normal completion records duration
  const stopRes = handleHookEvent(
    {
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    35_000,
    statePath,
  )
  assert.deepEqual(stopRes, { decision: 'allow' })
  assert.deepEqual(loadState(statePath).history, [25_000])
  assert.equal(loadState(statePath).active['root-1'], undefined)

  // Canceled turn is cleared without recording
  handleHookEvent(
    {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    40_000,
    statePath,
  )
  handleHookEvent(
    {
      hookEventName: 'Stop',
      terminationReason: 'USER_CANCELED',
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    55_000,
    statePath,
  )
  assert.deepEqual(loadState(statePath).history, [25_000])

  // Sub-1s turn is ignored
  handleHookEvent(
    {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    60_000,
    statePath,
  )
  handleHookEvent(
    {
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
      conversationId: 'root-1',
      rootConversationId: 'root-1',
    },
    60_500,
    statePath,
  )
  assert.deepEqual(loadState(statePath).history, [25_000])

  // Cap at MAX_HISTORY
  for (let i = 0; i < MAX_HISTORY + 10; i++) {
    handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'root-1',
        rootConversationId: 'root-1',
      },
      100_000 + i * 10_000,
      statePath,
    )
    handleHookEvent(
      {
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        conversationId: 'root-1',
        rootConversationId: 'root-1',
      },
      100_000 + i * 10_000 + 2_000 + i,
      statePath,
    )
  }
  const finalState = loadState(statePath)
  assert.equal(finalState.history.length, MAX_HISTORY)
  assert.equal(finalState.history[finalState.history.length - 1], 2_000 + MAX_HISTORY + 9)
})

test('statusLine renders during active hook-tracked turn and hides when idle', () => {
  const statePath = makeTempFile('state.json')
  for (let i = 0; i < 6; i++) {
    handleHookEvent(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'c1' },
      1_000 + i * 100_000,
      statePath,
    )
    handleHookEvent(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: 'c1' },
      1_000 + i * 100_000 + (i + 1) * 15_000,
      statePath,
    )
  }

  // Idle produces empty line
  assert.equal(
    handleStatusLine({ conversation_id: 'c1', agent_state: 'idle' }, { now: 900_000, statePath, color: false }),
    '',
  )

  // Start a turn
  handleHookEvent(
    { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'c1' },
    900_000,
    statePath,
  )
  const line = handleStatusLine(
    { conversation_id: 'c1', agent_state: 'working', terminal_width: 120 },
    { now: 920_000, statePath, color: false },
  )
  assert.match(line, /^current task │.{32}│ \d+% ±\d+ · 20s in · ~\d+s left$/)

  // Colored output contains 24-bit ANSI sequences
  const colored = handleStatusLine(
    { conversation_id: 'c1', agent_state: 'tool_use', terminal_width: 120 },
    { now: 920_000, statePath, color: true },
  )
  assert.ok(colored.includes('\x1b[38;2;244;167;195m')) // PINK
})

test('statusLine standalone fallback tracks turns when hooks are not installed', () => {
  const statePath = makeTempFile('standalone.json')
  const line1 = handleStatusLine(
    { conversation_id: 's1', agent_state: 'working' },
    { now: 10_000, statePath, color: false },
  )
  assert.equal(line1, 'current task  learning your pace… 0/5 turns · 0s in')

  const line2 = handleStatusLine(
    { conversation_id: 's1', agent_state: 'idle' },
    { now: 22_000, statePath, color: false },
  )
  assert.equal(line2, '')
  assert.deepEqual(loadState(statePath).history, [12_000])
})

test('setup script installs and removes statusLine preserving other settings', () => {
  const settingsPath = makeTempFile('settings.json')
  fs.writeFileSync(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (High)' }))

  const installed = installStatusLine({
    settingsPath,
    statuslinePath: '/tmp/statusline.mjs',
  })
  assert.equal(installed.statusLine.stack_with_default, true)
  const afterInstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  assert.equal(afterInstall.model, 'Gemini 4 Neon (High)')
  assert.equal(afterInstall.statusLine.command, 'node /tmp/statusline.mjs')

  const removed = uninstallStatusLine({ settingsPath })
  assert.equal(removed.removed, true)
  const afterRemove = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  assert.equal(afterRemove.model, 'Gemini 4 Neon (High)')
  assert.equal(afterRemove.statusLine, undefined)
})
