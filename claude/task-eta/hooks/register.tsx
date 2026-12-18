import { atom, read, update } from 'claude-code'
import type { Register, Timer } from 'claude-code'


const STORE_KEY = 'history'
const MAX_HISTORY = 300
const MIN_SAMPLES = 5
const BINS = 32
const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const
const PINK = '#f4a7c3'
const GREY = '#8a8a8a'
const DONE = '#5a5a5a'

const startedAt = atom({ plugin: 'task-eta', key: 'startedAt' } as const, null)
const now = atom({ plugin: 'task-eta', key: 'now' } as const, 0)
const history = atom({ plugin: 'task-eta', key: 'history' } as const, [])

type Estimate = {
  pct: number
  spread: number
  leftMs: number | null
  lo: number
  hi: number
}

const quantile = (sorted: readonly number[], q: number): number => {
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

const fmt = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(s / 60)
  return m > 0 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

/** Conditions past durations on "already ran this long" and reads progress off what is left. */
const estimate = (elapsed: number, durations: readonly number[]): Estimate | null => {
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

type Bar = { char: string; color: string }

/**
 * Smoothed (Gaussian kernel, log-time) density of past durations, one column per
 * slice, coloured by where the current turn stands.
 */
const histogram = (elapsed: number, durations: readonly number[], est: Estimate | null): Bar[] => {
  const logs = durations.map(d => Math.log(Math.max(d, 1000)))
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length) || 0.5
  // Silverman's rule, floored so a handful of turns still reads as a curve.
  const bw = Math.max(0.2, 0.5 * 1.06 * sd * logs.length ** -0.2)
  const from = Math.min(...logs) - bw
  const to = Math.max(Math.max(...logs), Math.log(Math.max(elapsed, 1000))) + bw
  const step = (to - from) / BINS
  const density = Array.from({ length: BINS }, (_, i) => {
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

export const register: Register = on => {
  let ticker: Timer | null = null

  const halt = (): void => {
    ticker?.cancel()
    ticker = null
  }

  on('session.start', async ($, e, next) => {
    const stored = await $.store.get(STORE_KEY)
    if (Array.isArray(stored)) {
      const clean = stored.filter((d): d is number => typeof d === 'number')
      await update($, history, () => clean)
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }
    const t = await $.clock.now()
    await update($, startedAt, () => t)
    await update($, now, () => t)
    halt()
    ticker = $.clock.every(1000, async () => {
      const at = await $.clock.now()
      await update($, now, () => at)
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }
    halt()
    await update($, startedAt, () => null)
    if (e.reason === 'answer' && e.durationMs > 1000) {
      const prev = await read($, history)
      const nextHistory = [...prev, e.durationMs].slice(-MAX_HISTORY)
      await update($, history, () => nextHistory)
      await $.store.set(STORE_KEY, nextHistory)
    }
    return next(e)
  })

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const began = await read($, startedAt)
    if (began === null) {
      return next(e)
    }
    const [line, at, durations] = await Promise.all([next(e), read($, now), read($, history)])
    const elapsed = Math.max(0, at - began)
    const { Box, Text } = $.ui.resolve(e)

    if (durations.length < MIN_SAMPLES) {
      return (
        <Box flexDirection="column">
          {line}
          <Text dimColor>
            current task  learning your pace… {durations.length}/{MIN_SAMPLES} turns · {fmt(elapsed)} in
          </Text>
        </Box>
      )
    }

    const est = estimate(elapsed, durations)
    const bars = histogram(elapsed, durations, est)
    const stats =
      est === null
        ? `longer than usual · ${fmt(elapsed)} in`
        : `${Math.round(est.pct)}% ±${Math.round(est.spread)} · ${fmt(elapsed)} in · ~${fmt(est.leftMs ?? 0)} left`

    return (
      <Box flexDirection="column">
        {line}
        <Box>
          <Text dimColor>current task </Text>
          <Text color={GREY}>│</Text>
          {bars.map((b, i) => (
            <Text key={String(i)} color={b.color}>
              {b.char}
            </Text>
          ))}
          <Text color={GREY}>│ </Text>
          <Text bold={est !== null}>{stats}</Text>
        </Box>
      </Box>
    )
  })
}
