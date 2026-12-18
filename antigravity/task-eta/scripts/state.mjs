import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_HISTORY, MIN_DURATION_MS } from './eta.mjs'

const STALE_ACTIVE_MS = 24 * 60 * 60 * 1000

export function getStatePath() {
  if (process.env.TASK_ETA_STATE_FILE) {
    return process.env.TASK_ETA_STATE_FILE
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'task-eta-state.json')
}

export function defaultState() {
  return {
    version: 1,
    hooksActive: false,
    active: {},
    history: [],
  }
}

export function loadState(statePath = getStatePath()) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return defaultState()
    }
    const history = Array.isArray(parsed.history)
      ? parsed.history
          .filter(d => typeof d === 'number' && Number.isFinite(d) && d > 0)
          .slice(-MAX_HISTORY)
      : []
    const active = {}
    if (parsed.active && typeof parsed.active === 'object') {
      for (const [k, v] of Object.entries(parsed.active)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          active[k] = v
        }
      }
    }
    return {
      version: 1,
      hooksActive: Boolean(parsed.hooksActive),
      active,
      history,
    }
  } catch {
    return defaultState()
  }
}

export function pruneStaleActive(state, now = Date.now()) {
  for (const [id, startedAt] of Object.entries(state.active)) {
    if (now - startedAt > STALE_ACTIVE_MS || startedAt > now + 60_000) {
      delete state.active[id]
    }
  }
}

export function recordDuration(state, durationMs) {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > MIN_DURATION_MS) {
    state.history = [...state.history, Math.round(durationMs)].slice(-MAX_HISTORY)
    return true
  }
  return false
}

export function saveState(state, statePath = getStatePath()) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${statePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state)}\n`, { mode: 0o600 })
    fs.renameSync(tmpPath, statePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}
