# agent-plugins

Plugins for **Antigravity CLI** and **Claude Code** in a single repository.

## Catalog

| Agent | Plugin | Path | Description |
| --- | --- | --- | --- |
| Antigravity CLI | `usage-pilot` | [`antigravity/usage-pilot`](./antigravity/usage-pilot) | Token cost, quota burn-rate, prompt-cache warmth, context bloat, preflight, handoff, and cross-device usage analytics |
| Antigravity CLI | `task-eta` | [`antigravity/task-eta`](./antigravity/task-eta) | Histogram of past turn durations in the status line, with estimated progress and time left |
| Claude Code | `task-eta` | [`claude/task-eta`](./claude/task-eta) | Histogram of past turn durations under the spinner, with estimated progress and time left |

## Install

### Claude Code

```bash
claude plugin install task-eta --marketplace edavidk7/agent-plugins
```

Or inside a Claude Code session:

```text
/plugin marketplace add edavidk7/agent-plugins
/plugin install task-eta@edavidk7-agent-plugins
```

### Antigravity CLI

Clone the repository once and install whichever plugins you want:

```bash
git clone https://github.com/edavidk7/agent-plugins.git
cd agent-plugins

# Usage Pilot (status bar chains task-eta automatically if already configured)
agy plugin install ./antigravity/usage-pilot
node ~/.gemini/config/plugins/usage-pilot/scripts/setup.ts

# Task ETA
agy plugin install ./antigravity/task-eta
node ~/.gemini/config/plugins/task-eta/scripts/setup.mjs
```

> If you install both Antigravity plugins, run `task-eta`'s `setup.mjs` first and `usage-pilot`'s `setup.ts` second so `usage-pilot` automatically chains `task-eta` onto line 2 of the status line.

## Development & Validation

```bash
# Validate Claude Code marketplace & plugin
claude plugin validate .
claude plugin validate ./claude/task-eta

# Validate Antigravity plugins
agy plugin validate --strict ./antigravity/task-eta
agy plugin validate --strict ./antigravity/usage-pilot

# Run Antigravity plugin test suites
node --test ./antigravity/task-eta/test/*.test.mjs
node --test ./antigravity/usage-pilot/test/*.test.ts
```

## License

[MIT](LICENSE)
