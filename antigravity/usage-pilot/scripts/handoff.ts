import fs from 'node:fs'
import path from 'node:path'
import { getDataDir, getHandoffsDir, writeJsonAtomic } from './config.ts'
import { sha256Short } from './fmt.ts'
import type { HandoffRecord } from './types.ts'

interface HandoffMeta {
  id: string
  cwd: string
  createdAt: number
  focus: string
  conversationId: string
  fileName: string
}

function workspaceDirFor(cwd: string, dataDir = getDataDir()): string {
  const normalized = path.resolve(cwd || process.cwd())
  return path.join(getHandoffsDir(dataDir), sha256Short(normalized, 16))
}

export function saveHandoff(params: {
  cwd: string
  content: string
  focus?: string
  conversationId?: string
  dataDir?: string
  nowMs?: number
}): HandoffRecord {
  const nowMs = params.nowMs ?? Date.now()
  const cwd = path.resolve(params.cwd || process.cwd())
  const dir = workspaceDirFor(cwd, params.dataDir)
  fs.mkdirSync(dir, { recursive: true })

  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  const id = `handoff-${stamp}`
  const fileName = `${id}.md`
  const filePath = path.join(dir, fileName)
  const latestPath = path.join(dir, 'latest.md')
  const metaPath = path.join(dir, 'latest.json')

  const header = [
    `<!-- agy-usage-pilot handoff | cwd=${cwd} | created=${new Date(nowMs).toISOString()} -->`,
    params.focus ? `<!-- focus=${params.focus} -->` : '',
    '',
  ]
    .filter(Boolean)
    .join('\n')

  const fullContent = `${header}${params.content.trim()}\n`
  fs.writeFileSync(filePath, fullContent, { mode: 0o600 })
  fs.writeFileSync(latestPath, fullContent, { mode: 0o600 })

  const meta: HandoffMeta = {
    id,
    cwd,
    createdAt: nowMs,
    focus: params.focus ?? '',
    conversationId: params.conversationId ?? '',
    fileName,
  }
  writeJsonAtomic(metaPath, meta)

  return {
    id,
    cwd,
    createdAt: nowMs,
    focus: meta.focus,
    conversationId: meta.conversationId,
    filePath,
    content: fullContent,
  }
}

export function loadLatestHandoff(cwd: string, dataDir = getDataDir()): HandoffRecord | undefined {
  const normalized = path.resolve(cwd || process.cwd())
  const dir = workspaceDirFor(normalized, dataDir)
  const latestPath = path.join(dir, 'latest.md')
  const metaPath = path.join(dir, 'latest.json')

  if (!fs.existsSync(latestPath)) return undefined
  try {
    const content = fs.readFileSync(latestPath, 'utf8')
    let meta: Partial<HandoffMeta> = {}
    if (fs.existsSync(metaPath)) {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<HandoffMeta>
    }
    const stat = fs.statSync(latestPath)
    return {
      id: meta.id ?? 'latest',
      cwd: meta.cwd ?? normalized,
      createdAt: meta.createdAt ?? stat.mtimeMs,
      focus: meta.focus ?? '',
      conversationId: meta.conversationId ?? '',
      filePath: meta.fileName ? path.join(dir, meta.fileName) : latestPath,
      content,
    }
  } catch {
    return undefined
  }
}

export function listHandoffs(cwd: string, dataDir = getDataDir()): Array<{ fileName: string; filePath: string; mtimeMs: number }> {
  const dir = workspaceDirFor(cwd, dataDir)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('handoff-') && f.endsWith('.md'))
    .map((fileName) => {
      const filePath = path.join(dir, fileName)
      return { fileName, filePath, mtimeMs: fs.statSync(filePath).mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
}
