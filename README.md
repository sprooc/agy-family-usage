# agy-family-usage

English | [简体中文](README.zh-CN.md)

Privacy-first usage tracker for a shared Google AI Ultra family group. Works with **Antigravity Desktop**, **Antigravity IDE**, and the **`agy` CLI** on macOS / Windows / Linux, and reports to a self-hosted leaderboard.

## Features

- **Zero dependencies, cross-platform**: pure Node.js ESM (`.mjs`). No native builds, no npm packages.
- **Install cutoff**: `install_cutoff_ms` is fixed to the moment the plugin first runs. Usage from before that, including earlier usage on the same day, is never counted.
- **Row-level cursors and offline backfill**: the plugin keeps a `last_rowid` for each conversation `.db`. If you disable it for a few days, the missed rows are added back under the **Shanghai date and hour they actually happened**, then uploaded in batches.
- **Hourly breakdown** (v1.1): each day is also split by hour, which feeds the board's 1h / 5h charts and its time-of-day view.
- **Weekly / 5-hour quota snapshots** (v1.1, **off by default**): every 15 minutes at most, a detached background process runs the read-only `agy usage --json`. It uses no model turns and no tokens. The snapshot is uploaded only if the account the CLI actually used matches the family account. The quota is shared by the whole family group, so **one member turning this on is enough**; see [Quota snapshots](#5-quota-snapshots-opt-in).
- **Multi-account isolation**: each client's active Google OAuth email is compared **locally** with the family account that `init` detected. Personal accounts and `GEMINI_API_KEY` / `GOOGLE_API_KEY` sessions are skipped. If you used a personal account while the plugin was disabled, `skip-offline` lets you skip that backlog.
- **Multi-device merge**: `device_hash` is an 8-character SHA-256 of hostname + OS. The board adds up all devices under the same name, so log in with the same family account (or use the same `--name`) on every device.
- **Never blocks the IDE or CLI**: the Stop hook always exits `0` and prints `{}`. HTTP calls time out after ≤ 2.5 s. Uploads are throttled to every 3 minutes, unless $0.50+ of new usage or a past day is pending, in which case they go out right away.

## Install

### 1. Install the plugin

`agy plugin install` takes a local directory, so clone first (a temp directory is fine; you can delete it afterwards):

```bash
git clone https://github.com/sprooc/agy-family-usage.git
agy plugin uninstall agy-family-usage   # only if an older version is installed
agy plugin install ./agy-family-usage
```

The plugin is copied to `~/.gemini/config/plugins/agy-family-usage` (Windows: `%USERPROFILE%\.gemini\config\plugins\agy-family-usage`). Run the commands below from that directory (or from your clone; both use the same config). Node.js 22.5+ is recommended; older versions fall back to `python3` for SQLite.

### 2. Configure

First log in to agy / Antigravity with your family-group Google account. Then ask the agent with `/family-usage`, or run this from the plugin directory:

```bash
node scripts/manage.mjs init --url "https://<board-host>/agy-board" --token "<group shared token>"
```

Get the board URL and token from whoever runs the board for your group.

`init` reads the account that is currently logged in and uses it as the family account. No email or nickname is needed. The board shows the part of that email before `@`. The full email stays on your machine.

Optional flags:

- `--name <display-name>`: show a different name on the board
- `--account <n>`: if agy and Antigravity are logged in with different accounts, `init` lists them and you pick the family one by number
- `--quota on|off`: quota snapshots (default `off`)
- `--agy-bin <path>`: use this if `agy` is not on `PATH`

What `init` may report:

- No logged-in account: log in with the family account, then run it again.
- Several accounts: in a terminal it asks you to pick one. When an agent runs it (non-interactive), it fails and lists the accounts; the agent should ask the user which one is the family account and re-run with `--account <n>`.

### 3. Verify

Run `status`, `sync`, and `board` (see the table below) to check the config and the connection to the board. Then **start a new agy session** so the Stop hook is loaded. From then on, every finished turn is counted and uploaded automatically.

When an agent installs the plugin, it must not print the shared token or the contents of any OAuth token file.

### 4. Commands (via `/family-usage` or the CLI)

| Command | What it does |
|---|---|
| `node scripts/manage.mjs status` | Show config, install cutoff, pending dates, and quota tracking state |
| `node scripts/manage.mjs sync` | Scan now and upload every pending day |
| `node scripts/manage.mjs quota` | Take and upload one quota snapshot now |
| `node scripts/manage.mjs board` | Print today's and the last 7 days' leaderboard |
| `node scripts/manage.mjs audit` | Show detected accounts, the local ledger, and the last uploaded payloads |
| `node scripts/manage.mjs skip-offline` | Fast-forward cursors without crediting the pending rows |

### 5. Quota snapshots (opt-in)

Quota tracking is off by default. The weekly / 5-hour quota belongs to the whole family group, so only **one** member needs to report it. That member edits `~/.gemini/agy-family-usage/config.json` (Windows: `%USERPROFILE%\.gemini\agy-family-usage\config.json`) and sets:

```json
{
  "QUOTA_TRACKING": true
}
```

Keep the other fields as they are. `init --quota on` does the same thing. Then run `node scripts/manage.mjs quota` once to check it works. The Stop hook takes over from there.

The reporting member's `agy` CLI must be logged in with the family account. Usage tracking works the same whether or not quota tracking is on.

## Privacy

**Never uploaded:**

- prompts, replies, tool arguments, or code
- workspace paths, project names, or file names
- `conversation_id` / `session_id`
- your full Google email, any OAuth token, or any API key (the board name is your `--name`, or the part of the email before `@`)

Everything is stored locally in `~/.gemini/agy-family-usage/`. You can always see exactly what was sent:

- `last_uploaded_payload.json`: the last usage report
- `last_uploaded_quota.json`: the last quota snapshot
- or run `node scripts/manage.mjs audit`

### Example usage report

```json
{
  "member": "Alice",
  "device_hash": "9f3c2a1b",
  "days": [
    {
      "date": "2026-12-10",
      "models": {
        "gemini-4-hydrogen": {
          "input_tokens": 48210,
          "output_tokens": 3120,
          "cache_read_tokens": 124500,
          "thought_tokens": 4180,
          "estimated_usd": 0.2089
        }
      },
      "hours": {
        "14": {
          "gemini-4-hydrogen": {
            "input_tokens": 48210,
            "output_tokens": 3120,
            "cache_read_tokens": 124500,
            "thought_tokens": 4180,
            "estimated_usd": 0.2089
          }
        }
      }
    }
  ],
  "client_version": "1.1.1",
  "updated_at": "2026-12-10T10:30:00.000Z"
}
```

### Example quota snapshot

```json
{
  "member": "Alice",
  "device_hash": "9f3c2a1b",
  "collected_at": "2026-12-10T10:30:00.000Z",
  "groups": [
    {
      "name": "Gemini Models",
      "buckets": [
        { "window": "weekly", "remaining_fraction": 0.82, "reset_time": "2026-12-14T12:27:39.000Z" },
        { "window": "5h", "remaining_fraction": 0.97, "reset_time": "2026-12-10T13:27:39.000Z" }
      ]
    }
  ],
  "client_version": "1.1.1"
}
```

## New models

Model names and prices live in the server's `models_catalog.json`, which is hot-reloaded. When a new model ships, only that server file needs updating; the plugin stays the same. Unknown model IDs are reported as `model-<id>`, and the board re-prices them once the catalog knows about them.

## Tests

```bash
node tests/verify.mjs   # needs Python 3 and the board server checked out next to this repo
```
