#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fmt, quantile } from './eta.mjs'
import { defaultState, getStatePath, loadState, saveState } from './state.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function getSettingsPath() {
  if (process.env.AGY_SETTINGS_FILE) {
    return process.env.AGY_SETTINGS_FILE
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
}

function readJsonOrEmpty(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {}
    }
    throw err
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
}

function formatCommand(scriptPath) {
  const home = os.homedir()
  const displayPath = scriptPath.startsWith(`${home}${path.sep}`)
    ? `~${scriptPath.slice(home.length)}`
    : scriptPath
  const quoted = /\s/.test(displayPath) ? `"${displayPath}"` : displayPath
  return `node ${quoted}`
}

export function installStatusLine(options = {}) {
  const settingsPath = options.settingsPath ?? getSettingsPath()
  const statuslinePath = options.statuslinePath ?? path.resolve(__dirname, 'statusline.mjs')
  const stackWithDefault = options.stackWithDefault ?? true

  const settings = readJsonOrEmpty(settingsPath)
  settings.statusLine = {
    type: 'command',
    command: formatCommand(statuslinePath),
    stack_with_default: stackWithDefault,
  }
  writeJsonAtomic(settingsPath, settings)
  return { settingsPath, statusLine: settings.statusLine }
}

export function uninstallStatusLine(options = {}) {
  const settingsPath = options.settingsPath ?? getSettingsPath()
  const settings = readJsonOrEmpty(settingsPath)
  if (!settings.statusLine) {
    return { settingsPath, removed: false }
  }
  delete settings.statusLine
  writeJsonAtomic(settingsPath, settings)
  return { settingsPath, removed: true }
}

function printStats() {
  const statePath = getStatePath()
  const state = loadState(statePath)
  const n = state.history.length
  if (n === 0) {
    console.log(`No turn durations recorded yet (${statePath}).`)
    return
  }
  const sorted = [...state.history].sort((a, b) => a - b)
  console.log(`Recorded turns: ${n} (hooksActive: ${state.hooksActive})`)
  console.log(`  min:    ${fmt(sorted[0])}`)
  console.log(`  p10:    ${fmt(quantile(sorted, 0.1))}`)
  console.log(`  median: ${fmt(quantile(sorted, 0.5))}`)
  console.log(`  p90:    ${fmt(quantile(sorted, 0.9))}`)
  console.log(`  max:    ${fmt(sorted[sorted.length - 1])}`)
}

function main() {
  const args = new Set(process.argv.slice(2))

  if (args.has('--stats')) {
    printStats()
    return
  }

  if (args.has('--reset')) {
    const statePath = getStatePath()
    saveState(defaultState(), statePath)
    console.log(`Cleared Task ETA history at ${statePath}`)
    return
  }

  if (args.has('--uninstall') || args.has('--remove')) {
    const res = uninstallStatusLine()
    console.log(
      res.removed
        ? `Removed statusLine from ${res.settingsPath}`
        : `No statusLine entry found in ${res.settingsPath}`,
    )
    return
  }

  const stackWithDefault = !args.has('--replace')
  const res = installStatusLine({ stackWithDefault })
  console.log(`Configured statusLine in ${res.settingsPath}:`)
  console.log(JSON.stringify(res.statusLine, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
