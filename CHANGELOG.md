# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Renamed the project to **Telepilot** (previously `claude-pilot` / the
  `telegram-pilot` plugin) for a single consistent name across the repo,
  package, marketplace entry, plugin, and shared state files.

### Added
- MIT `LICENSE`.
- `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, and this changelog.
- GitHub issue/PR templates and a CI workflow.
- Initial test suite (`node --test`).

## [1.0.0]

Initial release.

- Drive a live Claude Code session from Telegram using Claude Code lifecycle
  hooks (`SessionStart`, `PreToolUse`, `Stop`, `PostToolUse`) - no PTY, tmux, or
  screen-scraping.
- Local daemon with a Telegram bot and a loopback-only HTTP bridge.
- Remote control off by default, locked to a single Telegram user ID, with tool
  permissions and questions routed to Telegram.
- Desk co-pilot CLI (`bin/pilot`) and a piloted-session launcher
  (`bin/start-session.sh`).
- Docker and docker-compose support for running the daemon.
