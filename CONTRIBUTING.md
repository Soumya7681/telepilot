# Contributing to Telepilot

Thanks for your interest in improving Telepilot. This is a small, focused
project, so contributions of any size are welcome - bug reports, docs fixes,
tests, and features alike.

## Ground rules

- Be respectful. See the [Code of Conduct](CODE_OF_CONDUCT.md).
- For anything security-related, follow the [Security Policy](SECURITY.md) and
  report privately rather than opening a public issue.
- Open an issue to discuss larger changes before writing a lot of code, so we
  agree on the approach first.

## Project layout

See the "Repository layout" section of the [README](README.md). The two moving
parts are:

- `daemon/` - the Node process that owns the Telegram bot and the localhost HTTP
  bridge. Start it with `npm start`.
- `plugin/telepilot/` - the Claude Code plugin whose lifecycle hooks POST to the
  daemon. Loaded into a piloted `claude` session.

## Local development setup

1. Install Node.js 18+ (developed on Node 24).
2. Clone your fork and install dependencies:
   ```bash
   git clone https://github.com/<your-username>/telepilot
   cd telepilot
   npm install
   ```
3. Copy `.env.example` to `.env` and fill in a Telegram bot token (from
   [@BotFather](https://t.me/BotFather)) and your numeric user ID (from
   [@userinfobot](https://t.me/userinfobot)). Use a **throwaway test bot**, not
   your real one.
4. Start the daemon: `npm start`.
5. In another terminal, launch a piloted session per the README's Setup section
   to exercise the full loop.

## Running tests

```bash
npm test
```

Tests use Node's built-in test runner (`node --test`), so there are no extra
dependencies. New logic should come with tests where practical - the queue /
long-poll state machine (`daemon/pilot.js`) and transcript parsing
(`daemon/transcript.js`) are the highest-value targets and are pure enough to
test without network or Telegram.

## Coding style

- Plain Node, no build step, no TypeScript. Keep it that way unless there's a
  strong reason.
- Match the surrounding style: the existing files favor clear comments that
  explain *why*, small focused functions, and no new runtime dependencies
  without discussion.
- Keep the bridge local-only and permissions routed to Telegram. Do not add
  code paths that expose the bridge to the network or bypass the permission
  gate.

## Submitting a pull request

1. Create a branch off `main`.
2. Make your change, add or update tests, and update the README/CHANGELOG if
   behavior changed.
3. Ensure `npm test` passes.
4. Open a PR with a clear description of what and why. Link any related issue.

By contributing, you agree that your contributions are licensed under the
project's [MIT License](LICENSE).
