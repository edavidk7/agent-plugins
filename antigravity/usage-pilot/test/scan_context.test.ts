import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaultConfig } from '../scripts/config.ts'
import { analyzeContextBloat } from '../scripts/context.ts'
import { buildAnalytics, exportUsageCsv, scanAllTranscripts } from '../scripts/scan.ts'

test('incremental transcript scanner reads appended lines once and archives deleted transcripts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-scan-'))
  try {
    const cliDir = path.join(tmp, 'cli')
    const dataDir = path.join(tmp, 'data')
    const convDir = path.join(cliDir, 'brain', 'conv-1', '.system_generated', 'logs')
    fs.mkdirSync(convDir, { recursive: true })
    const tPath = path.join(convDir, 'transcript.jsonl')

    const line1 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T01:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 15_000,
      cache_read_tokens: 0,
      output_tokens: 500,
    })
    fs.writeFileSync(tPath, `${line1}\n`, 'utf8')

    const cfg = defaultConfig()
    const scan1 = scanAllTranscripts({
      dataDir,
      roots: [{ surface: 'cli', baseDir: cliDir }],
      config: cfg,
    })
    assert.equal(scan1.files[tPath].totalRequests, 1)
    assert.equal(scan1.files[tPath].lastContextTokens, 15_000)

    // Append second response
    const line2 = JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T01:02:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 4_000,
      cache_read_tokens: 15_000,
      output_tokens: 800,
    })
    fs.appendFileSync(tPath, `${line2}\n`, 'utf8')

    const scan2 = scanAllTranscripts({
      dataDir,
      roots: [{ surface: 'cli', baseDir: cliDir }],
      config: cfg,
    })
    assert.equal(scan2.files[tPath].totalRequests, 2)
    assert.equal(scan2.files[tPath].lastContextTokens, 19_000)

    const analytics = buildAnalytics(scan2, Date.parse('2026-12-18T02:00:00Z'), cfg)
    assert.equal(analytics.allTime.requests, 2)
    assert.equal(analytics.allTime.inputTokens, 19_000)
    assert.equal(analytics.allTime.cacheReadTokens, 15_000)

    // Delete transcript and verify archived totals survive
    fs.unlinkSync(tPath)
    const scan3 = scanAllTranscripts({
      dataDir,
      roots: [{ surface: 'cli', baseDir: cliDir }],
      config: cfg,
    })
    assert.equal(scan3.files[tPath], undefined)
    const analyticsAfterDelete = buildAnalytics(scan3, Date.parse('2026-12-18T02:00:00Z'), cfg)
    assert.equal(analyticsAfterDelete.allTime.requests, 2)

    const csv = exportUsageCsv(scan3, 'dev1', 'MacBook', [])
    assert.ok(csv.includes('gemini-4-neon-high'))
    assert.ok(csv.includes('MacBook'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('context bloat analyzer classifies tool outputs and identifies largest items', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-ctx-'))
  try {
    const convDir = path.join(tmp, 'brain', 'conv-bloat', '.system_generated', 'logs')
    fs.mkdirSync(convDir, { recursive: true })
    const tPath = path.join(convDir, 'transcript.jsonl')
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Inspect the huge log file' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/big.log' } },
          { name: 'run_command', args: { CommandLine: 'npm test' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'A'.repeat(12_000) }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'B'.repeat(4_000) }),
    ]
    fs.writeFileSync(tPath, `${lines.join('\n')}\n`, 'utf8')

    const bloat = analyzeContextBloat(tPath)
    assert.equal(bloat.reportedContextTokens, 20_000)
    assert.equal(bloat.categories.file_reads.tokens, 3000)
    assert.equal(bloat.categories.command_output.tokens, 1000)
    assert.equal(bloat.largestItems[0].category, 'file_reads')
    assert.ok(bloat.largestItems[0].label.includes('read_file'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
