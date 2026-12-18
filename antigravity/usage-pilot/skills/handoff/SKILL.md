---
name: handoff
description: >-
  Write a dense continuation brief for the current session (goal, state,
  decisions, modified files, commands, next steps, gotchas) and save it for
  this workspace so a fresh chat can resume cleanly via /handoff-load. Use when
  the user invokes /handoff.
---

# /handoff — Session Continuation Brief

1. Synthesize a dense, factual continuation brief from the current conversation (honoring any focus topic the user passed). Include:
   - **Goal**
   - **Current state** (what is done vs in progress)
   - **Key decisions & constraints**
   - **Relevant files** (exact paths)
   - **Useful commands / verification steps**
   - **Next steps**
   - **Gotchas / open questions**
2. Persist it for the current workspace by piping the markdown into:

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts handoff --cwd "$PWD" --focus "<optional focus>" --stdin <<'EOF'
<handoff markdown>
EOF
```

3. Confirm the saved path and tell the user they can start a fresh session (`/clear` or new `agy`) and run `/handoff-load`.
