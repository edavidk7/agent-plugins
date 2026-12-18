---
name: cache
description: >-
  Check prompt-cache warmth (hot, cooling, or cold), remaining TTL, cold-restart
  cost, and session cache savings. Use when the user invokes /cache or asks if
  the prompt cache is still warm.
---

# /cache — Prompt Cache Status

Run:

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts cache --no-color
```

Reply with the single status line from stdout verbatim.
