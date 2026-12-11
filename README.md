# agy-family-usage

English | [简体中文](README.zh-CN.md)

Privacy-first usage tracker for a shared Google AI Ultra family group. Works with **Antigravity Desktop**, **Antigravity IDE**, and the **`agy` CLI** on macOS / Windows / Linux, and reports to a self-hosted leaderboard ([agy-family-usage-server](https://github.com/sprooc/agy-family-usage-server)).

## Features

- **Tiny, nothing extra to install**: the release is one ~25 KB zip for every platform, bundled with `bun build` in GitHub Actions. It runs on the Node.js that ships with Antigravity Desktop (`agy-node`), or on Node.js 22.5+ if you have it. No npm dependencies.
- **Install cutoff**: `install_cutoff_ms` is fixed to the moment the plugin first runs. Usage from before that, including earlier usage on the same day, is never counted.
- **Row-level cursors and offline backfill**: the plugin keeps a `last_rowid` for each conversation `.db`. If you disable it for a few days, the missed rows are added back under the **Shanghai date and hour they actually happened**, then uploaded in batches.
- **Hourly breakdown** (v1.1): each day is also split by hour, which feeds the board's 1h / 5h charts and its time-of-day view.
- **Weekly / 5-hour quota snapshots** (**off by default**): one member can run the read-only quota check every 30 minutes, even when no one is chatting. It uses no model turns or tokens and uploads only when the CLI is logged in to the family account. See [Quota snapshots](#5-quota-snapshots-opt-in).
- **Multi-account isolation**: each client's active Google OAuth email is compared **locally** with the family account that `init` detected. Personal accounts and `GEMINI_API_KEY` / `GOOGLE_API_KEY` sessions are skipped. If you used a personal account while the plugin was disabled, `skip-offline` lets you skip that backlog.
- **Multi-device merge**: `device_hash` is an 8-character SHA-256 of hostname + OS. The board adds up all devices under the same name, so log in with the same family account (or use the same `--name`) on every device.
- **Never blocks the IDE or CLI**: the Stop hook always exits `0` and prints `{}`. HTTP calls time out after ≤ 2.5 s. Uploads are throttled to every 3 minutes, unless $0.50+ of new usage or a past day is pending, in which case they go out right away.

## Install

### 1. Install the plugin

Download `agy-family-usage.zip` from the [latest release](https://github.com/sprooc/agy-family-usage/releases/latest) (the same ~25 KB file for every platform) and unzip it into agy's plugins folder. agy picks it up from there; there is no separate install step.

macOS / Linux:

```bash
curl -fLO https://github.com/sprooc/agy-family-usage/releases/latest/download/agy-family-usage.zip
rm -rf ~/.gemini/config/plugins/agy-family-usage   # only when upgrading
unzip -o agy-family-usage.zip -d ~/.gemini/config/plugins
agy plugin list                                    # shows agy-family-usage (1 skill, 1 hook)
```

Windows (PowerShell):

```powershell
Invoke-WebRequest https://github.com/sprooc/agy-family-usage/releases/latest/download/agy-family-usage.zip -OutFile agy-family-usage.zip
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\agy-family-usage" -ErrorAction SilentlyContinue   # only when upgrading
Expand-Archive agy-family-usage.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins" -Force
agy plugin list
```

On Windows, use this instead of `agy plugin install`: agy 1.5.27 fails there with `rename ... Access is denied` for any plugin that has subfolders. On macOS / Linux, `agy plugin install ./agy-family-usage` (after unzipping anywhere) also works.

Run the commands below from the plugin folder: `~/.gemini/config/plugins/agy-family-usage` (Windows: `%USERPROFILE%\.gemini\config\plugins\agy-family-usage`).

It needs a JavaScript runtime, and finds one by itself: `node` on `PATH` (22.5+ recommended), otherwise the Node.js bundled with Antigravity Desktop. On a machine with only the `agy` CLI and no Antigravity Desktop, install [Node.js](https://nodejs.org) 22.5+.

### 2. Configure

First log in to agy / Antigravity with your family-group Google account. Then ask the agent with `/family-usage`, or run this from the plugin directory:

```bash
sh bin/agy-family-usage init --url "https://<board-host>/agy-board" --token "<group shared token>"
# Windows: .\bin\agy-family-usage.cmd init --url ... --token ...
```

Get the board URL and token from whoever runs the board for your group. To run one yourself, see [agy-family-usage-server](https://github.com/sprooc/agy-family-usage-server).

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

From the plugin directory, run `sh bin/agy-family-usage <command>` (Windows: `.\bin\agy-family-usage.cmd <command>`):

| Command | What it does |
|---|---|
| `status` | Show config, install cutoff, pending dates, and quota tracking state |
| `sync` | Scan now and upload every pending day |
| `quota` | Take and upload one quota snapshot now |
| `board` | Print today's and the last 7 days' leaderboard |
| `audit` | Show detected accounts, the local ledger, and the last uploaded payloads |
| `skip-offline` | Fast-forward cursors without crediting the pending rows |
| `--version` | Print the plugin version |

### 5. Quota snapshots (opt-in)

Quota tracking is off by default. The weekly / 5-hour quota belongs to the whole family group, so only **one** member needs to report it. That member edits `~/.gemini/agy-family-usage/config.json` (Windows: `%USERPROFILE%\.gemini\agy-family-usage\config.json`) and sets:

```json
{
  "QUOTA_TRACKING": true
}
```

Keep the other fields as they are. `init --quota on` does the same thing. Run the `quota` command once to check it works. With the default setup, the Stop hook can collect a snapshot after a conversation at most once every 30 minutes.

The reporting member's `agy` CLI must be logged in with the family account. Usage tracking works the same whether or not quota tracking is on.

#### Update every 30 minutes while idle

On the reporting device, schedule the `quota` command every 30 minutes under the same OS user that is logged in to `agy`. Once the task works, set `"QUOTA_SCHEDULED": true` in the same config file so the Stop hook leaves quota collection to the scheduler. The device needs to be awake and online. Turn off the scheduled task and remove `QUOTA_SCHEDULED` to return to the Stop hook.

On Linux with systemd, put these two files in `~/.config/systemd/user/`:

`agy-family-quota.service`

```ini
[Service]
Type=oneshot
ExecStart=/bin/sh "%h/.gemini/config/plugins/agy-family-usage/bin/agy-family-usage" quota
```

`agy-family-quota.timer`

```ini
[Timer]
OnCalendar=*-*-* *:00,30:00
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
```

Run `systemctl --user daemon-reload`, `systemctl --user start agy-family-quota.service`, and `systemctl --user enable --now agy-family-quota.timer`. If the service cannot find `agy`, set `AGY_BIN` in the plugin config to its absolute path.

On macOS, use a user LaunchAgent with `StartInterval` set to `1800` and pass the absolute path to the shell launcher followed by `quota`. On Windows, use Task Scheduler to run the full path to `bin\agy-family-usage.cmd` with the argument `quota` every 30 minutes under your user account.

## Privacy

**Never uploaded:**

- prompts, replies, tool arguments, or code
- workspace paths, project names, or file names
- `conversation_id` / `session_id`
- your full Google email, any OAuth token, or any API key (the board name is your `--name`, or the part of the email before `@`)

Everything is stored locally in `~/.gemini/agy-family-usage/`. You can always see exactly what was sent:

- `last_uploaded_payload.json`: the last usage report
- `last_uploaded_quota.json`: the last quota snapshot
- or run the `audit` command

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
  "client_version": "1.2.0",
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
  "client_version": "1.2.0"
}
```

## New models

The plugin names each model from the label Antigravity records with every generation (the one shown in the model picker, e.g. `Gemini 4 Neon (XHigh)` → `gemini-4-neon`; all effort tiers of a model share its price). Usage rows only carry a numeric model ID, and Google reassigns those IDs to models and tiers over time, so a fixed ID table is only the fallback. Rows without a label and unknown to that table are reported as `model-<id>`.

Model prices, and aliases for unusual labels or IDs, live in the server's `models_catalog.json`, which is hot-reloaded. When a new model ships, only that server file needs updating; the plugin stays the same, and the board re-prices stored reports at once.

## Development

The plugin also runs straight from a clone with Node.js 22.5+ (`node scripts/manage.mjs <command>`; the source `hooks.json` runs `node scripts/on-stop.mjs`). The release package is built with [Bun](https://bun.sh):

```bash
bun tools/build.mjs --zip                       # -> dist/agy-family-usage/ and dist/agy-family-usage.zip
node tools/smoke.mjs dist/agy-family-usage      # smoke-test the package on this OS
```

GitHub Actions (`.github/workflows/build.yml`) builds the package and smoke-tests it on Linux, macOS and Windows on every push. Pushing a `v*` tag that matches `plugin.json` publishes the zip as a GitHub release.

## Tests

```bash
node tests/verify.mjs   # needs Python 3 and agy-family-usage-server cloned next to this repo
AGY_FAMILY_PKG=dist/agy-family-usage node tests/verify.mjs   # same, through the built package
```
