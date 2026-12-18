#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadState, pruneStaleActive, recordDuration, saveState } from './state.mjs'

export function handleHookEvent(payload, now = Date.now(), statePath) {
  const event = payload?.hookEventName
  const conversationId = payload?.conversationId
  const rootConversationId = payload?.rootConversationId

  // Ignore subagent turns (same semantics as e.agentId !== undefined in Claude Code).
  if (rootConversationId && conversationId && rootConversationId !== conversationId) {
    return event === 'Stop' ? { decision: 'allow' } : {}
  }

  if (event === 'PreInvocation') {
    if (payload.invocationNum === 0 && conversationId) {
      const state = loadState(statePath)
      state.hooksActive = true
      pruneStaleActive(state, now)
      state.active[conversationId] = now
      saveState(state, statePath)
    }
    return {}
  }

  if (event === 'Stop') {
    if (conversationId) {
      const state = loadState(statePath)
      state.hooksActive = true
      const startedAt = state.active[conversationId]
      if (startedAt !== undefined) {
        delete state.active[conversationId]
        const durationMs = now - startedAt
        if (payload.terminationReason === 'NO_TOOL_CALL') {
          recordDuration(state, durationMs)
        }
        pruneStaleActive(state, now)
        saveState(state, statePath)
      }
    }
    return { decision: 'allow' }
  }

  return {}
}

function main() {
  let payload = {}
  try {
    const raw = fs.readFileSync(0, 'utf8').trim()
    if (raw) {
      payload = JSON.parse(raw)
    }
  } catch {
    process.stdout.write('{}\n')
    return
  }

  try {
    const result = handleHookEvent(payload)
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch {
    const fallback = payload?.hookEventName === 'Stop' ? { decision: 'allow' } : {}
    process.stdout.write(`${JSON.stringify(fallback)}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
