import crypto from 'node:crypto'
import path from 'node:path'

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
} as const

export function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

export function usd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00'
  if (amount < 0.005) return '<$0.01'
  if (amount < 10) return `$${amount.toFixed(2)}`
  if (amount < 100) return `$${amount.toFixed(1)}`
  return `$${Math.round(amount).toLocaleString('en-US')}`
}

export function usdExact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.000'
  if (amount < 0.01) return `$${amount.toFixed(4)}`
  if (amount < 1) return `$${amount.toFixed(3)}`
  return `$${amount.toFixed(2)}`
}

export function tok(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(2)}B`
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 10_000) return `${Math.round(count / 1_000)}k`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return `${Math.round(count)}`
}

export function pct(ratio: number, digits = 0): string {
  if (!Number.isFinite(ratio)) return '0%'
  const clamped = Math.max(0, Math.min(100, ratio * 100))
  return `${clamped.toFixed(digits)}%`
}

export function durSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const remS = s % 60
  if (m < 60) return remS > 0 && m < 10 ? `${m}m ${remS}s` : `${m}m`
  const h = Math.floor(m / 60)
  const remM = m % 60
  if (h < 48) return remM > 0 ? `${h}h ${remM}m` : `${h}h`
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH > 0 ? `${d}d ${remH}h` : `${d}d`
}

export function relativeAge(tsMs: number, nowMs = Date.now()): string {
  if (!tsMs) return 'never'
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000))
  if (diffSec < 60) return 'just now'
  return `${durSeconds(diffSec)} ago`
}

const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

export function sparkline(values: readonly number[]): string {
  if (values.length === 0) return ''
  const max = Math.max(...values, 0)
  if (max <= 0) return '·'.repeat(values.length)
  return values
    .map((v) => {
      if (v <= 0) return '·'
      const idx = Math.min(
        SPARK_CHARS.length - 1,
        Math.max(0, Math.floor((v / max) * (SPARK_CHARS.length - 1))),
      )
      return SPARK_CHARS[idx]
    })
    .join('')
}

export function progressBar(fraction: number, width = 16): string {
  const clamped = Math.max(0, Math.min(1, fraction))
  const filled = Math.round(clamped * width)
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`
}

export function hourEpoch(tsMs: number): number {
  return Math.floor(tsMs / 3_600_000)
}

export function dayKey(tsMs: number): string {
  const d = new Date(tsMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function monthKey(tsMs: number): string {
  const d = new Date(tsMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function weekKey(tsMs: number): string {
  const d = new Date(tsMs)
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const day = (copy.getDay() + 6) % 7 // Monday = 0
  copy.setDate(copy.getDate() - day)
  return dayKey(copy.getTime())
}

export function weekdayName(dayIdx: number): string {
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  return names[((dayIdx % 7) + 7) % 7] ?? 'Mon'
}

export function shortPath(p: string): string {
  if (!p) return '(unknown)'
  const clean = p.replace(/^file:\/\//, '')
  const base = path.basename(clean)
  const parent = path.basename(path.dirname(clean))
  if (!parent || parent === '/' || parent === '.') return base || clean
  return `${parent}/${base}`
}

export function sha256Short(input: string, len = 12): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, len)
}

export function plainName(name: string): string {
  return name
    .replace(/[\u0000-\u001f|`*_~<>[\]()\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 40)
    .trim()
}

export function padRight(text: string, width: number): string {
  const visible = stripAnsi(text).length
  if (visible >= width) return text
  return `${text}${' '.repeat(width - visible)}`
}

export function padLeft(text: string, width: number): string {
  const visible = stripAnsi(text).length
  if (visible >= width) return text
  return `${' '.repeat(width - visible)}${text}`
}

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  if (maxLen <= 1) return text.slice(0, maxLen)
  return `${text.slice(0, maxLen - 1)}…`
}
