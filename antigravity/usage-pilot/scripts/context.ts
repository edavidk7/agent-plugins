import fs from 'node:fs'
import path from 'node:path'
import { truncate } from './fmt.ts'
import { defaultContextWindowFor } from './pricing.ts'
import type { ContextBloatItem, ContextBloatSummary, ContextCategory } from './types.ts'

interface TranscriptStep {
  step_index?: number
  source?: string
  type?: string
  model?: string
  input_tokens?: number
  cache_read_tokens?: number
  output_tokens?: number
  content?: string
  thinking?: string
  tool_calls?: Array<{
    name?: string
    args?: Record<string, unknown>
  }>
}

function classifyTool(toolName: string): ContextCategory {
  const name = toolName.toLowerCase()
  if (name === 'read_file' || name === 'view_file' || name === 'view_file_outline') {
    return 'file_reads'
  }
  if (name === 'run_command' || name === 'command_status') {
    return 'command_output'
  }
  if (name.includes('grep') || name.includes('find') || name.includes('search') || name === 'list_dir') {
    return 'search_output'
  }
  if (name === 'write_file' || name === 'edit_file' || name.includes('replace')) {
    return 'file_edits'
  }
  if (name.includes('web') || name.includes('url') || name.includes('mcp') || name.includes('resource')) {
    return 'web_and_mcp'
  }
  return 'other_tools'
}

function summarizeToolCall(call: { name?: string; args?: Record<string, unknown> }): string {
  const name = call.name ?? 'tool'
  const args = call.args ?? {}
  const target =
    args.Path ??
    args.CommandLine ??
    args.query ??
    args.ToolName ??
    args.Url ??
    args.DirectoryPath
  if (typeof target === 'string' && target.trim()) {
    return `${name}(${truncate(target.replace(/\s+/g, ' ').trim(), 48)})`
  }
  return name
}

function emptyCategories(): Record<ContextCategory, { tokens: number; count: number }> {
  return {
    file_reads: { tokens: 0, count: 0 },
    command_output: { tokens: 0, count: 0 },
    search_output: { tokens: 0, count: 0 },
    file_edits: { tokens: 0, count: 0 },
    web_and_mcp: { tokens: 0, count: 0 },
    user_messages: { tokens: 0, count: 0 },
    assistant_replies: { tokens: 0, count: 0 },
    thinking: { tokens: 0, count: 0 },
    system_messages: { tokens: 0, count: 0 },
    other_tools: { tokens: 0, count: 0 },
  }
}

export function analyzeContextBloat(
  transcriptPath: string,
  overrideWindowSize?: number,
): ContextBloatSummary {
  const convId = path.basename(path.dirname(path.dirname(path.dirname(transcriptPath))))
  const categories = emptyCategories()
  const items: ContextBloatItem[] = []

  let raw = ''
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8')
  } catch {
    return {
      conversationId: convId,
      totalEstimatedTokens: 0,
      reportedContextTokens: 0,
      contextWindowSize: overrideWindowSize ?? 1_048_576,
      usedPct: 0,
      categories,
      largestItems: [],
      recommendations: ['No readable transcript found for this session yet.'],
    }
  }

  let reportedContextTokens = 0
  let lastModel = ''
  const pendingTools: Array<{ category: ContextCategory; label: string }> = []

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let step: TranscriptStep
    try {
      step = JSON.parse(line) as TranscriptStep
    } catch {
      continue
    }

    const stepIdx = typeof step.step_index === 'number' ? step.step_index : 0

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.model) lastModel = step.model
      const ctx = (step.input_tokens ?? 0) + (step.cache_read_tokens ?? 0)
      if (ctx > 0) reportedContextTokens = ctx

      const replyChars = typeof step.content === 'string' ? step.content.length : 0
      if (replyChars > 0) {
        const est = Math.ceil(replyChars / 4)
        categories.assistant_replies.tokens += est
        categories.assistant_replies.count += 1
        items.push({
          stepIndex: stepIdx,
          category: 'assistant_replies',
          label: `reply: ${truncate((step.content ?? '').replace(/\s+/g, ' ').trim(), 48)}`,
          tokens: est,
          chars: replyChars,
        })
      }

      const thinkChars = typeof step.thinking === 'string' ? step.thinking.length : 0
      if (thinkChars > 0) {
        const est = Math.ceil(thinkChars / 4)
        categories.thinking.tokens += est
        categories.thinking.count += 1
      }

      if (Array.isArray(step.tool_calls)) {
        for (const call of step.tool_calls) {
          pendingTools.push({
            category: classifyTool(call.name ?? 'other'),
            label: summarizeToolCall(call),
          })
          // Account for large write_file / edit_file tool arguments as well
          const argText = JSON.stringify(call.args ?? {})
          if (argText.length > 400) {
            const cat = classifyTool(call.name ?? 'other')
            const est = Math.ceil(argText.length / 4)
            categories[cat].tokens += est
            categories[cat].count += 1
            items.push({
              stepIndex: stepIdx,
              category: cat,
              label: `args: ${summarizeToolCall(call)}`,
              tokens: est,
              chars: argText.length,
            })
          }
        }
      }
      continue
    }

    if (step.type === 'USER_INPUT') {
      const chars = typeof step.content === 'string' ? step.content.length : 0
      const est = Math.ceil(chars / 4)
      categories.user_messages.tokens += est
      categories.user_messages.count += 1
      if (est > 100) {
        items.push({
          stepIndex: stepIdx,
          category: 'user_messages',
          label: `user: ${truncate((step.content ?? '').replace(/\s+/g, ' ').trim(), 48)}`,
          tokens: est,
          chars,
        })
      }
      continue
    }

    if (step.type === 'SYSTEM_MESSAGE' || step.type === 'ERROR_MESSAGE') {
      const chars = typeof step.content === 'string' ? step.content.length : 0
      const est = Math.ceil(chars / 4)
      categories.system_messages.tokens += est
      categories.system_messages.count += 1
      continue
    }

    if (step.type === 'GENERIC') {
      const chars = typeof step.content === 'string' ? step.content.length : 0
      const est = Math.ceil(chars / 4)
      const matched = pendingTools.shift()
      const cat: ContextCategory = matched?.category ?? 'other_tools'
      const label = matched?.label ?? `tool output #${stepIdx}`
      categories[cat].tokens += est
      categories[cat].count += 1
      if (est > 150) {
        items.push({
          stepIndex: stepIdx,
          category: cat,
          label,
          tokens: est,
          chars,
        })
      }
    }
  }

  const totalEstimatedTokens = Object.values(categories).reduce((acc, c) => acc + c.tokens, 0)
  const contextWindowSize = overrideWindowSize ?? defaultContextWindowFor(lastModel)
  const effectiveCtx = reportedContextTokens > 0 ? reportedContextTokens : totalEstimatedTokens
  const usedPct = contextWindowSize > 0 ? (effectiveCtx / contextWindowSize) * 100 : 0

  items.sort((a, b) => b.tokens - a.tokens)
  const largestItems = items.slice(0, 8)

  const recommendations: string[] = []
  if (usedPct >= 60) {
    recommendations.push(
      `Context is at ${usedPct.toFixed(1)}% — run /handoff to spin up a crisp continuation brief or /compact to summarize older turns.`,
    )
  }
  if (totalEstimatedTokens > 0) {
    const cmdShare = categories.command_output.tokens / totalEstimatedTokens
    const readShare = categories.file_reads.tokens / totalEstimatedTokens
    if (cmdShare > 0.35) {
      recommendations.push(
        `Command output makes up ${(cmdShare * 100).toFixed(0)}% of transcript text — pipe noisy commands through head/tail or grep.`,
      )
    }
    if (readShare > 0.45) {
      recommendations.push(
        `File reads make up ${(readShare * 100).toFixed(0)}% of transcript text — read targeted line ranges instead of full files.`,
      )
    }
  }
  if (recommendations.length === 0) {
    recommendations.push('Context distribution looks clean. Use /btw for tangential lookups to avoid polluting history.')
  }

  return {
    conversationId: convId,
    totalEstimatedTokens,
    reportedContextTokens,
    contextWindowSize,
    usedPct,
    categories,
    largestItems,
    recommendations,
  }
}

export const CATEGORY_LABELS: Record<ContextCategory, string> = {
  file_reads: 'File reads',
  command_output: 'Command output',
  search_output: 'Search / grep',
  file_edits: 'File edits',
  web_and_mcp: 'Web & MCP',
  user_messages: 'User messages',
  assistant_replies: 'Assistant replies',
  thinking: 'Model thinking',
  system_messages: 'System messages',
  other_tools: 'Other tools',
}
