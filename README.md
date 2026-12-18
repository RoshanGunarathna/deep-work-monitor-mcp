# Deep Work Monitor MCP server (local)

Lets Claude (Claude Desktop or Claude Code) read and plan your Deep Work Monitor time blocks, notes,
goals and shutdown ritual. It runs on your computer: block titles, descriptions, sub-chunks, notes,
goals and shutdown reflections are decrypted and encrypted here with your vault passphrase, so the
Deep Work Monitor server only receives encrypted text. The one exception is a public share link
created with `showContents: true` (see Security notes).

It has the same 31 tools as the hosted Deep Work Monitor connector:

| Area | Tools |
|---|---|
| Blocks | `get_day`, `get_week`, `get_range`, `create_block`, `update_block`, `grade_block`, `delete_block`, `toggle_subchunk` |
| Notes and open loops | `list_notes`, `create_note`, `update_note`, `resolve_note`, `delete_note` |
| Shutdown ritual | `list_shutdowns`, `save_shutdown`, `undo_shutdown` |
| Share links | `list_shares`, `create_share`, `update_share`, `set_share_active`, `delete_share` |
| Goals (WIGs) | `list_goals`, `add_goal`, `toggle_goal`, `delete_goal` |
| Day types (bimodal) | `get_day_types`, `set_day_type`, `set_default_deep_days` |
| Settings and stats | `get_settings`, `update_settings` (name, daily capacity, language `en`/`si`), `get_stats` |

Not available here (browser only): vault changes, tokens, account deletion. Day types only change
the timetable when the account's philosophy is bimodal.

## Requirements

- Node.js 20 or later
- A Deep Work Monitor account

## 1. Install

```sh
git clone https://github.com/RoshanGunarathna/deep-work-monitor-mcp.git
cd deep-work-monitor-mcp
npm install
npm test        # optional: checks that the server registers all 31 tools (offline)
```

## 2. Create a token

In Deep Work Monitor, open **Settings → Connect Claude (MCP)**, click **Create token** and copy it
(shown once, valid 90 days, revocable there).

## 3. Connect Claude

Environment variables:

| Variable | Value |
|---|---|
| `DWM_BASE_URL` | your Deep Work Monitor address (`https://...`; plain `http://` only for localhost) |
| `DWM_TOKEN` | the token from step 2 |
| `DWM_VAULT_PASSPHRASE` | your vault passphrase (not the recovery phrase) |
| `DWM_BYPASS_SECRET` | optional: Vercel "Protection Bypass for Automation" secret, only for a self-hosted protected preview |

**Claude Code:** run `./scripts/setup-claude-mcp.sh` from the cloned folder. It asks for the
values (the token and passphrase with hidden input) and registers the server. Or by hand, with
`/path/to/deep-work-monitor-mcp` replaced by the folder you cloned:

```sh
claude mcp add deep-work-monitor --scope user \
  -e DWM_BASE_URL=https://<your-deep-work-monitor-address> -e DWM_TOKEN=<token> -e DWM_VAULT_PASSPHRASE=<passphrase> \
  -- /path/to/deep-work-monitor-mcp/node_modules/.bin/tsx /path/to/deep-work-monitor-mcp/src/server.ts
```

**Claude Desktop:** add this to `claude_desktop_config.json` (macOS:
`~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "deep-work-monitor": {
      "command": "/path/to/deep-work-monitor-mcp/node_modules/.bin/tsx",
      "args": ["/path/to/deep-work-monitor-mcp/src/server.ts"],
      "env": {
        "DWM_BASE_URL": "https://<your-deep-work-monitor-address>",
        "DWM_TOKEN": "<token>",
        "DWM_VAULT_PASSPHRASE": "<passphrase>"
      }
    }
  }
}
```

Then ask Claude, for example: "Plan tomorrow: two deep blocks in the morning, email at 2pm."

## How encryption works here

- Your content is encrypted with AES-256-GCM under your vault's master key. The master key is
  unlocked on your computer from your passphrase (PBKDF2-SHA256) and kept only in this process's
  memory.
- The server receives your token and encrypted text, plus what is not encrypted in Deep Work
  Monitor itself: dates, times, categories, grades and settings.
- Before any write, the server checks that every content field is encrypted; if encryption fails,
  nothing is written.

## Security notes

- The passphrase sits in plain text in the Claude config. Anyone who has it and the token can read
  and change your blocks, notes, shutdown logs, goals, share links, day types and settings. Revoke
  the token in Settings if either leaks; resetting the vault deletes all tokens.
- What Claude reads or writes becomes part of your Claude conversation.
- Share tools address a link by its id and never return the link or its token. Copy the link from
  the app's **Share** page.
- Share links are public. With `showContents: false` (the default) only times are stored; with
  `true`, the chosen blocks' titles, descriptions and sub-chunks are stored readable on the server
  so viewers can see them.
- A wrong passphrase makes every tool fail; nothing is written.
- The bypass secret (only for a self-hosted protected Vercel preview) opens every protected
  deployment of that Vercel project to whoever holds it. Leave it unset otherwise.

## Project layout

| Path | What it is |
|---|---|
| `src/server.ts` | stdio entry point: config, API client, local vault unlock |
| `src/tools.ts` | the 31 tools |
| `src/lib.ts` | date, shutdown and stats helpers |
| `src/core/` | copied from the Deep Work Monitor app: vault encryption, types, day-type rule |
| `tests/tools.test.ts` | starts the server and checks it registers exactly the 31 production tools |
| `scripts/setup-claude-mcp.sh` | registers the server with Claude Code |

## Contact

Questions, bugs or ideas: please open an issue on the
[Issues page](https://github.com/RoshanGunarathna/deep-work-monitor-mcp/issues).
