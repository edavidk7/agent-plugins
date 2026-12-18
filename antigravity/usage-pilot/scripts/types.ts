export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens?: number
}

export interface ModelRates {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  longContextThreshold?: number
  longContextMultiplier?: number
}

export interface ResolvedModelRates {
  rates: ModelRates
  label: string
  family: 'gemini' | 'claude' | 'other'
  isEstimate: boolean
}

/**
 * Compact hourly aggregate row:
 * [hourEpoch, modelIdx, requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, usdMicros]
 */
export type UsageRowTuple = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
]

export interface RowsTable {
  models: string[]
  rows: UsageRowTuple[]
}

export interface FileAggregate extends RowsTable {
  conversationId: string
  surface: string
  title: string
  cwd: string
  isSubagent: boolean
  size: number
  mtimeMs: number
  offset: number
  tailHash: string
  seenSteps: number[]
  firstTs: number
  lastTs: number
  lastModel: string
  lastContextTokens: number
  lastCacheReadTokens: number
  lastInputTokens: number
  lastOutputTokens: number
  totalRequests: number
  totalCostUsd: number
}

export interface ScanCache {
  version: 1
  updatedAt: number
  files: Record<string, FileAggregate>
  archived: Record<string, RowsTable>
}

export interface UsageBucket {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  savedUsd: number
}

export interface PeriodRow extends UsageBucket {
  key: string
  label: string
}

export interface ModelStatsRow extends UsageBucket {
  model: string
  label: string
}

export interface ProjectStatsRow extends UsageBucket {
  cwd: string
  label: string
  sessions: number
}

export interface SessionStatsRow extends UsageBucket {
  conversationId: string
  title: string
  cwd: string
  lastTs: number
  lastModel: string
  lastContextTokens: number
}

export interface QuotaBucketInfo {
  id: string
  group: string
  name: string
  window: '5h' | 'weekly' | string
  remainingFraction: number
  usedFraction: number
  resetTime?: string
  resetInSeconds?: number
}

export interface QuotaSnapshot {
  fetchedAt: number
  buckets: QuotaBucketInfo[]
}

export interface QuotaSample {
  ts: number
  buckets: Record<string, { usedFraction: number; resetTime?: string }>
}

export interface QuotaProjection {
  bucket: QuotaBucketInfo
  usedPct: number
  remainingPct: number
  staleReset: boolean
  burnRatePctPerHour?: number
  etaToFullSeconds?: number
  projectedEndPct?: number
}

export type CacheStatusKind = 'hot' | 'cooling' | 'cold' | 'empty'

export interface CacheStatus {
  kind: CacheStatusKind
  ttlSeconds: number
  ageSeconds: number
  remainingSeconds: number
  coldForSeconds: number
  contextTokens: number
  coldRestartCostUsd: number
  sessionSavedUsd: number
  coldStartsPaidFor: number
  hitRate: number
  lastModel: string
}

export type ContextCategory =
  | 'file_reads'
  | 'command_output'
  | 'search_output'
  | 'file_edits'
  | 'web_and_mcp'
  | 'user_messages'
  | 'assistant_replies'
  | 'thinking'
  | 'system_messages'
  | 'other_tools'

export interface ContextBloatItem {
  stepIndex: number
  category: ContextCategory
  label: string
  tokens: number
  chars: number
}

export interface ContextBloatSummary {
  conversationId: string
  totalEstimatedTokens: number
  reportedContextTokens: number
  contextWindowSize: number
  usedPct: number
  categories: Record<ContextCategory, { tokens: number; count: number }>
  largestItems: ContextBloatItem[]
  recommendations: string[]
}

export interface DeviceSyncConfig {
  mode: 'off' | 'folder' | 'gist'
  folder: string
  githubToken: string
  gistId: string
  deviceId: string
  deviceName: string
}

export interface PilotConfig {
  cacheTtl: 'auto' | '5m' | '1h'
  coolingWarnSeconds: number
  dailyBudgetUsd: number
  monthlyBudgetUsd: number
  expensiveTurnUsd: number
  handoffContextPct: number
  helperModel: string
  showStatusBar: boolean
  showWarnings: boolean
  scanAllSurfaces: boolean
  chainedStatusLineCommand: string
  pricingOverrides: Record<string, Partial<ModelRates>>
  sync: DeviceSyncConfig
}

export interface HookRuntimeState {
  activeTurns: Record<
    string,
    {
      startedAt: number
      initialSteps: number
      initialRequests: number
      initialCostUsd: number
      model: string
    }
  >
  lastTurnSummary: Record<
    string,
    {
      finishedAt: number
      requests: number
      inputTokens: number
      cacheReadTokens: number
      outputTokens: number
      costUsd: number
      cacheHitRate: number
      model: string
      durationMs: number
    }
  >
  notified: Record<string, Record<string, number>>
  quotaSamples: QuotaSample[]
  lastQuotaSnapshot?: QuotaSnapshot
  lastSyncAt?: number
}

export interface DeviceDoc {
  version: 1
  deviceId: string
  deviceName: string
  os: string
  updatedAt: number
  rows: RowsTable
}

export interface DeviceSummaryRow {
  deviceId: string
  deviceName: string
  os: string
  isSelf: boolean
  lastActiveAt: number
  todayUsd: number
  last7dUsd: number
  last30dUsd: number
  allTimeUsd: number
  todayTokens: number
  sparkline14d: number[]
}

export interface PreflightAnalysis {
  complexity: string
  effort: 'low' | 'medium' | 'high' | 'xhigh'
  effortReason: string
  plan: string[]
  steps: number
  outputTokens: number
  improved: string
  questions: string[]
  savings: string
  estimatedCostMinUsd: number
  estimatedCostMaxUsd: number
  model: string
  cacheWarm: boolean
}

export interface HandoffRecord {
  id: string
  cwd: string
  createdAt: number
  focus: string
  conversationId: string
  filePath: string
  content: string
}

export interface StatusLinePayload {
  cwd?: string
  session_id?: string
  conversation_id?: string
  conversation_title?: string
  transcript_path?: string
  model?: {
    id?: string
    display_name?: string
    effort?: string
  }
  workspace?: {
    current_dir?: string
    project_dir?: string
  }
  version?: string
  context_window?: {
    total_input_tokens?: number
    total_output_tokens?: number
    context_window_size?: number
    used_percentage?: number
    remaining_percentage?: number
    current_usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_creation_input_tokens?: number
      cache_read_input_tokens?: number
    }
  }
  quota?: Record<
    string,
    {
      remaining_fraction?: number
      reset_time?: string
      reset_in_seconds?: number
    }
  >
  agent_state?: string
  terminal_width?: number
  cost?: {
    total_usd?: number
    subagent_usd?: number
    estimated?: boolean
  }
}

export interface HookPayload {
  hookEventName?: string
  conversationId?: string
  rootConversationId?: string
  workspacePaths?: string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  modelName?: string
  lastUserInput?: string
  cwd?: string
  invocationNum?: number
  initialNumSteps?: number
  executionNum?: number
  terminationReason?: string
  error?: string
  fullyIdle?: boolean
  continuationActive?: boolean
}
