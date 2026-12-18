---
name: tokens
description: >-
  Show Antigravity CLI token usage, quota burn-rate, context bloat, models,
  projects, sessions, patterns, tips, or export usage CSV. Use when the user
  invokes /tokens or asks how much they have used today/this week/this month.
---

# /tokens — Usage Pilot Stats

Run the Usage Pilot CLI from the plugin root (relative to this skill directory: `../../scripts/cli.ts`, or `~/.gemini/config/plugins/usage-pilot/scripts/cli.ts`):

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts tokens <args> --no-color
```

Supported arguments (pass through what the user requested):
- Tabs: `now` (default), `context`, `devices`, `days`, `weeks`, `months`, `patterns`, `models`, `projects`, `sessions`, `tips`
- Export CSV: `export [path]`
- All synced devices: `--all-devices`
- Specific conversation: `--conversation <id>`

Present the command output directly and concisely without extra fluff.
