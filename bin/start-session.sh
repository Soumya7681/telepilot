#!/usr/bin/env bash
#
# Launch a Claude Code session that is piloted from Telegram.
#
# Prerequisites: the pilot daemon must already be running (npm start in the
# claude-pilot directory). Then run this from the project you want Claude to
# work on, or pass that directory as the first argument.
#
# Usage:
#   ./bin/start-session.sh [working-dir]
#
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORKDIR="${1:-$PWD}"

# Keep the daemon and hooks on the same port (default 8787). Override by
# exporting PILOT_PORT before running this script.
export PILOT_PORT="${PILOT_PORT:-8787}"

# This is the piloted launcher, so engage remote control for this session. The
# SessionStart hook reads this and tells the daemon to start under control.
# Ordinary `claude` sessions leave it unset and stay off.
export PILOT_AUTOSTART=1

# The bootstrap prompt forces an initial turn, so the Stop hook fires and the
# remote-control loop engages immediately.
BOOTSTRAP="You are being operated remotely via the telegram-pilot plugin. Reply with one short line confirming you are ready, then wait for instructions that will arrive through the Stop hook."

echo "▶ Piloted Claude"
echo "  working dir : $WORKDIR"
echo "  pilot port  : $PILOT_PORT"
echo

# The telegram-pilot plugin is installed (user scope), so no --plugin-dir is
# needed. We intentionally do NOT pass --dangerously-skip-permissions: the
# PreToolUse hook routes every permission request to Telegram for approval.
cd "$WORKDIR"
exec claude "$BOOTSTRAP"
