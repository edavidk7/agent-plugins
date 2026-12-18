#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getDataDir,
  getSettingsPath,
  loadConfig,
  readJsonSafe,
  saveConfig,
  writeJsonAtomic,
} from './config.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

interface SettingsJson {
  statusLine?: {
    type?: string
    command?: string
    padding?: number
    enabled?: boolean
    stack_with_default?: boolean
  }
  [key: string]: unknown
}

function formatNodeCommand(scriptPath: string): string {
  const home = os.homedir()
  const displayPath = scriptPath.startsWith(`${home}${path.sep}`)
    ? `~${scriptPath.slice(home.length)}`
    : scriptPath
  const quoted = /\s/.test(displayPath) ? `"${displayPath}"` : displayPath
  return `node ${quoted}`
}

function isUsagePilotCommand(cmd: string | undefined): boolean {
  if (!cmd) return false
  return cmd.includes('usage-pilot') && cmd.includes('statusline.ts')
}

export function installStatusLine(options: {
  settingsPath?: string
  dataDir?: string
  statuslinePath?: string
  stackWithDefault?: boolean
  chainExisting?: boolean
} = {}): {
  settingsPath: string
  statusLine: NonNullable<SettingsJson['statusLine']>
  chainedCommand: string
} {
  const settingsPath = options.settingsPath ?? getSettingsPath()
  const dataDir = options.dataDir ?? getDataDir()
  const statuslinePath = options.statuslinePath ?? path.resolve(__dirname, 'statusline.ts')
  const stackWithDefault = options.stackWithDefault ?? true
  const chainExisting = options.chainExisting ?? true

  const settings = readJsonSafe<SettingsJson>(settingsPath, {})
  const config = loadConfig(dataDir)
  const existingCmd = settings.statusLine?.command ?? ''

  if (chainExisting && existingCmd && !isUsagePilotCommand(existingCmd)) {
    config.chainedStatusLineCommand = existingCmd
    saveConfig(config, dataDir)
  } else if (!chainExisting) {
    config.chainedStatusLineCommand = ''
    saveConfig(config, dataDir)
  }

  settings.statusLine = {
    type: 'command',
    command: formatNodeCommand(statuslinePath),
    stack_with_default: stackWithDefault,
  }
  writeJsonAtomic(settingsPath, settings)

  return {
    settingsPath,
    statusLine: settings.statusLine,
    chainedCommand: config.chainedStatusLineCommand,
  }
}

export function uninstallStatusLine(options: {
  settingsPath?: string
  dataDir?: string
} = {}): { settingsPath: string; restoredCommand: string; removed: boolean } {
  const settingsPath = options.settingsPath ?? getSettingsPath()
  const dataDir = options.dataDir ?? getDataDir()
  const settings = readJsonSafe<SettingsJson>(settingsPath, {})
  const config = loadConfig(dataDir)

  if (!settings.statusLine) {
    return { settingsPath, restoredCommand: '', removed: false }
  }

  const prev = config.chainedStatusLineCommand
  if (prev && isUsagePilotCommand(settings.statusLine.command)) {
    settings.statusLine.command = prev
    config.chainedStatusLineCommand = ''
    saveConfig(config, dataDir)
    writeJsonAtomic(settingsPath, settings)
    return { settingsPath, restoredCommand: prev, removed: true }
  }

  delete settings.statusLine
  writeJsonAtomic(settingsPath, settings)
  return { settingsPath, restoredCommand: '', removed: true }
}

function main(): void {
  const args = new Set(process.argv.slice(2))

  if (args.has('--status')) {
    const settingsPath = getSettingsPath()
    const settings = readJsonSafe<SettingsJson>(settingsPath, {})
    const config = loadConfig()
    console.log(`settings.json: ${settingsPath}`)
    console.log(`statusLine:    ${JSON.stringify(settings.statusLine ?? null)}`)
    console.log(`chained:       ${config.chainedStatusLineCommand || '(none)'}`)
    return
  }

  if (args.has('--uninstall') || args.has('--remove')) {
    const res = uninstallStatusLine()
    if (!res.removed) {
      console.log(`No statusLine entry found in ${res.settingsPath}`)
    } else if (res.restoredCommand) {
      console.log(`Restored previous statusLine command in ${res.settingsPath}: ${res.restoredCommand}`)
    } else {
      console.log(`Removed statusLine from ${res.settingsPath}`)
    }
    return
  }

  const stackWithDefault = !args.has('--replace')
  const chainExisting = !args.has('--no-chain')
  const res = installStatusLine({ stackWithDefault, chainExisting })
  console.log(`Configured statusLine in ${res.settingsPath}:`)
  console.log(JSON.stringify(res.statusLine, null, 2))
  if (res.chainedCommand) {
    console.log(`Chained existing statusLine command (runs on line 2): ${res.chainedCommand}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
