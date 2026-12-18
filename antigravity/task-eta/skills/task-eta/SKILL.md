---
name: task-eta
description: >-
  Set up, inspect, preview, or reset the Task ETA turn-duration histogram in the
  Antigravity CLI status line. Use when the user asks to enable, configure,
  check stats for, demo, or reset Task ETA.
---

# Task ETA

Task ETA tracks completed top-level turn durations via Antigravity lifecycle hooks (`PreInvocation` and `Stop`) and renders a live log-time Gaussian KDE histogram with an estimated progress percentage and remaining time in the Antigravity CLI status line.

## Scripts

All helper scripts live in `../../scripts/` relative to this skill file (the plugin's `scripts/` directory):

- **Enable status line** (stacks cleanly below the default Antigravity status line):
  ```bash
  node "<plugin-root>/scripts/setup.mjs"
  ```
- **Disable / remove status line**:
  ```bash
  node "<plugin-root>/scripts/setup.mjs" --uninstall
  ```
- **Inspect recorded duration stats**:
  ```bash
  node "<plugin-root>/scripts/setup.mjs" --stats
  ```
- **Reset recorded turn history**:
  ```bash
  node "<plugin-root>/scripts/setup.mjs" --reset
  ```
- **Preview rendered histogram lines**:
  ```bash
  node "<plugin-root>/scripts/statusline.mjs" --demo
  ```

After running `setup.mjs`, remind the user they can restart `agy` or run `/statusline` to apply the updated `statusLine` configuration immediately.
