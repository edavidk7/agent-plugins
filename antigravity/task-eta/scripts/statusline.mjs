#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderLine } from './eta.mjs'
import { loadState, pruneStaleActive, recordDuration, saveState } from './state.mjs'

const ACTIVE_STATES = new Set(['working', 'tool_use', 'thinking', 'reviewing'])

export function handleStatusLine(payload, options = {}) {
  const {
    now = Date.now(),
    statePath,
    color = !process.env.NO_COLOR,
  } = options

  const conversationId = payload?.conversation_id || payload?.session_id || ''
  const agentState = payload?.agent_state || 'idle'
  const terminalWidth = typeof payload?.terminal_width === 'number' ? payload.terminal_width : 0

  if (!conversationId) {
    return ''
  }

  const state = loadState(statePath)
  const isActive = ACTIVE_STATES.has(agentState)

  if (!state.hooksActive) {
    // Standalone fallback when statusLine is configured without hooks.json installed.
    let changed = false
    if (isActive) {
      if (state.active[conversationId] === undefined) {
        pruneStaleActive(state, now)
        state.active[conversationId] = now
        changed = true
      }
    } else if (state.active[conversationId] !== undefined) {
      const startedAt = state.active[conversationId]
      delete state.active[conversationId]
      if (agentState === 'idle') {
        recordDuration(state, now - startedAt)
      }
      changed = true
    }
    if (changed) {
      try {
        saveState(state, statePath)
      } catch {
        // never fail status line rendering on disk error
      }
    }
  }

  if (!isActive) {
    return ''
  }

  const startedAt = state.active[conversationId]
  if (startedAt === undefined) {
    return ''
  }

  const elapsed = Math.max(0, now - startedAt)
  return renderLine(elapsed, state.history, { color, terminalWidth })
}

function runDemo() {
  const sampleHistory = [
    12_000, 18_000, 24_000, 31_000, 42_000, 48_000, 55_000, 62_000, 71_000, 84_000,
    95_000, 110_000, 125_000, 140_000, 160_000, 195_000, 230_000, 275_000, 340_000, 460_000,
    58_000, 77_000, 89_000, 105_000, 150_000, 210_000, 260_000, 310_000, 410_000, 520_000,
  ]
  const color = !process.env.NO_COLOR
  process.stdout.write(`${renderLine(14_000, [20_000, 35_000], { color })}\n`)
  process.stdout.write(`${renderLine(92_000, sampleHistory, { color })}\n`)
  process.stdout.write(`${renderLine(500_000, sampleHistory, { color })}\n`)
}

function main() {
  if (process.argv.includes('--demo')) {
    runDemo()
    return
  }

  let payload = {}
  try {
    const raw = fs.readFileSync(0, 'utf8').trim()
    if (raw) {
      payload = JSON.parse(raw)
    }
  } catch {
    return
  }

  try {
    const line = handleStatusLine(payload)
    if (line) {
      process.stdout.write(`${line}\n`)
    }
  } catch {
    // statusLine must fail silently so Antigravity never disables it
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
