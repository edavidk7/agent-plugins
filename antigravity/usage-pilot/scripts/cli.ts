#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeCacheStatus } from './cache.ts'
import { defaultConfig, getDataDir, loadConfig, saveConfig } from './config.ts'
import { renderTab, runInteractiveTui, TABS } from './dashboard.ts'
import type { DashboardTab } from './dashboard.ts'
import { dayKey, durSeconds, pct, plainName, relativeAge, tok, usd } from './fmt.ts'
import { listHandoffs, loadLatestHandoff, saveHandoff } from './handoff.ts'
import { formatPreflightReport, runPreflight } from './preflight.ts'
import { buildAnalytics, exportUsageCsv, findTranscriptPath, scanAllTranscripts } from './scan.ts'
import { installStatusLine, uninstallStatusLine } from './setup.ts'
import {
  loadCachedPeers,
  looksLikeGithubToken,
  peerRowsTables,
  runDeviceSync,
  syncFolderForget,
} from './sync.ts'
import type { PilotConfig } from './types.ts'

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return undefined
}

function maskConfig(config: PilotConfig): PilotConfig {
  return {
    ...config,
    sync: {
      ...config.sync,
      githubToken: config.sync.githubToken ? '***redacted***' : '',
    },
  }
}

function setConfigKey(config: PilotConfig, key: string, rawVal: string): string {
  switch (key) {
    case 'cacheTtl':
      if (rawVal !== 'auto' && rawVal !== '5m' && rawVal !== '1h') {
        throw new Error('cacheTtl must be one of: auto, 5m, 1h')
      }
      config.cacheTtl = rawVal
      return `cacheTtl = ${rawVal}`
    case 'coolingWarnSeconds':
      config.coolingWarnSeconds = Math.max(15, Number(rawVal) || 90)
      return `coolingWarnSeconds = ${config.coolingWarnSeconds}`
    case 'dailyBudgetUsd':
      config.dailyBudgetUsd = Math.max(0, Number(rawVal) || 0)
      return `dailyBudgetUsd = ${config.dailyBudgetUsd}`
    case 'monthlyBudgetUsd':
      config.monthlyBudgetUsd = Math.max(0, Number(rawVal) || 0)
      return `monthlyBudgetUsd = ${config.monthlyBudgetUsd}`
    case 'expensiveTurnUsd':
      config.expensiveTurnUsd = Math.max(0, Number(rawVal) || 0)
      return `expensiveTurnUsd = ${config.expensiveTurnUsd}`
    case 'handoffContextPct':
      config.handoffContextPct = Math.min(99, Math.max(10, Number(rawVal) || 60))
      return `handoffContextPct = ${config.handoffContextPct}`
    case 'helperModel':
      config.helperModel = rawVal.trim() || 'gemini-4-hydrogen-low'
      return `helperModel = ${config.helperModel}`
    case 'showStatusBar':
      config.showStatusBar = rawVal === 'true' || rawVal === '1' || rawVal === 'on'
      return `showStatusBar = ${config.showStatusBar}`
    case 'showWarnings':
      config.showWarnings = rawVal === 'true' || rawVal === '1' || rawVal === 'on'
      return `showWarnings = ${config.showWarnings}`
    case 'scanAllSurfaces':
      config.scanAllSurfaces = rawVal === 'true' || rawVal === '1' || rawVal === 'on'
      return `scanAllSurfaces = ${config.scanAllSurfaces}`
    case 'deviceName':
      config.sync.deviceName = plainName(rawVal) || config.sync.deviceName
      return `sync.deviceName = ${config.sync.deviceName}`
    default:
      throw new Error(
        `Unknown config key "${key}". Valid keys: cacheTtl, coolingWarnSeconds, dailyBudgetUsd, monthlyBudgetUsd, expensiveTurnUsd, handoffContextPct, helperModel, showStatusBar, showWarnings, scanAllSurfaces, deviceName`,
      )
  }
}

export async function runCli(argv: string[]): Promise<void> {
  const [cmd = 'tokens', ...rest] = argv
  const dataDir = getDataDir()
  const config = loadConfig(dataDir)
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && !rest.includes('--no-color')

  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(
      [
        'Usage Pilot for Antigravity CLI',
        '',
        'Commands:',
        '  tokens [tab] [--tui] [--all-devices] [--export [path]] [--json] [--conversation <id>]',
        `    Tabs: ${TABS.join(', ')}`,
        '  cache [--conversation <id>] [--json]',
        '  devices [sync | link <token-or-folder> | unlink | name <name> | forget <name>]',
        '  preflight <prompt...>',
        '  handoff [--cwd <dir>] [--focus <text>] [--content <text> | --stdin]',
        '  handoff-load [--cwd <dir>] [--list]',
        '  config [get | set <key> <value> | reset]',
        '  setup [--replace | --no-chain | --uninstall]',
      ].join('\n'),
    )
    return
  }

  if (cmd === 'tokens') {
    const asJson = rest.includes('--json')
    const asTui = rest.includes('--tui')
    const allDevices = rest.includes('--all-devices') || rest.includes('--all')
    const convId = parseFlagValue(rest, '--conversation')
    const positional = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--conversation' && rest[i - 1] !== '--export')

    if (positional[0] === 'export' || rest.includes('--export')) {
      const cache = scanAllTranscripts({ dataDir, config, persist: true })
      const peers = loadCachedPeers(dataDir)
      const explicitOut = parseFlagValue(rest, '--export') ?? positional[1]
      const outPath = explicitOut || path.join(dataDir, `usage-${dayKey(Date.now())}.csv`)
      exportUsageCsv(cache, config.sync.deviceId, config.sync.deviceName, peers, outPath)
      console.log(`Exported usage CSV to ${outPath}`)
      return
    }

    const requestedTab = (positional[0] ?? 'now').toLowerCase() as DashboardTab
    const tab: DashboardTab = TABS.includes(requestedTab) ? requestedTab : 'now'

    if (asTui && process.stdin.isTTY && process.stdout.isTTY) {
      await runInteractiveTui({ initialTab: tab, allDevices, conversationId: convId, dataDir })
      return
    }

    const cache = scanAllTranscripts({ dataDir, config, persist: true })
    if (asJson) {
      const peers = allDevices ? loadCachedPeers(dataDir) : []
      const analytics = buildAnalytics(cache, Date.now(), config, peerRowsTables(peers))
      console.log(JSON.stringify(analytics, null, 2))
      return
    }

    console.log(
      renderTab(tab, {
        cache,
        config,
        dataDir,
        allDevices,
        conversationId: convId,
        color: useColor,
        nowMs: Date.now(),
        refreshQuota: tab === 'now',
      }),
    )
    return
  }

  if (cmd === 'cache') {
    const convId = parseFlagValue(rest, '--conversation')
    const asJson = rest.includes('--json')
    const cache = scanAllTranscripts({ dataDir, config, persist: true })
    const tPath = findTranscriptPath(convId)
    const session = tPath ? cache.files[tPath] : undefined
    const status = computeCacheStatus(session, config)

    if (asJson) {
      console.log(JSON.stringify(status, null, 2))
      return
    }
    if (status.kind === 'empty') {
      console.log('Cache: empty (no model calls recorded in active session yet).')
      return
    }
    const stateTxt =
      status.kind === 'hot'
        ? `● hot (${durSeconds(status.remainingSeconds)} left)`
        : status.kind === 'cooling'
          ? `◐ cooling (${durSeconds(status.remainingSeconds)} left)`
          : `○ cold (${durSeconds(status.coldForSeconds)} ago)`
    console.log(
      `Cache ${stateTxt} · ctx ${tok(status.contextTokens)} · cold restart ~${usd(status.coldRestartCostUsd)} · session saved ${usd(status.sessionSavedUsd)} (${pct(status.hitRate)} hit rate)`,
    )
    return
  }

  if (cmd === 'devices') {
    const sub = rest[0]
    const cache = scanAllTranscripts({ dataDir, config, persist: true })

    if (!sub) {
      console.log(
        renderTab('devices', {
          cache,
          config,
          dataDir,
          allDevices: true,
          color: useColor,
          nowMs: Date.now(),
          refreshQuota: false,
        }),
      )
      return
    }

    if (sub === 'sync') {
      const res = await runDeviceSync(cache, config, dataDir)
      console.log(res.status)
      return
    }

    if (sub === 'link') {
      const target = rest.slice(1).join(' ').trim()
      if (!target) {
        console.error('Usage: devices link <shared-folder-path | github-pat-token>')
        process.exitCode = 1
        return
      }
      if (looksLikeGithubToken(target)) {
        config.sync.mode = 'gist'
        config.sync.githubToken = target
      } else {
        config.sync.mode = 'folder'
        config.sync.folder = target
      }
      saveConfig(config, dataDir)
      const res = await runDeviceSync(cache, config, dataDir)
      console.log(`Linked (${config.sync.mode}). ${res.status}`)
      return
    }

    if (sub === 'unlink') {
      config.sync.mode = 'off'
      config.sync.folder = ''
      config.sync.githubToken = ''
      config.sync.gistId = ''
      saveConfig(config, dataDir)
      console.log('Unlinked device sync on this machine.')
      return
    }

    if (sub === 'name') {
      const name = plainName(rest.slice(1).join(' '))
      if (!name) {
        console.error('Usage: devices name <display-name>')
        process.exitCode = 1
        return
      }
      config.sync.deviceName = name
      saveConfig(config, dataDir)
      console.log(`Renamed this device to "${name}".`)
      if (config.sync.mode !== 'off') {
        const res = await runDeviceSync(cache, config, dataDir)
        console.log(res.status)
      }
      return
    }

    if (sub === 'forget') {
      const target = rest.slice(1).join(' ').trim()
      if (!target) {
        console.error('Usage: devices forget <device-name-or-id>')
        process.exitCode = 1
        return
      }
      if (config.sync.mode === 'folder' && config.sync.folder) {
        const ok = syncFolderForget(config.sync.folder, target)
        if (ok) {
          await runDeviceSync(cache, config, dataDir)
          console.log(`Forgot device "${target}" from sync folder.`)
        } else {
          console.log(`No synced device matching "${target}" found in ${config.sync.folder}.`)
        }
      } else {
        console.log('Forgetting peers is currently supported directly for folder sync; for gist sync remove the file from your private gist.')
      }
      return
    }

    console.error(`Unknown devices subcommand: ${sub}`)
    process.exitCode = 1
    return
  }

  if (cmd === 'preflight') {
    const convId = parseFlagValue(rest, '--conversation')
    const asJson = rest.includes('--json')
    const promptParts = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--conversation')
    const promptText = promptParts.join(' ').trim()
    if (!promptText) {
      console.error('Usage: preflight <draft prompt text>')
      process.exitCode = 1
      return
    }
    const cache = scanAllTranscripts({ dataDir, config, persist: true })
    const tPath = findTranscriptPath(convId)
    const session = tPath ? cache.files[tPath] : undefined
    const analysis = runPreflight(promptText, { session, transcriptPath: tPath, config })
    if (asJson) {
      console.log(JSON.stringify(analysis, null, 2))
    } else {
      console.log(formatPreflightReport(analysis))
    }
    return
  }

  if (cmd === 'handoff') {
    const cwd = parseFlagValue(rest, '--cwd') ?? process.cwd()
    const focus = parseFlagValue(rest, '--focus') ?? ''
    const convId = parseFlagValue(rest, '--conversation') ?? ''
    let content = parseFlagValue(rest, '--content') ?? ''
    if (!content && rest.includes('--stdin')) {
      content = fs.readFileSync(0, 'utf8')
    }
    if (!content.trim()) {
      console.error('Provide handoff markdown via --content "..." or --stdin.')
      process.exitCode = 1
      return
    }
    const rec = saveHandoff({ cwd, focus, conversationId: convId, content, dataDir })
    console.log(`Saved handoff to ${rec.filePath}`)
    return
  }

  if (cmd === 'handoff-load') {
    const cwd = parseFlagValue(rest, '--cwd') ?? process.cwd()
    if (rest.includes('--list')) {
      const items = listHandoffs(cwd, dataDir)
      if (items.length === 0) {
        console.log(`No handoffs saved for ${cwd}.`)
      } else {
        for (const it of items.slice(0, 10)) {
          console.log(`${it.fileName}  (${relativeAge(it.mtimeMs)})`)
        }
      }
      return
    }
    const latest = loadLatestHandoff(cwd, dataDir)
    if (!latest) {
      console.log(`No handoff saved for ${cwd}.`)
      return
    }
    console.log(latest.content)
    return
  }

  if (cmd === 'config') {
    const sub = rest[0] ?? 'get'
    if (sub === 'get') {
      console.log(JSON.stringify(maskConfig(config), null, 2))
      return
    }
    if (sub === 'reset') {
      const fresh = defaultConfig()
      fresh.sync.deviceId = config.sync.deviceId
      fresh.chainedStatusLineCommand = config.chainedStatusLineCommand
      saveConfig(fresh, dataDir)
      console.log('Reset Usage Pilot configuration to defaults.')
      return
    }
    if (sub === 'set' && rest[1] && rest[2] !== undefined) {
      const msg = setConfigKey(config, rest[1], rest.slice(2).join(' '))
      saveConfig(config, dataDir)
      console.log(`Updated ${msg}`)
      return
    }
    console.error('Usage: config [get | set <key> <value> | reset]')
    process.exitCode = 1
    return
  }

  if (cmd === 'setup') {
    if (rest.includes('--uninstall') || rest.includes('--remove')) {
      const res = uninstallStatusLine()
      console.log(
        res.restoredCommand
          ? `Restored previous statusLine: ${res.restoredCommand}`
          : res.removed
            ? `Removed statusLine from ${res.settingsPath}`
            : 'No statusLine configured.',
      )
      return
    }
    const res = installStatusLine({
      stackWithDefault: !rest.includes('--replace'),
      chainExisting: !rest.includes('--no-chain'),
    })
    console.log(`Configured statusLine in ${res.settingsPath}`)
    if (res.chainedCommand) {
      console.log(`Chained existing statusLine on line 2: ${res.chainedCommand}`)
    }
    return
  }

  console.error(`Unknown command: ${cmd}. Run with --help for usage.`)
  process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
