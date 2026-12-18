import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getDataDir, saveConfig, writeJsonAtomic } from './config.ts'
import { dayKey, hourEpoch, plainName } from './fmt.ts'
import { combineAllRows } from './scan.ts'
import type { DeviceDoc, DeviceSummaryRow, PilotConfig, RowsTable, ScanCache } from './types.ts'

const FILE_PREFIX = 'usage-pilot-'
const GIST_MARKER = 'usage-pilot-sync.md'
const GITHUB_API = 'https://api.github.com'

const GIST_README = `# Usage Pilot device sync (Antigravity CLI)

Each device writes one JSON file with hourly aggregate token counts, costs, model IDs,
and its device name. No prompts, replies, file names, or project paths are included.
`

export function currentOsLabel(): string {
  if (process.platform === 'darwin') return 'macOS'
  if (process.platform === 'win32') return 'Windows'
  if (process.platform === 'linux') return 'Linux'
  return process.platform
}

export function buildLocalDeviceDoc(cache: ScanCache, config: PilotConfig, nowMs = Date.now()): DeviceDoc {
  return {
    version: 1,
    deviceId: config.sync.deviceId,
    deviceName: plainName(config.sync.deviceName) || 'This device',
    os: currentOsLabel(),
    updatedAt: nowMs,
    rows: combineAllRows(cache),
  }
}

function expandHome(p: string): string {
  if (p.startsWith('~/') || p === '~') {
    return path.join(os.homedir(), p.slice(1))
  }
  return p
}

export function syncFolderPublish(doc: DeviceDoc, folderPath: string): void {
  const dir = expandHome(folderPath)
  fs.mkdirSync(dir, { recursive: true })
  const outFile = path.join(dir, `${FILE_PREFIX}${doc.deviceId}.json`)
  writeJsonAtomic(outFile, doc)
}

export function syncFolderPull(folderPath: string, selfDeviceId: string): DeviceDoc[] {
  const dir = expandHome(folderPath)
  if (!fs.existsSync(dir)) return []
  const docs: DeviceDoc[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(FILE_PREFIX) || !name.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as DeviceDoc
      if (parsed && parsed.version === 1 && parsed.deviceId && parsed.deviceId !== selfDeviceId && parsed.rows) {
        docs.push(parsed)
      }
    } catch {
      // skip malformed peer files
    }
  }
  return docs
}

export function syncFolderForget(folderPath: string, targetNameOrId: string): boolean {
  const dir = expandHome(folderPath)
  if (!fs.existsSync(dir)) return false
  const needle = targetNameOrId.toLowerCase()
  let removed = false
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(FILE_PREFIX) || !name.endsWith('.json')) continue
    const full = path.join(dir, name)
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as DeviceDoc
      if (
        parsed.deviceId.toLowerCase() === needle ||
        parsed.deviceName.toLowerCase() === needle
      ) {
        fs.unlinkSync(full)
        removed = true
      }
    } catch {
      // ignore
    }
  }
  return removed
}

async function githubFetch(
  token: string,
  endpoint: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${GITHUB_API}${endpoint}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agy-usage-pilot/0.1',
      ...(init.headers ?? {}),
    },
  })
}

async function findOrCreateSyncGist(token: string, knownGistId: string): Promise<string> {
  if (knownGistId) {
    const check = await githubFetch(token, `/gists/${knownGistId}`)
    if (check.ok) return knownGistId
  }

  const listRes = await githubFetch(token, '/gists?per_page=100')
  if (!listRes.ok) {
    throw new Error(`GitHub Gist list failed (${listRes.status})`)
  }
  const gists = (await listRes.json()) as Array<{ id: string; files?: Record<string, unknown> }>
  const found = gists.find((g) => g.files && GIST_MARKER in g.files)
  if (found) return found.id

  const createRes = await githubFetch(token, '/gists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Usage Pilot device sync',
      public: false,
      files: {
        [GIST_MARKER]: { content: GIST_README },
      },
    }),
  })
  if (!createRes.ok) {
    throw new Error(`GitHub Gist creation failed (${createRes.status})`)
  }
  const created = (await createRes.json()) as { id: string }
  return created.id
}

async function syncGistRoundTrip(
  doc: DeviceDoc,
  config: PilotConfig,
  dataDir: string,
): Promise<DeviceDoc[]> {
  const token = config.sync.githubToken
  const gistId = await findOrCreateSyncGist(token, config.sync.gistId)
  if (gistId !== config.sync.gistId) {
    config.sync.gistId = gistId
    saveConfig(config, dataDir)
  }

  const fileName = `${FILE_PREFIX}${doc.deviceId}.json`
  const patchRes = await githubFetch(token, `/gists/${gistId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      files: {
        [fileName]: { content: JSON.stringify(doc) },
      },
    }),
  })
  if (!patchRes.ok) {
    throw new Error(`GitHub Gist update failed (${patchRes.status})`)
  }

  const body = (await patchRes.json()) as {
    files?: Record<string, { content?: string; truncated?: boolean; raw_url?: string }>
  }
  const peers: DeviceDoc[] = []
  for (const [name, fileObj] of Object.entries(body.files ?? {})) {
    if (!name.startsWith(FILE_PREFIX) || !name.endsWith('.json') || name === fileName) continue
    try {
      let text = fileObj.content ?? ''
      if (fileObj.truncated && fileObj.raw_url) {
        const rawRes = await fetch(fileObj.raw_url, {
          headers: { Authorization: `Bearer ${token}` },
        })
        if (rawRes.ok) text = await rawRes.text()
      }
      const parsed = JSON.parse(text) as DeviceDoc
      if (parsed && parsed.version === 1 && parsed.deviceId && parsed.rows) {
        peers.push(parsed)
      }
    } catch {
      // ignore invalid peer
    }
  }
  return peers
}

export function getPeerCachePath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'peers-cache.json')
}

export function loadCachedPeers(dataDir = getDataDir()): DeviceDoc[] {
  try {
    const raw = fs.readFileSync(getPeerCachePath(dataDir), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as DeviceDoc[]) : []
  } catch {
    return []
  }
}

export async function runDeviceSync(
  cache: ScanCache,
  config: PilotConfig,
  dataDir = getDataDir(),
  nowMs = Date.now(),
): Promise<{ peers: DeviceDoc[]; status: string }> {
  if (config.sync.mode === 'off') {
    return { peers: [], status: 'Sync is off. Link a shared folder or GitHub token with /devices link.' }
  }

  const localDoc = buildLocalDeviceDoc(cache, config, nowMs)
  let peers: DeviceDoc[] = []

  if (config.sync.mode === 'folder' && config.sync.folder) {
    syncFolderPublish(localDoc, config.sync.folder)
    peers = syncFolderPull(config.sync.folder, config.sync.deviceId)
  } else if (config.sync.mode === 'gist' && config.sync.githubToken) {
    peers = await syncGistRoundTrip(localDoc, config, dataDir)
  }

  writeJsonAtomic(getPeerCachePath(dataDir), peers)
  return {
    peers,
    status: `Synced via ${config.sync.mode}: found ${peers.length} other device(s).`,
  }
}

export function looksLikeGithubToken(value: string): boolean {
  return /^(ghp_|github_pat_|gho_|ghu_)/.test(value.trim())
}

export function summarizeDevices(
  cache: ScanCache,
  config: PilotConfig,
  peers: readonly DeviceDoc[],
  nowMs = Date.now(),
): DeviceSummaryRow[] {
  const localDoc = buildLocalDeviceDoc(cache, config, nowMs)
  const allDocs: Array<{ doc: DeviceDoc; isSelf: boolean }> = [
    { doc: localDoc, isSelf: true },
    ...peers.map((doc) => ({ doc, isSelf: false })),
  ]

  const todayStr = dayKey(nowMs)
  const nowHour = hourEpoch(nowMs)
  const h7 = nowHour - 7 * 24 + 1
  const h30 = nowHour - 30 * 24 + 1

  const dayIndexMap = new Map<string, number>()
  for (let i = 0; i < 14; i++) {
    const ts = nowMs - (13 - i) * 86_400_000
    dayIndexMap.set(dayKey(ts), i)
  }

  return allDocs
    .map(({ doc, isSelf }) => {
      let todayUsd = 0
      let last7dUsd = 0
      let last30dUsd = 0
      let allTimeUsd = 0
      let todayTokens = 0
      let lastActiveAt = doc.updatedAt
      const sparkline14d = Array.from({ length: 14 }, () => 0)

      for (const r of doc.rows.rows) {
        const h = r[0]
        const ts = h * 3_600_000
        const cost = r[7] / 1_000_000
        const dKey = dayKey(ts)
        allTimeUsd += cost
        if (h >= h7) last7dUsd += cost
        if (h >= h30) last30dUsd += cost
        if (dKey === todayStr) {
          todayUsd += cost
          todayTokens += r[3] + r[4] + r[5] + r[6]
        }
        const sIdx = dayIndexMap.get(dKey)
        if (sIdx !== undefined) {
          sparkline14d[sIdx] += cost
        }
        if (ts > lastActiveAt) lastActiveAt = ts
      }

      return {
        deviceId: doc.deviceId,
        deviceName: doc.deviceName,
        os: doc.os,
        isSelf,
        lastActiveAt,
        todayUsd,
        last7dUsd,
        last30dUsd,
        allTimeUsd,
        todayTokens,
        sparkline14d,
      }
    })
    .sort((a, b) => (a.isSelf === b.isSelf ? b.todayUsd - a.todayUsd : a.isSelf ? -1 : 1))
}

export function peerRowsTables(peers: readonly DeviceDoc[]): RowsTable[] {
  return peers.map((p) => p.rows)
}
