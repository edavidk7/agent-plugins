---
name: handoff-load
description: >-
  Load the latest saved Usage Pilot handoff brief for the current workspace
  directory so a fresh chat can pick up immediately. Use when the user invokes
  /handoff-load.
---

# /handoff-load — Resume From Saved Handoff

Run:

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts handoff-load --cwd "$PWD"
```

Read the loaded handoff brief, confirm you have the context in 2–3 concise bullets (goal, current state, immediate next step), and ask if the user wants to proceed with the next step.
