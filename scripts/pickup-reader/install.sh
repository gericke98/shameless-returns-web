#!/bin/zsh
# Install the pickup reader's launchd job for this user (plan
# 2026-12-20-pickup-point-mac-reader.md §3). Run once from the repo checkout
# the job should use. Needs ~/.config/shameless/pickup-reader.env (chmod 600).
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
cfg="$HOME/.config/shameless/pickup-reader.env"
[[ -f "$cfg" ]] || { echo "missing $cfg (PICKUP_READER_URL, PICKUP_READER_ID, PICKUP_READER_SECRET)"; exit 1; }
chmod 600 "$cfg"
dest="$HOME/Library/LaunchAgents/com.shameless.pickup-reader.plist"
sed -e "s|__REPO__|$repo|g" -e "s|__HOME__|$HOME|g" "$repo/scripts/pickup-reader/com.shameless.pickup-reader.plist" > "$dest"
launchctl bootout "gui/$(id -u)/com.shameless.pickup-reader" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$dest"
echo "installed: $dest (log: ~/Library/Logs/shameless-pickup-reader.log)"
