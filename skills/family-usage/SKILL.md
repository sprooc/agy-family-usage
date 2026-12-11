---
name: family-usage
description: >-
  Manage and view Google AI Ultra family group usage tracking, sync pending
  offline/cross-day records, audit uploaded payloads, skip offline personal
  usage cursors, or view the family leaderboard. Use when the user invokes
  /family-usage or asks about family usage stats, syncing, or configuration.
---

# Family Usage Tracker (`/family-usage`)

Use [manage.mjs](../../scripts/manage.mjs) to run subcommands requested by the user. Always locate `manage.mjs` relative to this skill's plugin directory (two levels up from `SKILL.md`, in `scripts/manage.mjs`) and execute it with `node` (if `node` is not on `PATH`, use Antigravity Desktop's built-in Node wrapper instead: `%APPDATA%\Antigravity\bin\agy-node.cmd` on Windows, `~/Library/Application Support/Antigravity/bin/agy-node` on macOS, or `~/.config/Antigravity/bin/agy-node` on Linux).

## Supported Subcommands

- **`init`** — Configure the board URL and shared token. The family account is detected from the Google account currently logged in to agy / Antigravity, and the board name defaults to the part of that email before `@`. Optional: `--name <display-name>`, `--account <n>` (when several accounts are logged in; `init` lists them), `--quota on|off`, `--agy-bin <path>`:
  `node <plugin_root>/scripts/manage.mjs init --url "<board-url>" --token "<token>"`
- **`sync`** — Scan local conversation DBs immediately and push all pending `dirty_dates` to the leaderboard server:
  `node <plugin_root>/scripts/manage.mjs sync`
- **`quota`** — Run the read-only `agy usage --json` once and upload the weekly / 5-hour quota snapshot (only when the CLI is logged in with the family account). Quota tracking is **off by default**; the quota is shared by the family group, so one member is enough. To enable it, set `"QUOTA_TRACKING": true` in `~/.gemini/agy-family-usage/config.json` (or `init --quota on`):
  `node <plugin_root>/scripts/manage.mjs quota`
- **`board`** — Fetch and display Today's and Last 7 Days' family leaderboard:
  `node <plugin_root>/scripts/manage.mjs board`
- **`audit`** — Inspect local ledger, install cutoff, detected client OAuth accounts, and the exact `last_uploaded_payload.json` sent to the server:
  `node <plugin_root>/scripts/manage.mjs audit`
- **`skip-offline`** — Fast-forward SQLite cursors to the latest row without crediting pending rows to the family ledger (use after running a personal account while the plugin was disabled):
  `node <plugin_root>/scripts/manage.mjs skip-offline`
- **`status`** — Show current configuration, install cutoff, total ledger USD, pending dirty dates, and quota tracking state:
  `node <plugin_root>/scripts/manage.mjs status`

## Rules

1. Never print or expose `BOARD_SHARED_TOKEN` or any OAuth token files when summarizing results.
2. If the user asks to configure the plugin, ask for the board URL and shared token if not already provided, then run `init` followed by `status`. If `init` reports several logged-in accounts, ask the user which one is the family-group account and re-run with `--account <n>`.
