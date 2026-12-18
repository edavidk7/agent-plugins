export const MAX_HISTORY = 300
export const MIN_SAMPLES = 5
export const MIN_DURATION_MS = 1000
export const BINS = 32
export const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

export const PINK = '#f4a7c3'
export const GREY = '#8a8a8a'
export const DONE = '#5a5a5a'

const ANSI_RESET = '\x1b[0m'
const ANSI_BOLD = '\x1b[1m'
const ANSI_DIM = '\x1b[2m'

function hexToFg(hex) {
  const n = Number.parseInt(hex.slice(1), 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return `\x1b[38;2;${r};${g};${b}m`
}

export function quantile(sorted, q) {
  if (sorted.length === 0) {
    return 0
  }
  const pos = (sorted.length - 1) * q
  const base = Math.floor(pos)
  const rest = pos - base
  const lo = sorted[base] ?? 0
  const hi = sorted[base + 1] ?? lo
  return lo + rest * (hi - lo)
}

export function fmt(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(s / 60)
  return m > 0 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

/** Conditions past durations on "already ran this long" and reads progress off what is left. */
export function estimate(elapsed, durations) {
  const alive = durations.filter(d => d > elapsed).sort((a, b) => a - b)
  if (alive.length < 3) {
    return null
  }
  const ratios = alive.map(d => elapsed / d).sort((a, b) => a - b)
  const pct = quantile(ratios, 0.5) * 100
  const spread = ((quantile(ratios, 0.75) - quantile(ratios, 0.25)) / 2) * 100
  return {
    pct,
    spread,
    leftMs: quantile(alive, 0.5) - elapsed,
    lo: quantile(alive, 0.1),
    hi: quantile(alive, 0.9),
  }
}

/**
 * Smoothed (Gaussian kernel, log-time) density of past durations, one column per
 * slice, coloured by where the current turn stands.
 */
export function histogram(elapsed, durations, est, bins = BINS) {
  const logs = durations.map(d => Math.log(Math.max(d, 1000)))
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length) || 0.5
  // Silverman's rule, floored so a handful of turns still reads as a curve.
  const bw = Math.max(0.2, 0.5 * 1.06 * sd * logs.length ** -0.2)
  const from = Math.min(...logs) - bw
  const to = Math.max(Math.max(...logs), Math.log(Math.max(elapsed, 1000))) + bw
  const step = (to - from) / bins
  const density = Array.from({ length: bins }, (_, i) => {
    const x = from + (i + 0.5) * step
    return logs.reduce((acc, l) => acc + Math.exp(-0.5 * ((x - l) / bw) ** 2), 0)
  })
  const peak = Math.max(...density) || 1
  return density.map((v, i) => {
    const lower = Math.exp(from + i * step)
    const upper = Math.exp(from + (i + 1) * step)
    const level = v / peak
    const char = level < 0.04 ? ' ' : (BLOCKS[Math.min(7, Math.floor(level * 8))] ?? '█')
    let color = GREY
    if (upper <= elapsed) {
      color = DONE
    } else if (est !== null && upper > est.lo && lower < est.hi) {
      color = PINK
    }
    return { char, color }
  })
}

export function renderLine(elapsed, durations, options = {}) {
  const { color = true, terminalWidth = 0 } = options

  if (durations.length < MIN_SAMPLES) {
    const text = `current task  learning your pace… ${durations.length}/${MIN_SAMPLES} turns · ${fmt(elapsed)} in`
    return color ? `${ANSI_DIM}${text}${ANSI_RESET}` : text
  }

  const est = estimate(elapsed, durations)
  const stats =
    est === null
      ? `longer than usual · ${fmt(elapsed)} in`
      : `${Math.round(est.pct)}% ±${Math.round(est.spread)} · ${fmt(elapsed)} in · ~${fmt(est.leftMs ?? 0)} left`

  // Keep the line on a single row in narrow terminals while defaulting to BINS (32).
  const fixedLen = 'current task ││ '.length + stats.length
  const bins =
    terminalWidth > 0 && terminalWidth < fixedLen + BINS
      ? Math.max(8, terminalWidth - fixedLen)
      : BINS

  const bars = histogram(elapsed, durations, est, bins)

  if (!color) {
    return `current task │${bars.map(b => b.char).join('')}│ ${stats}`
  }

  let barText = ''
  let lastColor = ''
  for (const bar of bars) {
    if (bar.color !== lastColor) {
      barText += hexToFg(bar.color)
      lastColor = bar.color
    }
    barText += bar.char
  }

  const grey = hexToFg(GREY)
  const formattedStats = est !== null ? `${ANSI_BOLD}${stats}${ANSI_RESET}` : stats
  return `${ANSI_DIM}current task ${ANSI_RESET}${grey}│${barText}${grey}│ ${ANSI_RESET}${formattedStats}`
}
