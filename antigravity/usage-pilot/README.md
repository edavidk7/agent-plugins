# Usage Pilot (for Antigravity CLI)

A native Antigravity CLI port of [Schattiges/usage-pilot](https://github.com/Schattiges/usage-pilot). Zero external dependencies — runs directly on Node 22.6+/26 with native TypeScript execution and `node:sqlite`.

## Features

- **Live status bar (`scripts/statusline.ts`)** — displays context fill %, 5-hour & weekly quota used % + reset countdowns, prompt-cache warmth (`● hot`, `◐ cooling`, `○ cold` with cold-restart cost), session spend, today's spend (+ all-devices total when synced), and last completed turn summary. Automatically chains any existing `statusLine` command (such as `task-eta`) onto line 2 without clobbering it.
- **Lifecycle hooks (`hooks.json` + `scripts/hook.ts`)**:
  - `SessionStart`: surfaces a user-only notice if a saved `/handoff` brief is waiting for this workspace.
  - `PreInvocation`: debounced user-only warnings (cold cache on heavy context, context past handoff threshold, daily/monthly budget reached, quota past 75%/90%) — rendered via `metadata.user_markdown` without adding tokens to the model's context.
  - `Stop`: incrementally updates the transcript scan cache, computes turn stats, refreshes quota cache opportunistically, and publishes folder sync updates.
- **Token analytics & interactive TUI (`/tokens` or CLI `--tui`)**:
  - Incremental byte-offset JSONL scanner over `~/.gemini/antigravity-cli/brain/*/transcript.jsonl` enriched with workspace paths, titles, and subagent flags from `conversation_summaries.db`.
  - Preserves archived totals even after Antigravity deletes old transcripts.
  - 11 views: `now`, `context` (context bloat breakdown + largest items), `devices`, `days` (+ 24h sparkline), `weeks`, `months`, `patterns` (weekday × hour), `models`, `projects`, `sessions`, `tips`, plus CSV export (`/tokens export`).
- **Preflight (`/preflight <prompt>`)** — reviews a draft prompt via a cheap helper model (`gemini-4-hydrogen-low`) to suggest `/effort`, likely step plan, estimated cost range, improved prompt, clarifying questions, and a savings tip.
- **Workspace Handoffs (`/handoff [focus]`, `/handoff-load`)** — stores dense continuation briefs per workspace under `~/.gemini/antigravity-cli/usage-pilot/handoffs/`.
- **Cross-Device Sync (`/devices`)** — conflict-free per-device hourly aggregates via a cloud-synced folder (iCloud Drive, Dropbox, Syncthing, OneDrive) or a private GitHub Gist (fine-grained Gists-only PAT). Never uploads prompts, replies, or paths.

## Install

```bash
agy plugin install https://github.com/edavidk7/agent-plugins/tree/main/antigravity/usage-pilot
node ~/.gemini/config/plugins/usage-pilot/scripts/setup.ts
```

Or from a local clone:

```bash
agy plugin install ./agy-usage-pilot
node ~/.gemini/config/plugins/usage-pilot/scripts/setup.ts
```

Restart `agy` (or run `/statusline`) to activate the status bar. If you already had a custom `statusLine` (like `task-eta`), `setup.ts` chains it automatically onto line 2 and restores it cleanly on `--uninstall`.

## CLI Usage

```bash
# Interactive keyboard TUI dashboard (←/→ tabs, a all-devices, e export CSV, r refresh, q quit)
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens --tui

# Print a specific tab
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens now
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens context
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens models
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens export

# Cache status
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts cache

# Preflight check
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts preflight "refactor the auth middleware"

# Cross-device sync
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts devices link ~/Library/Mobile\ Documents/com~apple~CloudDocs/usage-pilot
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts devices sync

# Configuration
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts config get
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts config set dailyBudgetUsd 10
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts config set handoffContextPct 60

# Preview or uninstall status line
node ~/.gemini/config/plugins/usage-pilot/scripts/statusline.ts --demo
node ~/.gemini/config/plugins/usage-pilot/scripts/setup.ts --uninstall
```

## Differences vs Claude Code `usage-pilot`

Antigravity CLI exposes shell hooks, `statusLine`, `agy usage --json`, skills, and JSONL transcripts, but does **not** expose an in-process React/Ink UI runtime or a silent side-channel API for invisible cache-warming pings:

- **No in-TUI overlay pane / clickable buttons**: `/tokens` prints compact text inside `agy`, while running `cli.ts tokens --tui` in a terminal tab launches the full interactive keyboard dashboard.
- **No silent `/keepwarm` ping**: sending a synthetic prompt via `agy --conversation <id> -p` would mutate the live conversation transcript, so Usage Pilot surfaces live `● hot / ◐ cooling / ○ cold` status and cold-restart warnings instead of polluting chat history.
- **No automatic per-turn effort switching**: `/preflight` recommends `/effort <level>` so you can switch cleanly with Antigravity's built-in `/effort` command.
- **Estimated API-equivalent USD**: Antigravity flat-rate plans are not billed per token; Gemini 4 model prices in `scripts/pricing.ts` are transparent reference estimates (overridable via `pricingOverrides` in `config.json`).

## License

[MIT](LICENSE)
