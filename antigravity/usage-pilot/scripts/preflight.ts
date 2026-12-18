import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { computeCacheStatus } from './cache.ts'
import { usdExact } from './fmt.ts'
import { coldRestartCost, costOf, modelDisplayName } from './pricing.ts'
import type { FileAggregate, PilotConfig, PreflightAnalysis } from './types.ts'

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh'])

const EFFORT_OUTPUT_MULT: Record<PreflightAnalysis['effort'], number> = {
  low: 0.55,
  medium: 1.0,
  high: 1.75,
  xhigh: 2.8,
}

export const PREFLIGHT_RUBRIC = `You review a prompt a developer is about to send to Antigravity CLI, an agentic coding assistant that reads/edits files, runs shell commands, searches code/web, and spawns subagents.
Reply with ONLY one raw JSON object (no markdown fences, no prose) with these exact keys:
{
  "complexity": "trivial | simple | moderate | complex | very complex",
  "effort": "low | medium | high | xhigh",
  "effortReason": "why this effort fits, at most 20 words",
  "plan": ["3 to 6 concise steps the agent will likely take"],
  "steps": 4,
  "outputTokens": 1800,
  "improved": "a clearer, tighter version of the prompt in the same language without inventing requirements",
  "questions": ["0 to 3 ambiguities worth clarifying first"],
  "savings": "one concrete way to make this turn cheaper (<= 25 words), or empty string"
}
Effort guide: low = quick question/lookup/rename/one-line edit; medium = focused single-file change or explanation; high = multi-file feature or unknown-cause debugging; xhigh = large refactor or deep architectural/algorithmic work.`

interface RecentMessage {
  role: 'user' | 'assistant'
  text: string
  tools: string[]
}

export function extractRecentMessages(transcriptPath: string | undefined, limit = 6): RecentMessage[] {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return []
  const msgs: RecentMessage[] = []
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
        const cleaned = obj.content
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
          .replace(/<\/?USER_REQUEST>/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (cleaned) msgs.push({ role: 'user', text: cleaned.slice(0, 500), tools: [] })
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const text = typeof obj.content === 'string' ? obj.content.replace(/\s+/g, ' ').trim().slice(0, 500) : ''
        const tools = Array.isArray(obj.tool_calls)
          ? obj.tool_calls
              .map((t) => (t && typeof t === 'object' ? (t as { name?: string }).name : ''))
              .filter((x): x is string => Boolean(x))
          : []
        if (text || tools.length > 0) {
          msgs.push({ role: 'assistant', text, tools: tools.slice(0, 6) })
        }
      }
    }
  } catch {
    return []
  }
  return msgs.slice(-limit)
}

export function parsePreflightResponse(
  rawText: string,
  session: FileAggregate | undefined,
  config: PilotConfig,
  nowMs = Date.now(),
): PreflightAnalysis | undefined {
  const start = rawText.indexOf('{')
  const end = rawText.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(rawText.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return undefined
  }

  const str = (v: unknown, fallback = ''): string =>
    typeof v === 'string' && v.trim() ? v.trim() : fallback
  const list = (v: unknown, max: number): string[] =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, max)
      : []
  const num = (v: unknown, lo: number, hi: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback

  const rawEffort = str(parsed.effort, 'medium').toLowerCase()
  const effort = (EFFORT_LEVELS.has(rawEffort) ? rawEffort : 'medium') as PreflightAnalysis['effort']
  const steps = num(parsed.steps, 1, 60, 4)
  const baseOut = num(parsed.outputTokens, 100, 120_000, 1500)
  const model = session?.lastModel || 'gemini-4-neon-high'
  const cache = computeCacheStatus(session, config, nowMs)
  const cacheWarm = cache.kind === 'hot' || cache.kind === 'cooling'

  const { minUsd, maxUsd } = estimateTurnCostRange({
    steps,
    baseOutputTokens: baseOut,
    effort,
    contextTokens: Math.max(15_000, session?.lastContextTokens ?? 18_000),
    model,
    cacheWarm,
    config,
  })

  return {
    complexity: str(parsed.complexity, 'moderate'),
    effort,
    effortReason: str(parsed.effortReason, 'Matches task scope.'),
    plan: list(parsed.plan, 7),
    steps,
    outputTokens: Math.round(baseOut * EFFORT_OUTPUT_MULT[effort]),
    improved: str(parsed.improved, ''),
    questions: list(parsed.questions, 3),
    savings: str(parsed.savings, ''),
    estimatedCostMinUsd: minUsd,
    estimatedCostMaxUsd: maxUsd,
    model,
    cacheWarm,
  }
}

export function estimateTurnCostRange(params: {
  steps: number
  baseOutputTokens: number
  effort: PreflightAnalysis['effort']
  contextTokens: number
  model: string
  cacheWarm: boolean
  config: PilotConfig
}): { minUsd: number; maxUsd: number } {
  const { steps, baseOutputTokens, effort, contextTokens, model, cacheWarm, config } = params
  const ttl: '5m' | '1h' = config.cacheTtl === '1h' ? '1h' : '5m'
  const scaledOut = Math.round(baseOutputTokens * EFFORT_OUTPUT_MULT[effort])
  const newInputPerStep = 2_500

  const coldExtra = cacheWarm ? 0 : coldRestartCost(contextTokens, model, ttl, config.pricingOverrides)

  const calc = (stepCount: number, outTokens: number): number => {
    const avgCtx = contextTokens + (stepCount * newInputPerStep) / 2
    const perStep = costOf(
      {
        inputTokens: newInputPerStep,
        cacheReadTokens: avgCtx,
        outputTokens: Math.round(outTokens / Math.max(1, stepCount)),
      },
      model,
      ttl,
      config.pricingOverrides,
    )
    return coldExtra + perStep * stepCount
  }

  const minUsd = calc(Math.max(1, Math.round(steps * 0.65)), Math.round(scaledOut * 0.6))
  const maxUsd = calc(Math.max(1, Math.round(steps * 1.5)), Math.round(scaledOut * 1.6))
  return { minUsd, maxUsd }
}

export function runPreflight(
  promptText: string,
  options: {
    session?: FileAggregate
    transcriptPath?: string
    config: PilotConfig
    nowMs?: number
  },
): PreflightAnalysis {
  const nowMs = options.nowMs ?? Date.now()
  const { session, config } = options
  const cache = computeCacheStatus(session, config, nowMs)
  const cacheWarm = cache.kind === 'hot' || cache.kind === 'cooling'
  const recent = extractRecentMessages(options.transcriptPath)

  const userPayload = [
    PREFLIGHT_RUBRIC,
    '',
    `Session: model=${session?.lastModel || 'gemini-4-neon-high'}, context=${session?.lastContextTokens ?? 0} tokens, cache=${cacheWarm ? 'warm' : 'cold'}.`,
    recent.length > 0
      ? `Recent conversation:\n${recent.map((m) => `${m.role}: ${m.text}${m.tools.length ? ` [tools: ${m.tools.join(', ')}]` : ''}`).join('\n')}`
      : 'First turn of conversation.',
    '',
    `Draft prompt to review:\n${promptText}`,
  ].join('\n')

  try {
    const rawStdout = execFileSync(
      'agy',
      [
        '-p',
        userPayload,
        '--model',
        config.helperModel || 'gemini-4-hydrogen-low',
        '--disable-slash-commands',
        '--output-format',
        'json',
      ],
      {
        encoding: 'utf8',
        timeout: 25_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    let responseText = rawStdout
    try {
      const outer = JSON.parse(rawStdout) as { response?: string }
      if (typeof outer.response === 'string') {
        responseText = outer.response
      }
    } catch {
      // use raw stdout directly
    }
    const parsed = parsePreflightResponse(responseText, session, config, nowMs)
    if (parsed) return parsed
  } catch {
    // fall back to fast local heuristic estimate
  }

  const words = promptText.trim().split(/\s+/).filter(Boolean).length
  const heuristicEffort: PreflightAnalysis['effort'] =
    words <= 12 ? 'low' : words <= 40 ? 'medium' : 'high'
  const steps = heuristicEffort === 'low' ? 2 : heuristicEffort === 'medium' ? 5 : 10
  const baseOut = heuristicEffort === 'low' ? 600 : heuristicEffort === 'medium' ? 2000 : 5000
  const model = session?.lastModel || 'gemini-4-neon-high'
  const { minUsd, maxUsd } = estimateTurnCostRange({
    steps,
    baseOutputTokens: baseOut,
    effort: heuristicEffort,
    contextTokens: Math.max(15_000, session?.lastContextTokens ?? 18_000),
    model,
    cacheWarm,
    config,
  })

  return {
    complexity: heuristicEffort === 'low' ? 'simple' : heuristicEffort === 'medium' ? 'moderate' : 'complex',
    effort: heuristicEffort,
    effortReason: 'Offline heuristic fallback (helper model call did not return JSON).',
    plan: ['Inspect relevant workspace files', 'Apply requested changes', 'Verify results'],
    steps,
    outputTokens: Math.round(baseOut * EFFORT_OUTPUT_MULT[heuristicEffort]),
    improved: promptText.trim(),
    questions: [],
    savings: cacheWarm
      ? 'Cache is warm; send follow-ups now or lower /effort for routine steps.'
      : 'Cache is cold; specify exact file paths to keep tool calls minimal.',
    estimatedCostMinUsd: minUsd,
    estimatedCostMaxUsd: maxUsd,
    model,
    cacheWarm,
  }
}

export function formatPreflightReport(a: PreflightAnalysis): string {
  const lines: string[] = [
    `Preflight — ${modelDisplayName(a.model)} · cache ${a.cacheWarm ? 'warm' : 'cold'}`,
    `Complexity: ${a.complexity} | Suggested effort: /effort ${a.effort} (${a.effortReason})`,
    `Est. turn: ~${a.steps} reqs · ~${a.outputTokens.toLocaleString('en-US')} out tok · ${usdExact(a.estimatedCostMinUsd)}–${usdExact(a.estimatedCostMaxUsd)}`,
  ]
  if (a.plan.length > 0) {
    lines.push('', 'Likely plan:')
    a.plan.forEach((step, idx) => lines.push(`  ${idx + 1}. ${step}`))
  }
  if (a.improved) {
    lines.push('', 'Improved prompt:', `  ${a.improved}`)
  }
  if (a.questions.length > 0) {
    lines.push('', 'Worth settling first:')
    a.questions.forEach((q) => lines.push(`  - ${q}`))
  }
  if (a.savings) {
    lines.push('', `Cheaper option: ${a.savings}`)
  }
  return lines.join('\n')
}
