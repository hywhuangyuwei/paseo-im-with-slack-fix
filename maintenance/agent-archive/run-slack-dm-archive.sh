#!/bin/sh
# Cron entry point: resolve code relative to this file; keep locks outside Git.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
STATE_DIR=${PASEO_MAINTENANCE_STATE_DIR:-"$HOME/.local/share/paseo-maintenance"}
mkdir -p "$STATE_DIR"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
NODE_BIN=$(command -v node || true)
[ -n "$NODE_BIN" ] || { echo "cleanup-error node binary not found" >&2; exit 1; }
if [ -z "${PASEO_BIN:-}" ] && [ -x "$HOME/.local/bin/paseo" ]; then
  export PASEO_BIN="$HOME/.local/bin/paseo"
fi
if [ -z "${PASEO_CLI_DIST:-}" ] && [ -d "$HOME/.local/lib/node_modules/@getpaseo/cli/dist" ]; then
  export PASEO_CLI_DIST="$HOME/.local/lib/node_modules/@getpaseo/cli/dist"
fi
# Preserve the existing lock path so migration cannot overlap an old execution.
exec /usr/bin/flock -n "$STATE_DIR/slack-gcp-archive.lock" "$NODE_BIN" "$SCRIPT_DIR/slack-dm-archive.mjs" --apply "$@"
