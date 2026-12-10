#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

mkdir -p data/editions cache/subtitles cache/audio logs site

EDGE_VERSION="$(edge-tts --version 2>/dev/null | awk '{print $2}' || true)"
if [[ -z "$EDGE_VERSION" || "$(printf '%s\n' "7.3.0" "$EDGE_VERSION" | sort -V | head -n1)" != "7.3.0" ]]; then
  echo "Installing or upgrading edge-tts..."
  if command -v toolbox >/dev/null 2>&1; then
    toolbox run -c fedora-toolbox-44 python3 -m pip install --user --upgrade 'edge-tts>=7.3.1' || true
  elif python3 -m pip --version >/dev/null 2>&1; then
    python3 -m pip install --user --upgrade 'edge-tts>=7.3.1' || true
  else
    echo "warning: edge-tts is missing. Install it with: python3 -m pip install --user 'edge-tts>=7.3.1'"
  fi
fi

npm install --no-audit --no-fund
node scripts/build.mjs

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"
cp systemd/dutch-news-he.service systemd/dutch-news-he.timer systemd/dutch-news-he-serve.service systemd/dutch-news-he-deploy.service "$UNIT_DIR/"

systemctl --user disable --now dutch-news-he-retry.timer 2>/dev/null || true
rm -f "$UNIT_DIR/dutch-news-he-retry.timer"

if [ -e "$UNIT_DIR/dutch-news-he-expire.timer" ] || [ -e "$UNIT_DIR/dutch-news-he-expire.service" ]; then
  systemctl --user disable --now dutch-news-he-expire.timer 2>/dev/null || true
  rm -f "$UNIT_DIR/dutch-news-he-expire.timer" "$UNIT_DIR/dutch-news-he-expire.service"
fi

systemctl --user daemon-reload
systemctl --user enable --now dutch-news-he.timer
systemctl --user enable --now dutch-news-he-serve.service

echo
echo "Site: $PROJECT_DIR/site/index.html"
echo "Updates: $PROJECT_DIR/site/updates.html"
echo "Podcast: $PROJECT_DIR/site/podcast.xml"
echo "Local server: http://localhost:8787/"
echo "Update now: systemctl --user start dutch-news-he.service"
echo "Logs: journalctl --user -u dutch-news-he"
echo "Telegram setup: node scripts/setup-telegram.mjs"
systemctl --user list-timers --no-pager | grep dutch-news || true
