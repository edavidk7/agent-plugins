import type { ModelRates, ResolvedModelRates, TokenUsage } from './types.ts'

function geminiRate(
  input: number,
  output: number,
  cacheRead: number,
  longContextThreshold?: number,
  longContextMultiplier?: number,
): ModelRates {
  return {
    input,
    output,
    cacheRead,
    // Gemini implicit caching does not charge an explicit cache-creation surcharge.
    cacheWrite5m: input,
    cacheWrite1h: input,
    longContextThreshold,
    longContextMultiplier,
  }
}

function claudeRate(input: number, output: number, cacheRead: number): ModelRates {
  return {
    input,
    output,
    cacheRead,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2.0,
  }
}

/**
 * Reference USD-per-1M-token rates used for API-equivalent cost estimates.
 * Flat subscription plans (Google AI Pro/Ultra, Team) are billed flat; these
 * estimates measure relative burn across models and sessions.
 * Users can override any model prefix in config.json under `pricingOverrides`.
 */
const MODEL_TABLE: readonly [RegExp, ModelRates, string, 'gemini' | 'claude' | 'other', boolean][] = [
  // Antigravity Gemini 4 family (estimated API-equivalent tiers)
  [/gemini-4-neon|orchestrator-neon/, geminiRate(2.5, 15.0, 0.25, 200_000, 2.0), 'Gemini 4 Neon', 'gemini', true],
  [/gemini-4-carbon|pro-orchestrator/, geminiRate(1.5, 10.0, 0.15, 200_000, 2.0), 'Gemini 4 Carbon', 'gemini', true],
  [/gemini-4-argon/, geminiRate(1.25, 10.0, 0.125, 200_000, 2.0), 'Gemini 4 Argon', 'gemini', true],
  [/gemini-4-hydrogen/, geminiRate(0.3, 2.5, 0.03), 'Gemini 4 Hydrogen', 'gemini', true],
  [/gemini-3\.8-flash|gemini-3\.7-flash|gemini-3\.6-flash|gemini-3-flash/, geminiRate(0.3, 2.5, 0.03), 'Gemini 3 Flash', 'gemini', true],
  [/gemini-3\.1-pro|gemini-3-pro/, geminiRate(2.0, 12.0, 0.2, 200_000, 2.0), 'Gemini 3 Pro', 'gemini', true],
  [/gemini-2\.5-pro/, geminiRate(1.25, 10.0, 0.125, 200_000, 2.0), 'Gemini 2.5 Pro', 'gemini', false],
  [/gemini-2\.5-flash/, geminiRate(0.3, 2.5, 0.03), 'Gemini 2.5 Flash', 'gemini', false],

  // Partner Claude models in Antigravity (Anthropic first-party list rates)
  [/claude-opus-5-5|opus-5-5/, claudeRate(4.0, 20.0, 0.2), 'Claude Opus 5.5', 'claude', false],
  [/claude-sonnet-5-5|sonnet-5-5/, claudeRate(2.0, 10.0, 0.1), 'Claude Sonnet 5.5', 'claude', false],
  [/claude-haiku-5-5|haiku-5-5/, claudeRate(0.1, 0.5, 0.01), 'Claude Haiku 5.5', 'claude', false],
  [/opus-4|opus-5/, claudeRate(5.0, 25.0, 0.5), 'Claude Opus', 'claude', false],
  [/sonnet-4|sonnet-5/, claudeRate(3.0, 15.0, 0.3), 'Claude Sonnet', 'claude', false],
  [/haiku-4/, claudeRate(1.0, 5.0, 0.1), 'Claude Haiku', 'claude', false],
]

const FALLBACK_RATE = geminiRate(1.5, 10.0, 0.15)

export function ratesFor(
  modelId: string,
  overrides?: Record<string, Partial<ModelRates>>,
): ResolvedModelRates {
  const normalized = (modelId || '').toLowerCase()
  let resolved: ResolvedModelRates = {
    rates: FALLBACK_RATE,
    label: modelId || 'unknown',
    family: normalized.includes('claude') ? 'claude' : normalized.includes('gemini') ? 'gemini' : 'other',
    isEstimate: true,
  }

  for (const [pattern, rates, label, family, isEstimate] of MODEL_TABLE) {
    if (pattern.test(normalized)) {
      resolved = { rates: { ...rates }, label, family, isEstimate }
      break
    }
  }

  if (overrides) {
    for (const [prefix, patch] of Object.entries(overrides)) {
      if (prefix && normalized.includes(prefix.toLowerCase())) {
        resolved = {
          ...resolved,
          rates: { ...resolved.rates, ...patch },
          isEstimate: false,
        }
        break
      }
    }
  }

  return resolved
}

export function modelDisplayName(modelId: string): string {
  const { label } = ratesFor(modelId)
  const tieredTag = /-tiered-/i.test(modelId) && !label.toLowerCase().includes('tiered') ? ' Tiered' : ''
  const effortMatch = modelId.match(/-(xhigh|high|medium|low)$/i)
  if (effortMatch && !label.toLowerCase().includes(effortMatch[1].toLowerCase())) {
    const effort = effortMatch[1].toLowerCase() === 'xhigh'
      ? 'XHigh'
      : effortMatch[1][0].toUpperCase() + effortMatch[1].slice(1).toLowerCase()
    return `${label}${tieredTag} (${effort})`
  }
  return `${label}${tieredTag}`
}

export function costOf(
  usage: TokenUsage,
  modelId: string,
  ttl: '5m' | '1h' = '5m',
  overrides?: Record<string, Partial<ModelRates>>,
): number {
  const { rates } = ratesFor(modelId, overrides)
  const input = Math.max(0, usage.inputTokens)
  const output = Math.max(0, usage.outputTokens)
  const cacheRead = Math.max(0, usage.cacheReadTokens)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)

  const totalPrompt = input + cacheRead + cacheWrite
  const mult =
    rates.longContextThreshold &&
    rates.longContextMultiplier &&
    totalPrompt > rates.longContextThreshold
      ? rates.longContextMultiplier
      : 1

  const writeRate = ttl === '1h' ? rates.cacheWrite1h : rates.cacheWrite5m
  const cost =
    (input * rates.input * mult +
      cacheRead * rates.cacheRead * mult +
      cacheWrite * writeRate * mult +
      output * rates.output * mult) /
    1_000_000

  return Number.isFinite(cost) ? cost : 0
}

/**
 * USD saved on this request because `cacheReadTokens` were served from prompt cache
 * instead of being billed at full fresh input price.
 */
export function cacheSavingsOf(
  usage: TokenUsage,
  modelId: string,
  overrides?: Record<string, Partial<ModelRates>>,
): number {
  const { rates } = ratesFor(modelId, overrides)
  const cacheRead = Math.max(0, usage.cacheReadTokens)
  if (cacheRead <= 0) return 0
  const totalPrompt = Math.max(0, usage.inputTokens) + cacheRead + Math.max(0, usage.cacheWriteTokens ?? 0)
  const mult =
    rates.longContextThreshold &&
    rates.longContextMultiplier &&
    totalPrompt > rates.longContextThreshold
      ? rates.longContextMultiplier
      : 1
  return ((cacheRead * Math.max(0, rates.input - rates.cacheRead)) * mult) / 1_000_000
}

/**
 * Extra USD paid if the next message hits a cold cache and must re-process `contextTokens`
 * at fresh input/write price instead of cache-read price.
 */
export function coldRestartCost(
  contextTokens: number,
  modelId: string,
  ttl: '5m' | '1h' = '5m',
  overrides?: Record<string, Partial<ModelRates>>,
): number {
  if (contextTokens <= 0) return 0
  const { rates } = ratesFor(modelId, overrides)
  const mult =
    rates.longContextThreshold &&
    rates.longContextMultiplier &&
    contextTokens > rates.longContextThreshold
      ? rates.longContextMultiplier
      : 1
  const coldRate = ttl === '1h' ? rates.cacheWrite1h : rates.cacheWrite5m
  return (contextTokens * Math.max(0, coldRate - rates.cacheRead) * mult) / 1_000_000
}

export function defaultContextWindowFor(modelId: string): number {
  const lower = (modelId || '').toLowerCase()
  if (lower.includes('claude')) return 200_000
  return 1_048_576
}
