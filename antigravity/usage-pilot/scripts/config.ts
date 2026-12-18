import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { plainName } from './fmt.ts'
import type { HookRuntimeState, PilotConfig } from './types.ts'

export function getAgyCliDir(): string {
  if (process.env.AGY_CLI_DIR) {
    return process.env.AGY_CLI_DIR
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli')
}

export function getDataDir(): string {
  if (process.env.AGY_USAGE_PILOT_DATA_DIR) {
    return process.env.AGY_USAGE_PILOT_DATA_DIR
  }
  return path.join(getAgyCliDir(), 'usage-pilot')
}

export function getConfigPath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'config.json')
}

export function getScanCachePath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'scan-cache.json')
}

export function getRuntimeStatePath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'runtime-state.json')
}

export function getHandoffsDir(dataDir = getDataDir()): string {
  return path.join(dataDir, 'handoffs')
}

export function getSettingsPath(): string {
  if (process.env.AGY_SETTINGS_FILE) {
    return process.env.AGY_SETTINGS_FILE
  }
  return path.join(getAgyCliDir(), 'settings.json')
}

export function defaultDeviceName(): string {
  const host = os.hostname().replace(/\.local$/i, '')
  if (host) return plainName(host)
  if (process.platform === 'darwin') return 'Mac'
  if (process.platform === 'win32') return 'Windows PC'
  return 'Linux PC'
}

export function defaultConfig(): PilotConfig {
  return {
    cacheTtl: 'auto',
    coolingWarnSeconds: 90,
    dailyBudgetUsd: 0,
    monthlyBudgetUsd: 0,
    expensiveTurnUsd: 1.0,
    handoffContextPct: 60,
    helperModel: 'gemini-4-hydrogen-low',
    showStatusBar: true,
    showWarnings: true,
    scanAllSurfaces: false,
    chainedStatusLineCommand: '',
    pricingOverrides: {},
    sync: {
      mode: 'off',
      folder: '',
      githubToken: '',
      gistId: '',
      deviceId: crypto.randomBytes(8).toString('hex'),
      deviceName: defaultDeviceName(),
    },
  }
}

export function defaultRuntimeState(): HookRuntimeState {
  return {
    activeTurns: {},
    lastTurnSummary: {},
    notified: {},
    quotaSamples: [],
  }
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

export function loadConfig(dataDir = getDataDir()): PilotConfig {
  const filePath = getConfigPath(dataDir)
  const base = defaultConfig()
  const stored = readJsonSafe<Partial<PilotConfig> | null>(filePath, null)
  if (!stored) {
    try {
      writeJsonAtomic(filePath, base)
    } catch {
      // ignore initial persistence failure on read-only paths
    }
    return base
  }

  const merged: PilotConfig = {
    ...base,
    ...stored,
    pricingOverrides: {
      ...base.pricingOverrides,
      ...(stored.pricingOverrides ?? {}),
    },
    sync: {
      ...base.sync,
      ...(stored.sync ?? {}),
    },
  }

  if (!merged.sync.deviceId) {
    merged.sync.deviceId = crypto.randomBytes(8).toString('hex')
  }
  if (!merged.sync.deviceName) {
    merged.sync.deviceName = defaultDeviceName()
  }

  return merged
}

export function saveConfig(config: PilotConfig, dataDir = getDataDir()): void {
  writeJsonAtomic(getConfigPath(dataDir), config)
}

export function loadRuntimeState(dataDir = getDataDir()): HookRuntimeState {
  const base = defaultRuntimeState()
  const stored = readJsonSafe<Partial<HookRuntimeState> | null>(
    getRuntimeStatePath(dataDir),
    null,
  )
  if (!stored) return base
  return {
    activeTurns: stored.activeTurns ?? {},
    lastTurnSummary: stored.lastTurnSummary ?? {},
    notified: stored.notified ?? {},
    quotaSamples: Array.isArray(stored.quotaSamples) ? stored.quotaSamples : [],
    lastQuotaSnapshot: stored.lastQuotaSnapshot,
    lastSyncAt: stored.lastSyncAt,
  }
}

export function saveRuntimeState(state: HookRuntimeState, dataDir = getDataDir()): void {
  writeJsonAtomic(getRuntimeStatePath(dataDir), state)
}
