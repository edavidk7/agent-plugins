---
name: preflight
description: >-
  Review a draft prompt before running an expensive turn: suggests reasoning
  effort, likely step plan, estimated cost range, improved prompt, clarifying
  questions, and a cheaper alternative. Use when the user invokes /preflight.
---

# /preflight — Prompt Cost & Effort Check

Run the Usage Pilot preflight analyzer on the user's draft prompt (pass the exact draft text):

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts preflight "<draft prompt>"
```

Present the preflight report clearly and wait for the user to decide whether to proceed, adjust `/effort`, or use the improved prompt. Do NOT execute the draft prompt's task automatically unless the user confirms.
