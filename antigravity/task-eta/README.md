# task-eta (for Antigravity)

A line in the Antigravity CLI status bar: a histogram of your past turn durations and a guess at how far along the current one is.

```
current task │▂▃▅▇██▇▅▄▃▃▂│ 33% ±14 · 3m56s in · ~3m35s left
```

Pink is where the turn will most likely end. It learns from your last 300 completed turns and needs 5 before it shows anything.

## How it works

Antigravity doesn't expose a React/Ink spinner hook like Claude Code, so this plugin pairs two native Antigravity primitives:

1. **Lifecycle hooks (`hooks.json`)** — `PreInvocation` (`invocationNum === 0`) records turn start and `Stop` (`terminationReason === "NO_TOOL_CALL"`) records completed top-level turn durations (> 1s, capped at 300) into `~/.gemini/antigravity-cli/task-eta-state.json`, ignoring subagents and canceled/errored turns.
2. **CLI status line (`scripts/statusline.mjs`)** — renders the 32-bin log-time Gaussian KDE histogram and conditional progress/ETA right below the built-in status line (`stack_with_default: true`), and hides itself when idle.

## Install

```bash
agy plugin install https://github.com/edavidk7/agent-plugins/tree/main/antigravity/task-eta
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs
```

Or from a local clone:

```bash
agy plugin install ./agy-task-eta
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs
```

Restart `agy` (or run `/statusline` in the TUI) to activate the stacked status line.

## Commands

```bash
# Preview the rendered histogram in your terminal
node ~/.gemini/config/plugins/task-eta/scripts/statusline.mjs --demo

# View recorded duration percentiles
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs --stats

# Reset learned history
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs --reset

# Remove statusLine from ~/.gemini/antigravity-cli/settings.json
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs --uninstall
```

## Notes

- Antigravity CLI refreshes custom status lines whenever agent state changes (throttled to at most once every 300 ms), rather than on an independent 1-second timer.
- If you configure `statusline.mjs` without installing the plugin hooks, it falls back to tracking `idle` ↔ `working`/`tool_use` transitions directly.
