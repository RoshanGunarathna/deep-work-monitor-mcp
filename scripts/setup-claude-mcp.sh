#!/usr/bin/env bash
# Registers this local Deep Work Monitor MCP server with Claude Code (user scope).
# Asks for the app URL, then for the token and vault passphrase with hidden input. Nothing is
# echoed, logged or written by this script itself; Claude Code stores the values in its own config.
set -euo pipefail
set +x

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! command -v claude >/dev/null 2>&1; then
  echo "Claude Code (the 'claude' command) is not installed. Nothing was changed." >&2
  exit 1
fi
if [[ ! -d "$REPO_DIR/node_modules" ]]; then
  echo "Run 'npm install' in $REPO_DIR first. Nothing was changed." >&2
  exit 1
fi

ask_secret() {
  local prompt="$1" value
  IFS= read -r -s -p "$prompt: " value
  printf '\n' >&2
  printf '%s' "$value"
}

IFS= read -r -p "DWM_BASE_URL (your Deep Work Monitor address, https://...): " DWM_BASE_URL
DWM_TOKEN="$(ask_secret 'DWM_TOKEN (personal access token from Settings)')"
DWM_VAULT_PASSPHRASE="$(ask_secret 'DWM_VAULT_PASSPHRASE (vault passphrase, empty if you have no vault)')"

if [[ -z "$DWM_BASE_URL" || -z "$DWM_TOKEN" ]]; then
  echo "DWM_BASE_URL and DWM_TOKEN are required. Nothing was changed." >&2
  exit 1
fi

claude mcp add deep-work-monitor --scope user \
  -e DWM_BASE_URL="$DWM_BASE_URL" \
  -e DWM_TOKEN="$DWM_TOKEN" \
  -e DWM_VAULT_PASSPHRASE="$DWM_VAULT_PASSPHRASE" \
  -- "$REPO_DIR/node_modules/.bin/tsx" "$REPO_DIR/src/server.ts" >/dev/null

unset DWM_TOKEN DWM_VAULT_PASSPHRASE
echo "Added MCP server deep-work-monitor for $DWM_BASE_URL. Restart Claude Code to use it."
