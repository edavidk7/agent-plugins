---
name: devices
description: >-
  Inspect cross-device usage and manage folder or GitHub Gist sync (sync, link,
  unlink, name, forget). Use when the user invokes /devices.
---

# /devices — Cross-Device Sync

Run the requested subcommand:

```bash
node ~/.gemini/config/plugins/usage-pilot/scripts/cli.ts devices <args> --no-color
```

Subcommands:
- (none): show usage table across synced devices
- `sync`: publish this device and pull peers now
- `link <folder-path | github-token>`: link a cloud-synced folder or a fine-grained Gists-only GitHub PAT
- `unlink`: disable sync on this device
- `name <display-name>`: rename this device
- `forget <device-name-or-id>`: remove a stale device from folder sync

Report the output concisely. Never echo back a full GitHub token in your reply.
